import { workspaceModes } from "@hyperbot/contracts";
import { harnessDefinitions, workspaceSettings } from "@hyperbot/execution/harness-tools";
import type { LocalHarnesses } from "@hyperbot/execution";
import { crc32 } from "node:zlib";
import type { FastifyInstance, FastifyReply } from "fastify";
import { defaultBotInstructions, type BotModel, type BotModelCatalog } from "@hyperbot/contracts";
import type { ModelCatalog } from "@hyperbot/core";
import { withDeadline } from "@hyperbot/runtime";
import { isWorkerMessage } from "@hyperbot/agent-core";
import { validComputerFrame } from "@hyperbot/computer-protocol";
import { field, issue, requestKey, value } from "./http.js";
import type { RuntimeStore } from "@hyperbot/persistence";
import type { ToolPause } from "@hyperbot/persistence/tool-store";
import type { ToolRegistry } from "@hyperbot/execution/tools";

const maxAvatarBytes = 40 * 1024;
const editFields = new Set(["name", "instructions", "avatar", "expectedVersion", "modelId", "autoAbout", "restoreAboutVersion"]);
const modelIdPattern = /^[A-Za-z0-9][A-Za-z0-9._:/@+\-]{0,127}$/;
const profileBodyLimit = 90_000;
const pngEnd = Buffer.from("0000000049454e44ae426082", "hex");

function validPngChunks(bytes: Buffer): boolean {
  const limit = bytes.length - pngEnd.length;
  let hasPixels = false;
  let start = 8;
  while (start + 12 <= limit) {
    const end = start + 8 + bytes.readUInt32BE(start);
    if (end + 4 > limit || crc32(bytes.subarray(start + 4, end)) !== bytes.readUInt32BE(end)) return false;
    hasPixels ||= bytes.toString("ascii", start + 4, start + 8) === "IDAT" && end > start + 8;
    start = end + 4;
  }
  return hasPixels && start === limit && bytes.subarray(limit).equals(pngEnd);
}

/** Creation accepts omitted, null or blank instructions and stores the canonical default instead. */
export function creationInstructions(body: unknown): string | undefined {
  const raw = value(body, "instructions");
  if (raw === undefined || raw === null || (typeof raw === "string" && !raw.trim())) return defaultBotInstructions;
  return field(body, "instructions", 4_000);
}

export function validateBotCreationFields(
  body: unknown,
  tools: ToolRegistry,
  isHuman: boolean,
): { ok: true; name: string; instructions: string; enabledTools: string[]; personalCapture: boolean | undefined }
  | { ok: false; code: "invalid_bot" | "invalid_memory_capture_setting" | "invalid_bot_tools" } {
  const name = field(body, "name", 100);
  const instructions = creationInstructions(body);
  if (!name || !instructions) return { ok: false, code: "invalid_bot" };
  const personalCapture = value(body, "personalCapture");
  if (personalCapture !== undefined && (typeof personalCapture !== "boolean" || !isHuman)) {
    return { ok: false, code: "invalid_memory_capture_setting" };
  }
  const requestedTools = value(body, "enabledTools");
  const enabledTools = requestedTools === undefined ? tools.definitions().map((tool) => tool.name) : requestedTools;
  if (!Array.isArray(enabledTools) || !enabledTools.every((tool) => typeof tool === "string")) {
    return { ok: false, code: "invalid_bot_tools" };
  }
  if (!enabledTools.every((tool) => tools.has(tool))) {
    return { ok: false, code: "invalid_bot_tools" };
  }
  return { ok: true, name, instructions, enabledTools: [...new Set(enabledTools)], personalCapture };
}

function readAvatar(input: unknown): Uint8Array | null | undefined {
  if (input === null) return null;
  if (typeof input !== "string" || !input.length || input.length > 4 * Math.ceil(maxAvatarBytes / 3)) return undefined;
  const bytes = Buffer.from(input, "base64");
  if (bytes.length > maxAvatarBytes || bytes.toString("base64") !== input || !validComputerFrame(bytes)
    || bytes.readUInt32BE(16) > 256 || bytes.readUInt32BE(20) > 256 || !validPngChunks(bytes)) return undefined;
  return bytes;
}

export function sendBotAvatar(reply: FastifyReply, bytes: Uint8Array | undefined) {
  if (!bytes) return issue(reply, 404, "bot_avatar_not_found");
  return reply.type("image/png").header("X-Content-Type-Options", "nosniff").send(Buffer.from(bytes));
}

async function availableModels(catalog?: ModelCatalog): Promise<BotModelCatalog | undefined> {
  if (!catalog) return undefined;
  const signal = AbortSignal.timeout(5_000);
  try {
    const result: unknown = await withDeadline(catalog.list(signal), signal);
    if (!isWorkerMessage("ModelCatalogReply", result)) return undefined;
    const models = result.models.map(({ id, acceptsImages }) => ({ id, acceptsImages }));
    if (!models.some(({ id }) => id === result.defaultModelId)
      || new Set(models.map(({ id }) => id)).size !== models.length || models.some(({ id }) => id.trim() !== id)) return undefined;
    return { defaultModelId: result.defaultModelId, models };
  } catch {
    return undefined;
  }
}

