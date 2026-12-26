import type { FastifyInstance, FastifyRequest } from "fastify";
import type { MemoryFact, MemoryImportItem, MemorySettings, MemorySource } from "@hyperbot/contracts";
import { isMemoryDeadline, type MemoryStore } from "@hyperbot/core";
import { field, issue, value } from "./http.js";
import type { RuntimeStore } from "@hyperbot/persistence";

function factValue(input: unknown): MemoryFact | undefined {
  const key = field(input, "key", 80)?.normalize("NFKC").toLowerCase();
  const effectiveAt = value(input, "effectiveAt");
  const state = value(input, "state");
  if (!key || !/^[\p{L}\p{N}._ -]{1,80}$/u.test(key) || !isMemoryDeadline(effectiveAt)
    || (state !== "planned" && state !== "current" && state !== "ended")
    || (state !== "planned" && effectiveAt > new Date().toISOString())) return;
  return { key, state, effectiveAt };
}

function settings(body: unknown): MemorySettings | undefined {
  if (value(body, "expiresAt") !== undefined) return undefined;
  const visibility = value(body, "visibility");
  const pinned = value(body, "pinned");
  const tags = value(body, "tags");
  if (visibility !== undefined && visibility !== "private" && visibility !== "shared") return undefined;
  if (pinned !== undefined && typeof pinned !== "boolean") return undefined;
  if (tags !== undefined && (!Array.isArray(tags) || tags.length > 8
    || tags.some((tag) => typeof tag !== "string" || !tag.trim() || tag.length > 40))) return undefined;
  return {
    ...(visibility === undefined ? {} : { visibility }),
    ...(pinned === undefined ? {} : { pinned }),
    ...(tags === undefined ? {} : { tags: [...new Set((tags as string[]).map((tag) => tag.trim()))] }),
  };
}

