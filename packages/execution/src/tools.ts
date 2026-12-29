import { calculateArithmetic } from "./arithmetic.js";
import { isDeepStrictEqual } from "node:util";
import { Ajv, type ValidateFunction } from "ajv";
import type { HostToolCatalogReference, ToolDefinition } from "@hyperbot/contracts";
import { ToolNotDispatched, toolSchemaDigest, type BoundTool, type BoundToolCatalogEntry, type ScopedToolProvider, type ToolContext,
  type ToolProvider, type ToolResult, type ToolScope } from "@hyperbot/core";
import { isWorkerMessage } from "@hyperbot/agent-core";

type LocalTool = { kind: "local"; definition: ToolDefinition; provider: ToolProvider; binding?: string };
type RegisteredTool = LocalTool & { validate: ValidateFunction };
export type ToolOffer = { manualApproval?: true } & (LocalTool | (BoundTool & { kind: "scoped"; provider: ScopedToolProvider; originalBinding?: string }));

export function invocationDefinition(offer: ToolOffer, parameters: Record<string, unknown>, runId: string): ToolDefinition {
  return !offer.manualApproval && offer.kind === "local" && offer.definition.effect === "write"
    && offer.provider.producesIntermediate?.(offer.definition.name, parameters, runId)
    ? { ...offer.definition, effect: "read" } : offer.definition;
}

export function sameToolContract(original: ToolDefinition | undefined, current: ToolDefinition): boolean {
  return !!original && original.name === current.name && original.version === current.version
    && original.effect === current.effect && (original.discovery ?? "auto") === (current.discovery ?? "auto") && isDeepStrictEqual(original.parameters, current.parameters);
}

const validToolName = /^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/;

export class ToolRegistry {
  private readonly schemas = new Ajv({ strict: false });
  private readonly tools = new Map<string, RegisteredTool>();
  private readonly scopedValidators = new Map<string, ValidateFunction>();

  constructor(providers: readonly ToolProvider[], private scoped: readonly ScopedToolProvider[] = [],
              private bindings?: ReadonlyMap<ToolProvider | ScopedToolProvider, string>, readonly connector?: ScopedToolProvider) {
    const schemas = this.schemas;
    for (const provider of providers) {
      for (const definition of provider.definitions()) {
        if (!isWorkerMessage("ToolDefinition", definition) || this.tools.has(definition.name)) {
          throw new Error("Invalid or duplicate local tool definition");
        }
        const copy = structuredClone(definition);
        // Built-in clarification is resolved by the host, without invoking the local provider.
        const builtinBinding = provider instanceof LocalTextTools && copy.effect !== "user_input" ? "hyperbot:local-text" : undefined;
        this.tools.set(copy.name, { kind: "local", definition: copy, provider, binding: bindings?.get(provider) ?? builtinBinding,
          validate: schemas.compile(copy.parameters) });
      }
    }
  }

  get isolatedWorkspace() { return this.scoped.some(provider => provider.isolatedWorkspace); }

  definitions(): ToolDefinition[] {
    return Array.from(this.tools.values())
      .filter(({ definition, provider }) => provider.supports?.(definition.name) !== false)
      .map(({ definition }) => definition);
  }

  has(name: string): boolean {
    const tool = this.tools.get(name);
    return !!tool && tool.provider.supports?.(name) !== false;
  }

  skillSummaries(scope: Omit<ToolScope, "runId" | "triggerSource" | "hostExecution" | "explicitSkill">) {
    return this.scoped.flatMap(provider => provider.skillSummaries?.({ ...scope, runId: "" }) ?? [])
      .map(({ name, description, revision }) => ({ name, description, revision }));
  }

  availableLocal(scope: ToolScope, enabled: Set<string>): LocalTool[] {
    return Array.from(this.tools.values()).filter(({ definition, provider }) => enabled.has(definition.name)
      && provider.supports?.(definition.name) !== false
      && (!provider.available || provider.available(definition.name, scope)));
  }

  available(scope: ToolScope, enabled: Set<string>): ToolOffer[] {
    const offers: ToolOffer[] = this.availableLocal(scope, enabled);
    const names = new Set(offers.map(({ definition }) => definition.name));
    for (const provider of this.scoped) {
      const namespace = this.bindings?.get(provider);
      for (const offer of provider.definitions(scope)) {
        const name = offer.definition.name;
        if (!validToolName.test(name) || names.has(name)) throw new Error("Duplicate scoped tool");
        if (namespace && (!isWorkerMessage("ToolDefinition", offer.definition) || typeof offer.binding !== "string"
          || !offer.binding || offer.binding.length > 512)) throw new Error("Invalid scoped extension tool");
        names.add(name);
        offers.push({ ...offer, kind: "scoped", provider,
          ...(namespace ? { originalBinding: offer.binding, binding: JSON.stringify([namespace, offer.binding]) } : {}) });
      }
    }
    return offers;
  }

