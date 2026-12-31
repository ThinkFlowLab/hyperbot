import { readFile } from "node:fs/promises";
import { create } from "fontkit";
import { decompress } from "woff2-encoder";
import PDFDocument from "pdfkit";
import { documentToolScope, runHookServices, ToolNotDispatched, toolServices, type ToolProvider } from "@hyperbot/core";
import { persistenceServices } from "@hyperbot/persistence/ports";
import type { HyperbotPlugin } from "@hyperbot/runtime";
import { skillSources } from "@hyperbot/skills";

const toolName = "generate_pdf";
const definition = {
  name: toolName, version: "1", effect: "write",
  description: "Create a downloadable PDF with selectable plain text after approval. Supply the complete text with line breaks. Wait for successful attachment before announcing delivery.",
  parameters: {
    type: "object", additionalProperties: false, required: ["filename", "text"],
    properties: {
      filename: { type: "string", minLength: 5, maxLength: 96, pattern: "^[^/\\\\]+\\.[pP][dD][fF]$" },
      text: { type: "string", minLength: 1, maxLength: 24000 },
    },
  },
} as const;

// Use packaged fonts. Never resolve a user-supplied path or fetch a remote resource.
async function font(subset: string) {
  const url = new URL(import.meta.resolve(`@fontsource/noto-sans-sc/files/noto-sans-sc-${subset}-400-normal.woff2`));
  // PDFKit subsets TrueType by byte offset. WOFF2 transforms glyf and loca,
  // so restore the original tables before looking up or embedding glyphs.
  const bytes = Buffer.from(await decompress(await readFile(url)));
  const loaded = create(bytes);
  if (!("hasGlyphForCodePoint" in loaded)) throw Error("Unsupported font collection");
  return { subset, bytes, loaded };
}

let fonts: Promise<Awaited<ReturnType<typeof font>>[]> | undefined;
async function render(text: string, signal: AbortSignal) {
  signal.throwIfAborted();
  const available = await (fonts ??= Promise.all(
    ["latin", "chinese-simplified", "latin-ext", "cyrillic", "vietnamese"].map(font),
  ).catch(error => { fonts = undefined; throw error; }));
  const runs: { subset: string; text: string; end?: boolean }[] = [];
  for (const c of text.replace(/\r\n?/g, "\n").replaceAll("\t", "    ")) {
    if (c === "\n") {
      const last = runs.at(-1);
      if (last && !last.end) last.end = true;
      else runs.push({ subset: available[0].subset, text: "", end: true });
      continue;
    }
    const subset = available.find(f => f.loaded.hasGlyphForCodePoint(c.codePointAt(0)!))?.subset;
    if (!subset) throw new ToolNotDispatched("Unsupported character in PDF text. No file was attached.");
    const last = runs.at(-1);
    if (last?.subset === subset && !last.end) last.text += c;
    else runs.push({ subset, text: c });
  }
  const doc = new PDFDocument({ size: "A4", margin: 56 });
  try {
    for (const { subset, bytes } of available) doc.registerFont(subset, bytes);
    doc.font(available[0].subset);
    let pages = 1;
    doc.on("pageAdded", () => {
      if (++pages > 100) throw new ToolNotDispatched("Limit the PDF to 100 pages.");
    });
    for (const [i, run] of runs.entries()) {
      signal.throwIfAborted();
      if (!run.text) doc.moveDown();
      else doc.font(run.subset).fontSize(12).text(run.text, { continued: !run.end && i < runs.length - 1, lineGap: 4 });
    }
    doc.end();
    const chunks: Buffer[] = [];
    for await (const chunk of doc) chunks.push(chunk);
    signal.throwIfAborted();
    return Buffer.concat(chunks);
  } finally { doc.destroy(); }
}

export function pdfPlugin(): HyperbotPlugin {
  return {
    id: "pdf", version: "1", requires: [persistenceServices.store],
    contributes: [toolServices.registered, skillSources, runHookServices.policies],
    activate(host) {
      const store = host.require(persistenceServices.store);
      host.contribute(skillSources, scope => {
        if (!documentToolScope(scope) || !(scope.hostToolGrants ?? store.tools.enabled(scope.botId)).has(toolName)) return [];
        return [{ name: "pdf", file: new URL("../skills/SKILL.md", import.meta.url), grants: [{
          botId: scope.botId, userId: scope.userId, applicationId: scope.appId ?? undefined,
          groupId: scope.groupId ?? undefined, automationSource: scope.triggerSource ?? undefined,
        }] }];
      });
      host.contribute(runHookServices.policies, (_scope, names) => names.includes(toolName)
        ? { guidance: ["For a downloadable PDF use generate_pdf. Read the pdf skill when needed."] }
        : undefined);
      const provider: ToolProvider = {
        implementation: { id: "pdf-writer", version: "1" },
        definitions: () => [definition],
        available: (_name, scope) => documentToolScope(scope),
        async execute(_name, input, { signal }) {
          signal.throwIfAborted();
          const { filename, text } = input as { filename: string; text: string };
          if (filename.trim() !== filename || filename.length > 96 || !filename.isWellFormed() ||
              !/^[^/\\:*?"<>|\x00-\x1f\x7f]+\.pdf$/i.test(filename)) {
            throw new ToolNotDispatched("Use a plain .pdf filename without a directory.");
          }
          if (!text.trim() || text.length > 24000 || !text.isWellFormed() || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(text)) {
            throw new ToolNotDispatched("Use valid, non-empty plain text up to 24,000 characters.");
          }
          try {
            const bytes = await render(text, signal);
            return { content: `Created and attached ${filename}.`,
              artifact: { name: filename, mediaType: "application/octet-stream", bytes } };
          } catch (error) {
            signal.throwIfAborted();
            if (error instanceof ToolNotDispatched) throw error;
            throw new ToolNotDispatched("PDF generation failed. No file was attached.");
          }
        },
      };
      host.contribute(toolServices.registered, provider);
    },
  };
}