export function registerMemoryApi(app: FastifyInstance, store: RuntimeStore, memories: MemoryStore, captureAvailable = false): void {
  type BotParams = { id: string };
  type EntryParams = BotParams & { memoryId: string };
  const owner = ({ principal }: FastifyRequest, botId: string) =>
    principal.scopes.includes("bots") && store.ownsBot(botId, principal.userId);
  const personal = ({ principal }: FastifyRequest) => principal.scopes.includes("bots")
    && store.access.isHuman(principal.userId);
  app.get("/v1/me/memory", async (request, reply) => personal(request)
    ? store.ownerMemory(request.principal.userId, request.principal.appId) : issue(reply, 403, "human_required"));
  app.patch("/v1/me/memory", async (request, reply) => {
    if (!personal(request)) return issue(reply, 403, "human_required");
    const capture = value(request.body, "capture");
    const preference = value(request.body, "preference");
    const preferenceBotIds = value(request.body, "preferenceBotIds");
    if (preferenceBotIds != null && (!Array.isArray(preferenceBotIds) || preferenceBotIds.length > 100
      || preferenceBotIds.some(id => typeof id !== "string" || !store.ownsBot(id, request.principal.userId))
      || new Set(preferenceBotIds).size !== preferenceBotIds.length)) return issue(reply, 400, "invalid_owner_memory");
    if ((capture === undefined && preference === undefined && preferenceBotIds === undefined)
      || (capture !== undefined && (!captureAvailable || typeof capture !== "boolean"))
      || (preference !== undefined && (typeof preference !== "string" || preference.length > 1000 || !preference.isWellFormed()))) {
      return issue(reply, 400, "invalid_owner_memory");
    }
    return store.updateOwnerMemory(request.principal.userId, { capture, preferenceBotIds, preference: preference?.trim() }, request.principal.appId);
  });
  app.get<{ Params: BotParams }>("/v1/bots/:id/memory-use", async (request, reply) =>
    owner(request, request.params.id) ? { enabled: store.memoryEnabled(request.params.id) } : issue(reply, 404, "bot_not_found"));
  app.put<{ Params: BotParams }>("/v1/bots/:id/memory-use", async (request, reply) => {
    if (!owner(request, request.params.id)) return issue(reply, 404, "bot_not_found");
    if (!store.access.isHuman(request.principal.userId)) return issue(reply, 403, "human_required");
    const enabled = value(request.body, "enabled");
    if (typeof enabled !== "boolean") return issue(reply, 400, "invalid_memory_setting");
    store.setMemoryEnabled(request.params.id, enabled);
    return { enabled };
  });
  if (captureAvailable) {
    const status = (id: string, appId: string | null) => ({
      enabled: store.memoryCaptureEnabled(id, appId),
      ...(store.scopedGroupMemory && { groupEnabled: store.groupMemoryCaptureEnabled(id, appId) }),
    });
    app.get<{ Params: BotParams }>("/v1/bots/:id/memory-capture", async (request, reply) =>
      owner(request, request.params.id) ? status(request.params.id, request.principal.appId)
        : issue(reply, 404, "bot_not_found"));
    app.put<{ Params: BotParams }>("/v1/bots/:id/memory-capture", async (request, reply) => {
      if (!owner(request, request.params.id)) return issue(reply, 404, "bot_not_found");
      if (!store.access.isHuman(request.principal.userId)) return issue(reply, 403, "human_required");
      const enabled = value(request.body, "enabled");
      if (typeof enabled !== "boolean") return issue(reply, 400, "invalid_memory_capture_setting");
      store.setMemoryCapture(request.params.id, enabled);
      return status(request.params.id, request.principal.appId);
    });
  }

  const member = ({ principal }: FastifyRequest, id: string, group: unknown): group is string =>
    typeof group === "string" && !!group.trim() && group.length <= 128 && principal.scopes.includes("groups")
      && store.groups.hasMember(group, "user", principal.userId) && store.groups.hasMember(group, "bot", id);
  const roomOwner = ({ principal }: FastifyRequest, id: string) => store.features.enabled("group-chat")
    && principal.scopes.includes("groups") && store.access.isHuman(principal.userId)
    && store.groups.get(id)?.ownerId === principal.userId && store.groups.hasMember(id, "user", principal.userId);
  const mayManage = (request: FastifyRequest, source: MemorySource) =>
    source.ownership === "group" ? !!source.groupId && roomOwner(request, source.groupId)
      : !store.scopedGroupMemory || !source.groupId || (request.principal.scopes.includes("groups")
        && store.groups.hasMember(source.groupId, "user", request.principal.userId));

  if (store.features.enabled("group-chat") && memories?.groupDecisions && memories.deleteMemoryIfVersion) {
    const list = memories.groupDecisions.bind(memories);
    const remove = memories.deleteMemoryIfVersion.bind(memories);
    app.get<{ Params: { id: string } }>("/v1/groups/:id/decisions", async (request, reply) => {
      const { id } = request.params;
      if (!roomOwner(request, id)) return issue(reply, 404, "group_not_found");
      return reply.header("Cache-Control", "no-store").send(list(id)
        .filter(n => n.createdFrom.groupId === id && n.createdFrom.ownership === "group" && n.visibility === "shared"));
    });
    app.delete<{ Params: { id: string; decisionId: string }; Querystring: { expectedVersion?: string } }>(
      "/v1/groups/:id/decisions/:decisionId", async (request, reply) => {
        const { id, decisionId } = request.params;
        if (!roomOwner(request, id)) return issue(reply, 404, "group_not_found");
        const expected = request.query.expectedVersion;
        if (typeof expected !== "string" || !/^[1-9]\d*$/.test(expected) || !Number.isSafeInteger(Number(expected))) {
          return issue(reply, 400, "invalid_memory");
        }
        const note = list(id).find(n => n.id === decisionId && n.createdFrom.groupId === id
          && n.createdFrom.ownership === "group" && n.visibility === "shared");
        if (!note) return issue(reply, 404, "memory_not_found");
        const removed = remove(note.botId, note.id, Number(expected), {
          kind: "manual", groupId: id, userId: request.principal.userId, runId: null, actionId: null,
        });
        if (removed === "conflict") return issue(reply, 409, "memory_version_conflict");
        return removed ? reply.code(204).send() : issue(reply, 404, "memory_not_found");
      });
  }
  const live = (id: string) => memories.iterateMemories?.(id) ?? memories.listMemories(id, Number.MAX_SAFE_INTEGER);

  function provenance(request: FastifyRequest, botId: string): MemorySource | undefined {
    const { body, principal } = request;
    const runId = field(body, "sourceRunId", 64);
    if (value(body, "sourceRunId") !== undefined) {
      const run = runId && store.visibleRun(runId, principal);
      if (!run || run.botId !== botId || !run.conversationId || run.groupId || !store.isRunOwner(run.id, principal.userId)) return undefined;
    }
    return { kind: "manual", userId: principal.userId, runId: runId ?? null, actionId: null };
  }

  app.get<{ Params: BotParams }>("/v1/bots/:id/memories", async (request, reply) =>
    owner(request, request.params.id) ? memories.listMemories(request.params.id).filter(n => mayManage(request, n.createdFrom)) : issue(reply, 404, "bot_not_found"));

  app.get<{ Params: BotParams }>("/v1/bots/:id/memories/export", async (request, reply) => {
    const { id } = request.params;
    if (!owner(request, id)) return issue(reply, 404, "bot_not_found");
    if (!memories.exportMemoryPage) return issue(reply, 501, "memory_export_unavailable");
    const cursor = value(request.query, "cursor");
    if (cursor !== undefined && typeof cursor !== "string") return issue(reply, 400, "invalid_memory_cursor");
    const page = memories.exportMemoryPage(id, cursor);
    if (page === "invalid") return issue(reply, 400, "invalid_memory_cursor");
    if (page === "conflict") return issue(reply, 409, "memory_export_changed");
    return reply.header("Cache-Control", "no-store").send({ ...page, notes: page.notes.filter(n => mayManage(request, n.createdFrom)) });
  });

  app.post<{ Params: BotParams }>("/v1/bots/:id/memories/import", async (request, reply) => {
    const { id } = request.params;
    if (!owner(request, id)) return issue(reply, 404, "bot_not_found");
    if (!memories.importMemories) return issue(reply, 501, "memory_import_unavailable");
    const notes = value(request.body, "notes");
    if (!Array.isArray(notes) || !notes.length || notes.length > 100) return issue(reply, 400, "invalid_memory");
    const rows: MemoryImportItem[] = [];
    for (const note of notes) {
      const text = field(note, "text", 1000);
      const options = settings(note);
      if (!text || !options || (store.scopedGroupMemory && options.visibility === "shared")
        || Object.keys(note).some(k => !["text", "tags", "pinned", "visibility"].includes(k))) {
        return issue(reply, 400, "invalid_memory");
      }
      rows.push({ text, ...options });
    }
    const source: MemorySource = { kind: "manual", userId: request.principal.userId, runId: null, actionId: null };
    return reply.header("Cache-Control", "no-store").send(memories.importMemories(id, rows, source));
  });

  app.post<{ Params: BotParams }>("/v1/bots/:id/memories", async (request, reply) => {
    const { params: { id }, body } = request;
    if (!owner(request, id)) return issue(reply, 404, "bot_not_found");
    const text = field(body, "text", 1_000);
    const options = settings(body);
    const source = provenance(request, id);
    if (!text || !options || !source) return issue(reply, 400, "invalid_memory");
    const group = value(body, "groupId");
    if (store.scopedGroupMemory && !group && options.visibility === "shared") return issue(reply, 400, "invalid_memory");
    const fact = value(body, "fact");
    if ((group !== undefined || fact !== undefined) && !memories.supportsScopedFacts) return issue(reply, 501, "memory_scope_unavailable");
    if (group !== undefined) {
      if (!member(request, id, group) || options.visibility === "private" || source.runId) return issue(reply, 400, "invalid_memory");
      source.groupId = group;
      options.visibility = "shared";
    }
    if (fact !== undefined) {
      const parsed = factValue(fact);
      if (!parsed) return issue(reply, 400, "invalid_memory_fact");
      for (const note of live(id)) {
        if (note.createdFrom.groupId === group && note.createdFrom.fact?.key === parsed.key) return issue(reply, 409, "memory_fact_exists");
      }
      source.fact = parsed;
    }
    return reply.code(201).send(memories.addMemory(id, text, options, source));
  });

  app.post<{ Params: BotParams }>("/v1/bots/:id/memories/expiring", async (request, reply) => {
    const { params: { id }, body } = request;
    if (!owner(request, id)) return issue(reply, 404, "bot_not_found");
    const text = field(body, "text", 1_000);
    const expiresAt = value(body, "expiresAt");
    const source = provenance(request, id);
    if (value(body, "groupId") !== undefined || value(body, "fact") !== undefined || !text || !source || !isMemoryDeadline(expiresAt) || expiresAt <= new Date().toISOString()) {
      return issue(reply, 400, "invalid_memory");
    }
    if (!memories.addExpiringMemory) return issue(reply, 501, "memory_expiry_unavailable");
    const note = memories.addExpiringMemory(id, text, expiresAt, source);
    if (note === "invalid") return issue(reply, 400, "invalid_memory");
    return reply.code(201).send(note);
  });

  app.patch<{ Params: EntryParams }>("/v1/bots/:id/memories/:memoryId", async (request, reply) => {
    const { params: { id, memoryId }, body } = request;
    if (!owner(request, id)) return issue(reply, 404, "bot_not_found");
    const text = field(body, "text", 1_000);
    const options = settings(body);
    const source = provenance(request, id);
    const version = value(body, "expectedVersion");
    if (!options || !source || (value(body, "text") !== undefined && !text)
      || (version !== undefined && (typeof version !== "number" || !Number.isSafeInteger(version) || version < 1))
      || value(body, "groupId") !== undefined
      || (!text && Object.keys(options).length === 0 && value(body, "fact") === undefined)) return issue(reply, 400, "invalid_memory");
    const note = memories.findMemories(id, memoryId).find(m => m.id === memoryId);
    if (!note) return issue(reply, 404, "memory_not_found");
    if (!mayManage(request, note.createdFrom)) return issue(reply, 404, "memory_not_found");
    const group = note.createdFrom.groupId;
    if (store.scopedGroupMemory && !group && options.visibility === "shared") return issue(reply, 400, "invalid_memory");
    if (group && (!member(request, id, group) || options.visibility === "private" || source.runId)) return issue(reply, 400, "invalid_memory");
    const previous = note.updatedFrom.fact ?? note.createdFrom.fact;
    if (previous || value(body, "fact") !== undefined) {
      const next = value(body, "fact") === undefined && !text ? previous : factValue(value(body, "fact"));
      if (!previous || !next || version === undefined || next.key !== previous.key
        || (previous.state !== "planned" && next.effectiveAt < previous.effectiveAt)) return issue(reply, 400, "invalid_memory_fact");
      source.fact = next;
    }
    const edited = memories.updateMemory(id, memoryId, { ...options, ...(text ? { text } : {}),
      ...(version === undefined ? {} : { expectedVersion: version }) }, source);
    if (edited === "conflict") return issue(reply, 409, "memory_version_conflict");
    return edited ?? issue(reply, 404, "memory_not_found");
  });

  app.delete<{ Params: EntryParams; Querystring: { expectedVersion?: string } }>("/v1/bots/:id/memories/:memoryId", async (request, reply) => {
    const { params: { id, memoryId }, principal, query } = request;
    if (!owner(request, id)) return issue(reply, 404, "bot_not_found");
    const source: MemorySource = { kind: "manual", userId: principal.userId, runId: null, actionId: null };
    const original = memories.findMemories(id, memoryId).find(n => n.id === memoryId);
    if (original && !mayManage(request, original.createdFrom)) return issue(reply, 404, "memory_not_found");
    const expected = query.expectedVersion;
    if (expected === undefined) {
      return memories.deleteMemory(id, memoryId, source) ? reply.code(204).send() : issue(reply, 404, "memory_not_found");
    }
    const version = Number(expected);
    if (typeof expected !== "string" || !/^\d+$/.test(expected) || !Number.isSafeInteger(version) || version < 1) {
      return issue(reply, 400, "invalid_memory");
    }
    if (!memories.deleteMemoryIfVersion) {
      const current = memories.findMemories(id, memoryId).find((memory) => memory.id === memoryId);
      if (!current) return issue(reply, 404, "memory_not_found");
      if (current.version !== version) return issue(reply, 409, "memory_version_conflict");
    }
    const removed = memories.deleteMemoryIfVersion
      ? memories.deleteMemoryIfVersion(id, memoryId, version, source) : memories.deleteMemory(id, memoryId, source);
    if (removed === "conflict") return issue(reply, 409, "memory_version_conflict");
    return removed ? reply.code(204).send() : issue(reply, 404, "memory_not_found");
  });

  app.get<{ Params: EntryParams }>("/v1/bots/:id/memories/:memoryId/history", async (request, reply) => {
    const { params: { id, memoryId } } = request;
    if (!owner(request, id)) return issue(reply, 404, "bot_not_found");
    const history = memories.memoryHistory(id, memoryId);
    return history.length && mayManage(request, history[0].source) ? history : issue(reply, 404, "memory_not_found");
  });
}