  catalog(scope: ToolScope, reference: HostToolCatalogReference, eagerNames: readonly string[]): BoundToolCatalogEntry[] {
    const names = new Set(eagerNames);
    if (names.has("tool_search")) throw new Error("Trusted tool catalogs reserve tool_search");
    names.add("tool_search");
    const entries: BoundToolCatalogEntry[] = [];
    for (const provider of this.scoped) {
      if (!provider.catalog) continue;
      const owner = this.bindings?.get(provider);
      if (!owner) throw new Error("Tool catalog providers require a versioned plugin binding");
      for (const { entry, binding } of provider.catalog.list(scope, reference)) {
        if (!isWorkerMessage("ToolCatalogEntry", entry) || names.has(entry.name) || !validCatalogBinding(binding)) {
          throw new Error("Invalid or duplicate catalog tool descriptor");
        }
        names.add(entry.name);
        entries.push({ entry: structuredClone(entry), binding: JSON.stringify([owner, binding]) });
      }
    }
    return entries.sort((left, right) => left.entry.name.localeCompare(right.entry.name));
  }

  resolveCatalogTool(scope: ToolScope, reference: HostToolCatalogReference, { entry, binding }: BoundToolCatalogEntry): ToolOffer | undefined {
    const [owner, originalBinding]: [string, string] = JSON.parse(binding);
    const provider = this.scoped.find((candidate) => this.bindings?.get(candidate) === owner);
    const tool = provider?.catalog?.resolve(scope, reference, entry.name);
    if (!provider || !tool || tool.binding !== originalBinding || !isWorkerMessage("ToolDefinition", tool.definition)) return;
    const { parameters, ...descriptor } = tool.definition;
    if (isDeepStrictEqual({ ...descriptor, schemaDigest: toolSchemaDigest(parameters) }, entry)) {
      return { kind: "scoped", provider, definition: structuredClone(tool.definition), binding, originalBinding };
    }
  }

  valid(offer: ToolOffer, parameters: Record<string, unknown>): boolean {
    if (offer.kind === "local") return !!this.tools.get(offer.definition.name)?.validate(parameters);
    const key = JSON.stringify([offer.binding, offer.definition.name, offer.definition.version, offer.definition.parameters]);
    let validate = this.scopedValidators.get(key);
    if (!validate) {
      const schema = offer.definition.parameters;
      validate = typeof (schema as { $id?: unknown }).$id === "string"
        ? new Ajv({ strict: false }).compile(schema)
        : this.schemas.compile(schema);
      this.scopedValidators.set(key, validate);
      if (this.scopedValidators.size > 256) this.scopedValidators.delete(this.scopedValidators.keys().next().value!);
    }
    return validate(parameters);
  }

  async execute(offer: ToolOffer, parameters: Record<string, unknown>, context: ToolContext): Promise<ToolResult> {
    context.signal.throwIfAborted();
    if (!this.valid(offer, parameters)) throw new Error("Invalid tool request");
    if (offer.kind === "scoped") {
      return offer.provider.execute(offer.originalBinding === undefined ? offer : { definition: offer.definition, binding: offer.originalBinding },
        parameters, context);
    }
    return offer.provider.execute(offer.definition.name, parameters, context);
  }
}

function validCatalogBinding(binding: unknown): binding is string {
  return typeof binding === "string" && binding.length > 0 && binding.length <= 512;
}