export function registerBotApi(app: FastifyInstance, store: RuntimeStore, tools: ToolRegistry, stop: (id: string, pause?: ToolPause) => void,
                               modelCatalog?: ModelCatalog, localHarnesses?: LocalHarnesses) {
  type BotParams = { Params: { id: string } };

  app.get("/v1/bots", async ({ principal }, reply) => principal.scopes.includes("bots")
    ? store.visibleBots(principal) : issue(reply, 403, "scope_required"));
  app.post("/v1/local-harnesses/check", { bodyLimit: 256 }, async ({ principal, body }, reply) => {
    if (!principal.scopes.includes("bots")) return issue(reply, 403, "scope_required");
    const id = field(body, "id", 32);
    const kind = value(body, "kind");
    if (!id || (kind !== "login" && kind !== "reply") || Object.keys(body as object).length !== 2)
      return issue(reply, 400, "invalid_harness_check");
    const result = await localHarnesses?.check?.(principal, id, kind);
    if (!store.access.canUsePrincipal(principal, "bots")) return issue(reply, 403, "scope_required");
    return result ?? issue(reply, 404, "local_harness_unavailable");
  });
  app.get("/v1/models", async ({ principal }, reply) => {
    if (!principal.scopes.includes("bots")) return issue(reply, 403, "scope_required");
    const catalog = await availableModels(modelCatalog);
    if (!store.access.canUsePrincipal(principal, "bots")) return issue(reply, 403, "scope_required");
    return catalog ?? issue(reply, 503, "model_catalog_unavailable");
  });
  app.post("/v1/bots", { bodyLimit: profileBodyLimit }, async ({ principal, body, headers }, reply) => {
    if (!principal.scopes.includes("bots")) return issue(reply, 403, "scope_required");
    const key = headers["idempotency-key"];
    if (key !== undefined && !requestKey(key)) return issue(reply, 400, "invalid_idempotency_key");
    const name = field(body, "name", 100);
    const instructions = creationInstructions(body);
    const avatarInput = value(body, "avatar");
    const avatar = readAvatar(avatarInput);
    if (!name || !instructions || (avatarInput !== undefined && avatar === undefined)) return issue(reply, 400, "invalid_bot");
    const personalCapture = value(body, "personalCapture");
    if (personalCapture !== undefined && (typeof personalCapture !== "boolean" || !store.access.isHuman(principal.userId))) {
      return issue(reply, 400, "invalid_memory_capture_setting");
    }
    const harnessId = value(body, "harnessId");
    if (harnessId !== undefined && (typeof harnessId !== "string" || !/^[a-z][a-z0-9-]{0,63}$/.test(harnessId))) {
      return issue(reply, 400, "invalid_bot_harness");
    }
    const allowed = harnessId === undefined ? undefined : new Set(harnessDefinitions(harnessId, tools).map(t => t.name));
    const requestedTools = value(body, "enabledTools");
    const defaults = allowed ? (allowed.has("workspace_auto") ? ["workspace_auto"] : []) : tools.definitions().map(t => t.name);
    const enabledTools = requestedTools === undefined ? defaults : requestedTools;
    if (!Array.isArray(enabledTools) || !enabledTools.every((tool) => typeof tool === "string")) {
      return issue(reply, 400, "invalid_bot_tools");
    }
    if (workspaceModes.filter(mode => enabledTools.includes(mode)).length > 1) return issue(reply, 400, "invalid_bot_tools");
    if (allowed && !enabledTools.every(name => allowed.has(name))) return issue(reply, 400, "invalid_bot_harness");
    const harnessAvailable = harnessId === undefined
      || !!localHarnesses?.list(principal)?.some(entry => entry.id === harnessId && entry.available);
    const toolsAvailable = harnessId !== undefined || enabledTools.every(tool => tools.has(tool) || workspaceSettings(tools).some(t => t.name === tool));
    if (key !== undefined) {
      const accepted = store.createBotOnce(name, instructions, principal, avatar ?? null, enabledTools, key, toolsAvailable,
        personalCapture, harnessId, harnessAvailable, requestedTools === undefined);
      if (accepted === "conflict") return issue(reply, 409, "idempotency_conflict");
      if (accepted === "local_harness_unavailable") return issue(reply, 409, accepted);
      if (accepted === "invalid_bot_tools") return issue(reply, 400, accepted);
      return reply.code(accepted.created ? 201 : 200).send(accepted.bot);
    }
    if (!harnessAvailable) return issue(reply, 409, "local_harness_unavailable");
    if (!toolsAvailable) return issue(reply, 400, "invalid_bot_tools");
    return reply.code(201).send(store.createBot(name, instructions, principal.userId, avatar, enabledTools, personalCapture, harnessId));
  });
  app.get<BotParams>("/v1/bots/:id", async ({ principal, params }, reply) => {
    return store.visibleBot(params.id, principal) ?? issue(reply, 404, "bot_not_found");
  });
  app.get<BotParams>("/v1/bots/:id/avatar", async ({ principal, params }, reply) => {
    if (!principal.scopes.includes("bots") || !store.canUseBot(params.id, principal)) return issue(reply, 404, "bot_not_found");
    return sendBotAvatar(reply, store.botAvatar(params.id));
  });
  app.get<BotParams>("/v1/bots/:id/about-history", async ({ principal, params }, reply) => {
    if (!principal.scopes.includes("bots")) return issue(reply, 403, "scope_required");
    return store.aboutHistory(params.id, principal.userId) ?? issue(reply, 404, "bot_not_found");
  });
  app.patch<BotParams>("/v1/bots/:id", { bodyLimit: profileBodyLimit }, async ({ principal, params, body }, reply) => {
    if (!principal.scopes.includes("bots") || !store.ownsBot(params.id, principal.userId)) return issue(reply, 404, "bot_not_found");
    if (!body || typeof body !== "object" || Array.isArray(body)
      || Object.keys(body).some((key) => !editFields.has(key))) return issue(reply, 400, "invalid_bot");
    const name = field(body, "name", 100);
    const instructions = field(body, "instructions", 4_000);
    const avatar = readAvatar(value(body, "avatar"));
    const version = value(body, "expectedVersion");
    const modelId = value(body, "modelId");
    const expectedVersion = typeof version === "number" && Number.isSafeInteger(version) && version > 0 ? version : undefined;
    const autoAbout = value(body, "autoAbout");
    const restoreAboutVersion = value(body, "restoreAboutVersion");
    if ((autoAbout !== undefined && typeof autoAbout !== "boolean")
      || (restoreAboutVersion !== undefined && (typeof restoreAboutVersion !== "number" || !Number.isSafeInteger(restoreAboutVersion)
        || restoreAboutVersion < 1))) return issue(reply, 400, "invalid_bot");
    if ((!name && !instructions && avatar === undefined && modelId === undefined && autoAbout === undefined && restoreAboutVersion === undefined) || (Object.hasOwn(body, "name") && !name)
      || (Object.hasOwn(body, "instructions") && !instructions) || (Object.hasOwn(body, "avatar") && avatar === undefined)
      || (version !== undefined && expectedVersion === undefined)) return issue(reply, 400, "invalid_bot");

    if (modelId !== undefined && store.botHarness(params.id)) return issue(reply, 400, "invalid_bot_model");
    let model: BotModel | null | undefined;
    if (modelId === null) model = null;
    else if (modelId !== undefined) {
      if (typeof modelId !== "string" || !modelIdPattern.test(modelId) || modelId.trim() !== modelId) {
        return issue(reply, 400, "invalid_bot_model");
      }
      const catalog = await availableModels(modelCatalog);
      if (!catalog) return issue(reply, 503, "model_catalog_unavailable");
      if (!store.access.canUsePrincipal(principal, "bots")) return issue(reply, 403, "scope_required");
      model = catalog.models.find(({ id }) => id === modelId);
      if (!model) return issue(reply, 400, "invalid_bot_model");
    }
    const bot = store.updateBot(params.id, principal.userId, { name, instructions, avatar, expectedVersion, model, autoAbout, restoreAboutVersion });
    if (!bot) return issue(reply, 404, "bot_not_found");
    return bot === "conflict" ? issue(reply, 409, "bot_version_conflict") : bot;
  });
  app.get<BotParams>("/v1/bots/:id/artifacts", async ({ principal, params }, reply) => {
    if (!principal.scopes.includes("bots") || !store.ownsBot(params.id, principal.userId)) return issue(reply, 404, "bot_not_found");
    return store.tools.botArtifacts(params.id);
  });
  app.get<BotParams>("/v1/bots/:id/shares", async ({ params, principal }, reply) => {
    if (!principal.scopes.includes("bots") || !store.ownsBot(params.id, principal.userId)) return issue(reply, 404, "bot_not_found");
    return store.workspaces.botShares(params.id);
  });
  app.post<BotParams>("/v1/bots/:id/shares", async ({ params, principal, body }, reply) => {
    const workspace = store.access.workspaceOf(principal.userId);
    if (!workspace || !principal.scopes.includes("bots") || !store.ownsBot(params.id, principal.userId)) return issue(reply, 404, "bot_not_found");
    const applicationId = field(body, "applicationId", 64);
    const userId = field(body, "userId", 64);
    if (!applicationId || !userId) return issue(reply, 400, "invalid_bot_share");
    const share = store.workspaces.shareBot(workspace, params.id, applicationId, userId);
    return share ? reply.code(201).send(share) : issue(reply, 404, "workspace_recipient_not_found");
  });
  app.delete<{ Params: { id: string; shareId: string } }>("/v1/bots/:id/shares/:shareId", async ({ params, principal }, reply) => {
    if (!principal.scopes.includes("bots") || !store.ownsBot(params.id, principal.userId)) return issue(reply, 404, "bot_not_found");
    const runs = store.revokeBotShare(params.id, params.shareId);
    if (!runs) return issue(reply, 404, "bot_share_not_found");
    for (const { runId, pause } of runs) stop(runId, pause);
    return reply.code(204).send();
  });
}