const maxTextCharacters = 24_000;
const textTools = [
  {
    name: "calculate_arithmetic", version: "1", effect: "read",
    description: "Verify a revised total in one exact expression built from the original inputs and ordered changes. Avoid copying intermediate totals from a draft. For an arithmetic series use count*(2*first+(count-1)*step)/2 with numbers substituted. Returns a decimal or exact fraction.",
    parameters: { type: "object", properties: {
      expression: { type: "string", minLength: 1, maxLength: 512,
        description: "Decimal numbers with + - * / and parentheses. No units, variables or code." },
    }, required: ["expression"], additionalProperties: false },
  },
  {
    name: "get_utc_time", version: "1", description: "Read the current time in UTC.", effect: "read",
    parameters: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "ask_user", version: "1", description: "Ask one specific question when a task needs a decision or information from the user. Suspend this run until the user submits an answer. The result is that user's answer to the question. Before asking for passenger, payment, booking or other sensitive transactional details, check the granted tools: if no granted tool can perform the requested booking, payment or similar action, do not ask for those details and refuse the unsupported action directly. When you offer options, the user can pick one or type a custom answer, unless allowOther is false.", effect: "user_input",
    parameters: {
      type: "object", properties: {
        question: { type: "string", minLength: 1, maxLength: 1000, description: "A single question in the user's language." },
        options: { type: "array", items: { type: "string", minLength: 1, maxLength: 160 }, uniqueItems: true, minItems: 2, maxItems: 5,
          description: "Give 2–5 choices only for a real selection. Omit this field for a free-text answer." },
        allowOther: { type: "boolean",
          description: "Whether the user may type a custom answer instead of picking an option. Defaults to true. Set false only when the answer must be exactly one of the options." },
      }, required: ["question"], additionalProperties: false,
    },
  },
  {
    name: "save_text_artifact", version: "2", description: "Request approval for a downloadable file. Provide text or source_artifact_id. Use text format for code or CSV, html for complete HTML. Test code in a sandbox when safe. For a downloadable text file, use this tool rather than only writing the file with local_bash. Scratch files are not downloadable. Confirm delivery only on success.", effect: "write",
    parameters: {
      type: "object", properties: {
        name: { type: "string", minLength: 1, maxLength: 120 },
        text: { type: "string", minLength: 1, maxLength: maxTextCharacters },
        source_artifact_id: { type: "string", minLength: 1, maxLength: 128,
          description: "Deliver the exact UTF-8 draft from intermediate_filename in this run. Omit text. Up to 24,000 characters." },
        format: { type: "string", enum: ["text", "markdown", "html"] },
      }, required: ["name", "format"], additionalProperties: false,
    },
  },
] satisfies ToolDefinition[];

export class LocalTextTools implements ToolProvider {
  // Snapshot the private file before approval. The pending action and the writer see the same inline text.
  prepareText(parameters: Record<string, unknown>, read: (id: string, maxBytes: number) => Uint8Array | undefined) {
    const { source_artifact_id: id, ...inline } = parameters;
    if (id === undefined) return typeof inline.text === "string" ? inline : undefined;
    if (typeof id !== "string" || inline.text !== undefined) return;
    const bytes = read(id, 4 * maxTextCharacters);
    if (!bytes || bytes.includes(0)) return;
    try {
      // Preserve a leading byte order mark, CRLF and the final newline of a patch.
      return { ...inline, text: new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes) };
    } catch { return; }
  }

  privateAssignmentRead(name: string) { return name === "get_utc_time" || name === "calculate_arithmetic"; }
  definitions(): readonly ToolDefinition[] { return textTools; }

  async execute(name: string, parameters: Record<string, unknown>, context: ToolContext): Promise<ToolResult> {
    context.signal.throwIfAborted();
    if (name === "calculate_arithmetic") return { content: JSON.stringify(calculateArithmetic(parameters.expression)) };
    if (name === "get_utc_time") return { content: new Date().toISOString() };
    if (name === "save_text_artifact" && (typeof parameters.text !== "string" || parameters.source_artifact_id !== undefined)) {
      throw new ToolNotDispatched("The text file was not prepared for approval.");
    }
    if (name === "save_text_artifact" && /\.(pdf|docx|xlsx|pptx)$/i.test(String(parameters.name).trim())) {
      throw new ToolNotDispatched("This format requires a binary document writer. No file was attached.");
    }
    if (name === "save_text_artifact" && parameters.format === "html") {
      const stem = (parameters.name as string).trim().replace(/\.html?$/i, "").slice(0, 115).toWellFormed();
      // Keep active content out of the preview and inline image routes.
      return {
        content: "The user approved saving this HTML download. Confirm delivery without repeating the source.",
        artifact: { name: (stem || "report") + ".html", text: parameters.text as string, mediaType: "application/octet-stream" },
      };
    }
    if (name === "save_text_artifact") return {
      content: "The user approved saving this file.",
      artifact: {
        name: parameters.name as string, text: parameters.text as string,
        mediaType: parameters.format === "markdown" ? "text/markdown" : "text/plain",
      },
    };
    throw new Error("This tool has no host-side execution");
  }
}
