import type { VaultInput, VaultRevision, ApprovalSettings, ApprovalRule, LocationInput, OwnerMemoryEdit, BotEdit, ConnectionGrantSpec, ConnectorTriggerSpec, GroupMessageInput, GroupSettingsEdit, MemberKind, MemoryEdit, MemorySettings, ScheduleEdit, ScheduleSpec, TrajectoryQuery, UsageQuery, WebhookSpec } from "@hyperbot/contracts";
import { bytes, mountActions, mountAssets, mountDesktop, mountEventMultiplexer, mountPrivateConversations, memberKind, openLocalApp, resolveActionStream, resourceId, stream, validKey,
  type Cursor, type Id, type Key, type LocalApp, type LocalAppOptions, type WithBody } from "@hyperbot/local-app";
import { groupPreview } from "./ui/navigation.js";

const starterOrder = [
  "web_search", "fetch_webpage", "ask_user", "save_text_artifact", "get_utc_time",
  "schedule_follow_up", "generate_pptx", "generate_xlsx", "generate_docx", "sandbox_python_file", "sandbox_python", "sandbox_bash",
  "computer_shell", "computer_use", "computer_export_file", "computer_stage_artifact",
  "computer_read_task_file", "computer_request_takeover", "computer_use_reset", "computer_browser_fill_secret",
];

function availableStarterTools(botTools: readonly string[] | undefined, hasComputer: boolean): string[] {
  if (!botTools?.length) return [];
  const order = new Map(starterOrder.map((name, index) => [name, index]));
  const available = hasComputer ? botTools : botTools.filter(name => !name.startsWith("computer_"));
  return [...new Set(available)].sort((a, b) =>
    (order.get(a) ?? starterOrder.length) - (order.get(b) ?? starterOrder.length));
}

type SaveResult = Promise<void | "rejected" | "unavailable">;
type Person = { id: string; name: string };
export function createChatApp(options: LocalAppOptions & {
  preselectTools?: boolean;
  groupDirectory?: (userId: string) => Promise<Person[]>;
  userProjectKeys?: { has(userId: string): boolean; save(userId: string, key: string): SaveResult };
  hasProjectKey?: () => boolean;
  saveProjectKey?: (key: string) => SaveResult;
}): LocalApp {
  const preselectTools = options.preselectTools ?? true;
  const { app } = openLocalApp(options, "hyperbot_chat_session");
  mountAssets(app, {
    "/": [new URL("../public/index.html", import.meta.url), "text/html; charset=utf-8"],
    "/chat.css": [new URL("../public/chat.css", import.meta.url), "text/css; charset=utf-8"],
    "/hyperbot-icon.png": [new URL("../public/hyperbot-icon.png", import.meta.url), "image/png"],
    "/harness-check.js": [new URL("./ui/harness-check.js", import.meta.url), "text/javascript; charset=utf-8"],
    "/main.js": [new URL("./ui/main.js", import.meta.url), "text/javascript; charset=utf-8"],
    "/workspace.js": [new URL("./ui/workspace.js", import.meta.url), "text/javascript; charset=utf-8"],
    "/navigation.js": [new URL("./ui/navigation.js", import.meta.url), "text/javascript; charset=utf-8"],
    "/vault.js": [new URL("./ui/vault.js", import.meta.url), "text/javascript; charset=utf-8"],
    "/preferences.js": [new URL("./ui/preferences.js", import.meta.url), "text/javascript; charset=utf-8"],
    "/permissions.js": [new URL("./ui/permissions.js", import.meta.url), "text/javascript; charset=utf-8"],
    "/panel-tabs.js": [new URL("./ui/panel-tabs.js", import.meta.url), "text/javascript; charset=utf-8"],
    "/onboarding.js": [new URL("./ui/onboarding.js", import.meta.url), "text/javascript; charset=utf-8"],
    "/katex.js": [new URL(import.meta.resolve("katex")), "text/javascript; charset=utf-8"],
    "/markdown.js": [new URL("./ui/markdown.js", import.meta.url), "text/javascript; charset=utf-8"],
    "/image-viewer.js": [new URL("./ui/image-viewer.js", import.meta.url), "text/javascript; charset=utf-8"],
    "/copy.js": [new URL("./ui/copy.js", import.meta.url), "text/javascript; charset=utf-8"],
    "/steering.js": [new URL("./ui/steering.js", import.meta.url), "text/javascript; charset=utf-8"],
    "/gmail.js": [new URL("./ui/gmail.js", import.meta.url), "text/javascript; charset=utf-8"],
    "/location.js": [new URL("./ui/location.js", import.meta.url), "text/javascript; charset=utf-8"],
    "/memory-import.js": [new URL("./ui/memory-import.js", import.meta.url), "text/javascript; charset=utf-8"],
    "/group-settings.js": [new URL("./ui/group-settings.js", import.meta.url), "text/javascript; charset=utf-8"],
    "/settings.js": [new URL("./ui/settings.js", import.meta.url), "text/javascript; charset=utf-8"],
    "/automation-settings.js": [new URL("./ui/automation-settings.js", import.meta.url), "text/javascript; charset=utf-8"],
    "/message-actions.js": [new URL("./ui/message-actions.js", import.meta.url), "text/javascript; charset=utf-8"],
    "/navigation-menu.js": [new URL("./ui/navigation-menu.js", import.meta.url), "text/javascript; charset=utf-8"],
    "/confirm.js": [new URL("./ui/confirm.js", import.meta.url), "text/javascript; charset=utf-8"],
    "/usage.js": [new URL("./ui/usage.js", import.meta.url), "text/javascript; charset=utf-8"],
    "/trajectory.js": [new URL("./ui/trajectory.js", import.meta.url), "text/javascript; charset=utf-8"],
    "/inspector.js": [new URL("./ui/inspector.js", import.meta.url), "text/javascript; charset=utf-8"],
  }, new URL("./encoded/", import.meta.url));

  app.get<{ Querystring: UsageQuery }>("/api/usage", ({ query, localClient }) => localClient.usage(query));
  app.get<{ Querystring: TrajectoryQuery & { limit?: string } }>("/api/trajectory", ({ query, localClient }) => {
    const limit = query.limit === undefined ? undefined : /^\d+$/.test(String(query.limit)) ? Number(query.limit) : undefined;
    return localClient.trajectory({
      ...(query.conversationId ? { conversationId: query.conversationId } : {}),
      ...(query.groupId ? { groupId: query.groupId } : {}),
      ...(query.botId ? { botId: query.botId } : {}),
      ...(limit !== undefined ? { limit } : {}),
    });
  });
  app.get<{ Params: { id: string }; Querystring: { attempt?: string } }>("/api/runs/:id/trajectory", ({ params, query, localClient }) => {
    const attempt = query.attempt === undefined ? undefined : /^\d+$/.test(query.attempt) ? Number(query.attempt) : undefined;
    return localClient.runTrajectory(params.id, attempt);
  });

  const { userProjectKeys, groupDirectory } = options;
  const saveKey = "hosted" in options || ("accounts" in options && options.accounts.length !== 1) ? undefined : options.saveProjectKey;
  const saving = new Set<string>();
  if (userProjectKeys || saveKey) app.post<{ Body: { key: string } }>("/api/local/composio-key", { bodyLimit: 1024 }, async ({ body, localClient }, reply) => {
    const key = typeof body?.key === "string" ? body.key.trim() : "";
    if (!/^[!-~]{12,512}$/.test(key)) return reply.code(400).send({ error: "invalid_project_key" });
    if (!(await localClient.capabilities()).features.includes("connection-settings")) {
      return reply.code(403).send({ error: "connections_unavailable" });
    }
    const userId = userProjectKeys ? (await localClient.currentUser()).id : "local";
    if (saving.has(userId)) return reply.code(409).send({ error: "key_update_pending" });
    saving.add(userId);
    try {
      const result = userProjectKeys ? await userProjectKeys.save(userId, key) : await saveKey!(key);
      if (result === "rejected") return reply.code(400).send({ error: "invalid_project_key" });
      if (result === "unavailable") return reply.code(502).send({ error: "verification_unavailable" });
      return { configured: true };
    } finally { saving.delete(userId); }
  });

  app.get("/api/workspace", async ({ localClient: client }) => {
    const [workspace, members, apps, invitations] = await Promise.all([client.currentWorkspace(), client.listWorkspaceMembers(),
      client.listWorkspaceApplications(), client.listWorkspaceInvitations()]);
    return { name: workspace.name, members: members.filter(m => !m.removedAt), apps: apps.filter(a => a.enabled),
      invitations: invitations.filter(i => i.status === "pending") };
  });
  app.post<{ Body: { name: string; applicationId: string } }>("/api/workspace/invitations", ({ localClient, body }, reply) => {
    reply.header("Cache-Control", "no-store");
    return localClient.inviteWorkspaceMember(body?.name, body?.applicationId);
  });
  app.delete<Id>("/api/workspace/invitations/:id", async ({ localClient, params }, reply) => {
    await localClient.revokeWorkspaceInvitation(params.id);
    return reply.code(204).send();
  });
  app.delete<Id>("/api/workspace/members/:id", async ({ localClient, params }, reply) => {
    await localClient.removeWorkspaceMember(params.id);
    return reply.code(204).send();
  });

  // includePreview is a first-prompt label. Sidebar snippets use the current
  // discussion and never forward the rest of the page.
  app.get<Id>("/api/sidebar/bot/:id", async ({ params, localClient: client }) => {
    const [current] = await client.listConversations(params.id);
    const last = current && (await client.conversationChat(current.id)).messages.at(-1);
    return { id: last?.id, conversationId: current?.id, text: last?.text.replace(/\s+/gu, " ").trim().slice(0, 160).toWellFormed() ?? "" };
  });
  app.get<Id>("/api/sidebar/group/:id", async ({ params, localClient: client }) => {
    const [page, members] = await Promise.all([
      client.groupChat(params.id), client.listGroupMembers(params.id).catch(() => []),
    ]);
    const last = groupPreview(page.messages);
    return { id: last?.id, members: members.slice(0, 4), text: last?.text.replace(/\s+/gu, " ").trim().slice(0, 160).toWellFormed() ?? "" };
  });
  app.post<{ Body: { id: string; kind: "login" | "reply" } }>("/api/local-harnesses/check", ({ body, localClient }, reply) => {
    if (typeof body?.id !== "string" || (body.kind !== "login" && body.kind !== "reply") || Object.keys(body).length !== 2)
      return reply.code(400).send({ error: "invalid_harness_check" });
    return localClient.checkLocalHarness(body.id, body.kind);
  });
  app.get("/api/overview", async ({ localClient: client }) => {
    const [user, { features, botTools, localHarnesses }] = await Promise.all([client.currentUser(), client.capabilities()]);
    const [bots, groups] = await Promise.all([
      features.includes("direct-runs") ? client.listBots() : [],
      features.includes("group-chat") ? client.listGroups() : [],
    ]);
    const starterTools = availableStarterTools(botTools, features.includes("bot-computer"));
    return { user, features, bots, groups, starterTools, localHarnesses, preselectTools,
      hosted: "hosted" in options || undefined,
      groupDirectory: groupDirectory ? true : undefined,
      projectKeySetup: !features.includes("connection-settings") ? undefined
        : userProjectKeys ? { personal: true, configured: userProjectKeys.has(user.id) }
        : saveKey ? { configured: options.hasProjectKey?.() ?? features.includes("app-connections") } : undefined };
  });
  app.post<{ Body: { name: string; instructions?: string; key?: string; harnessId?: string; personalCapture?: boolean; enabledTools?: string[] } }>("/api/bots", ({ body, localClient: client }, reply) => {
    if (body.key !== undefined && !validKey(body.key)) return reply.code(400).send({ error: "invalid_idempotency_key" });
    const { enabledTools } = body;
    if (enabledTools !== undefined && (!Array.isArray(enabledTools)
      || !enabledTools.every(name => typeof name === "string" && name.length > 0 && name.length <= 128)
      || new Set(enabledTools).size !== enabledTools.length)) {
      return reply.code(400).send({ error: "invalid_tools" });
    }
    return client.createBot(body.name, body.instructions, {
      idempotencyKey: body.key, harnessId: body.harnessId, personalCapture: body.personalCapture, enabledTools,
    });
  });
  app.delete<Id>("/api/bots/:id", ({ params, localClient }) => localClient.deleteBot(params.id));
  app.delete<Id>("/api/conversations/:id", ({ params, localClient }) => localClient.deleteConversation(params.id));
  app.get("/api/logins", async ({ localClient }) => (await localClient.listVaultEntries()).filter(entry => entry.kind === "login"));
  app.post<WithBody<VaultInput>>("/api/logins", { bodyLimit: 16384 }, ({ body, localClient }) =>
    localClient.createVaultEntry({ kind: "login", capability: "computer_browser_fill_secret",
      botId: body.botId, label: body.label, origin: body.origin, username: body.username, value: body.value }));
  app.post<WithBody<VaultRevision & { value: string }>>("/api/logins/rotate", { bodyLimit: 16384 }, ({ body, localClient }) =>
    localClient.rotateVaultEntry(body, body.value));
  app.post<WithBody<VaultRevision & { botId: string }>>("/api/logins/bind", ({ body, localClient }) =>
    localClient.bindVaultEntry(body, body.botId));
  app.post<WithBody<VaultRevision>>("/api/logins/delete", async ({ body, localClient }, reply) => {
    await localClient.deleteVaultEntry(body);
    return reply.code(204).send();
  });
  app.get<Id>("/api/bots/:id", ({ params, localClient: client }) => client.getBot(params.id));
  app.get("/api/models", ({ localClient: client }) => client.listModels());
  app.get<{ Params: { id: string } }>("/api/bots/:id/about-history", ({ params, localClient }) => localClient.aboutHistory(params.id));
  app.patch<WithBody<BotEdit>>("/api/bots/:id", { bodyLimit: 90_000 }, ({ params, body, localClient: client }) => client.updateBot(params.id, body));
  app.get<Id>("/api/bots/:id/artifacts", ({ params, localClient: client }) => client.listBotArtifacts(params.id));
  app.get<Id>("/api/bots/:id/shares", ({ params, localClient: client }) => client.listBotShares(params.id));
  app.post<Id & WithBody<{ applicationId: string; userId: string }>>("/api/bots/:id/shares",
    async ({ params, body, localClient: client }, reply) =>
      reply.code(201).send(await client.shareBot(params.id, body?.applicationId, body?.userId)));
  app.delete<{ Params: { id: string; shareId: string } }>("/api/bots/:id/shares/:shareId", async ({ params, localClient: client }, reply) => {
    await client.revokeBotShare(params.id, params.shareId);
    return reply.code(204).send();
  });
  app.get<Id>("/api/bots/:id/avatar", async ({ params, localClient: client }, reply) => bytes(reply, await client.botAvatar(params.id)));
  mountPrivateConversations(app);
  app.put<WithBody<{ enabled: boolean }>>("/api/bots/:id/owner-auto-approval", async ({ params, body, localClient }, reply) => {
    await localClient.setOwnerAutoApproval(params.id, body?.enabled);
    return reply.code(204).send();
  });
  const approvalPath = "/api/bots/:id/approval-rules";
  app.put<WithBody<Pick<ApprovalSettings, "mode">>>(approvalPath, async ({ params, body, localClient }, reply) => {
    await localClient.setApprovalMode(params.id, body.mode);
    return reply.code(204).send();
  });
  app.post<WithBody<Pick<ApprovalRule, "effect" | "fingerprint"> & { actionId: string }>>(approvalPath,
    ({ params, body, localClient }) => localClient.saveApprovalRule(params.id, body.actionId, body.fingerprint, body.effect));
  app.delete<{ Params: { id: string; rule: string } }>(approvalPath + "/:rule", async ({ params, localClient }, reply) => {
    await localClient.removeApprovalRule(params.id, params.rule);
    return reply.code(204).send();
  });
  app.get("/api/permissions", async ({ localClient }, reply) => {
    reply.header("Cache-Control", "no-store");
    return localClient.permissions();
  });
  app.get<Id & { Querystring: { includeWorkspace?: string } }>("/api/bots/:id/tools", ({ params, localClient: client, query }) =>
    client.listBotTools(params.id, undefined, { includeWorkspace: query.includeWorkspace === "true" }));
  app.put<WithBody<{ name: string; enabled: boolean }>>("/api/bots/:id/tools", async ({ params, body, localClient: client }, reply) => {
    await client.setBotTool(params.id, body.name, body.enabled);
    return reply.code(204).send();
  });
  app.get<Id>("/api/bots/:id/time-zone", async ({ params, localClient }, reply) => {
    reply.header("Cache-Control", "no-store");
    return { timeZone: await localClient.botTimeZone(params.id) };
  });
  app.put<WithBody<{ timeZone: string }>>("/api/bots/:id/time-zone", async ({ params, localClient, body }) => {
    await localClient.setBotTimeZone(params.id, body.timeZone);
    return { timeZone: await localClient.botTimeZone(params.id) };
  });
  app.delete<Id>("/api/bots/:id/time-zone", async ({ params, localClient }) => {
    await localClient.setBotTimeZone(params.id, null);
    return { timeZone: null };
  });
  app.get<Id>("/api/bots/:id/location", async ({ params, localClient }, reply) => {
    reply.header("Cache-Control", "no-store");
    return { location: await localClient.botLocation(params.id) };
  });
  app.put<WithBody<LocationInput>>("/api/bots/:id/location", async ({ params, localClient, body }) => {
    await localClient.setBotLocation(params.id, body);
    return { location: await localClient.botLocation(params.id) };
  });
  app.delete<Id>("/api/bots/:id/location", async ({ params, localClient }) => {
    await localClient.setBotLocation(params.id, null);
    return { location: null };
  });
  app.get("/api/me/memory", ({ localClient }) => localClient.ownerMemory());
  app.patch<{ Body: OwnerMemoryEdit }>("/api/me/memory", ({ body, localClient }) => localClient.updateOwnerMemory(body));
  app.get<Id>("/api/bots/:id/memory-use", ({ params, localClient: client }) => client.memoryUse(params.id));
  app.put<WithBody<{ enabled: boolean }>>("/api/bots/:id/memory-use", ({ params, body, localClient: client }) =>
    client.setMemoryUse(params.id, body.enabled));
  app.get<Id>("/api/bots/:id/memory-capture", ({ params, localClient: client }) => client.memoryCapture(params.id));
  app.put<WithBody<{ enabled: boolean }>>("/api/bots/:id/memory-capture", ({ params, body, localClient: client }) =>
    client.setMemoryCapture(params.id, body.enabled));
  app.get<Id>("/api/bots/:id/recent-work", async ({ params, localClient: client }) => {
    const { items } = await client.runs({ limit: 50 });
    return items.filter(({ run, canManage }) => canManage && run.botId === params.id && run.conversationId
      && !run.groupId && !run.triggerSource && !run.parentRunId)
      .map(({ run }) => ({ id: run.id, state: run.state, title: run.input.slice(0, 100),
        open: run.state.startsWith("waiting_") || run.state === "running" || run.state === "queued" }))
      .sort((a, b) => Number(b.open) - Number(a.open)).slice(0, 5);
  });
  app.get<Id>("/api/bots/:id/memories/export", async ({ params, localClient: client }, reply) =>
    reply.header("Cache-Control", "no-store").send(await client.exportMemories(params.id)));
  app.post<WithBody<{ notes: (MemorySettings & { text: string })[] }>>("/api/bots/:id/memories/import",
    ({ params, body, localClient: client }) => client.importMemories(params.id, body?.notes));
  app.get<Id>("/api/bots/:id/memory-groups", ({ params, localClient: client }) => client.listGroups({ botId: params.id }));
  app.get<Id>("/api/bots/:id/memories", ({ params, localClient: client }) => client.listMemories(params.id));
  app.get<{ Params: { id: string; memoryId: string } }>("/api/bots/:id/memories/:memoryId/history",
    ({ params, localClient: client }) => client.memoryHistory(params.id, params.memoryId));
  app.post<WithBody<MemorySettings & { text: string; groupId?: string }>>("/api/bots/:id/memories", ({ params, body, localClient: client }) =>
    client.addMemory(params.id, body.text, body));
  app.patch<{ Params: { id: string; memoryId: string }; Body: MemoryEdit }>("/api/bots/:id/memories/:memoryId",
    ({ params, body, localClient: client }) => client.updateMemory(params.id, params.memoryId, body));
  app.delete<{ Params: { id: string; memoryId: string }; Querystring: { expectedVersion?: string } }>(
    "/api/bots/:id/memories/:memoryId", async ({ params, query, localClient: client }, reply) => {
      const expected = query.expectedVersion;
      if (expected !== undefined && (typeof expected !== "string" || !/^\d+$/.test(expected))) {
        return reply.code(400).send({ error: "invalid_memory" });
      }
      await client.deleteMemory(params.id, params.memoryId, expected === undefined ? undefined : Number(expected));
      return reply.code(204).send();
    });
  app.get<Id & { Querystring: { includeEventCursor?: string; includeChat?: string } }>("/api/conversations/:id/runs",
    async ({ params, query, localClient: client }) => {
      if (query.includeEventCursor !== "1") return client.listRuns(params.id);
      const snapshot = await client.conversationRunSnapshot(params.id);
      // Read messages after the watermark so the event subscription can replay intervening changes.
      if (query.includeChat !== "1") return snapshot;
      return { ...snapshot, page: await client.conversationChat(params.id) };
    });
  app.get<{ Querystring: { q?: string } }>("/api/conversations/search", ({ query, localClient }) =>
    localClient.searchConversations(typeof query.q === "string" ? query.q : ""));
  app.get<Id & { Querystring: { before?: string } }>("/api/conversations/:id/chat",
    ({ params, query, localClient: client }) => client.conversationChat(params.id, query.before));
  app.post<WithBody<Key & GroupMessageInput>>("/api/conversations/:id/dispatch",
    ({ params, body: { key, ...message }, localClient: client }, reply) => validKey(key) ? client.postMessage(params.id, message, key)
      : reply.code(400).send({ error: "invalid_message_key" }));
  app.post<WithBody<Key & { input: string }>>("/api/conversations/:id/messages", (request, reply) =>
    validKey(request.body.key) ? request.localClient.sendMessage(request.params.id, request.body.input, request.body.key)
      : reply.code(400).send({ error: "invalid_message_key" }));
  app.get<Cursor>("/api/conversations/:id/events", (request, reply) =>
    stream(request, reply, (cursor, signal) => request.localClient.conversationEvents(request.params.id, cursor, signal)));

  app.post<{ Body: { name: string } }>("/api/groups", ({ body, localClient: client }) => client.createGroup(body.name));
  app.get<Id>("/api/groups/:id/settings", ({ params, localClient }, reply) => {
    reply.header("Cache-Control", "no-store");
    return localClient.groupSettings(params.id);
  });
  app.patch<WithBody<GroupSettingsEdit>>("/api/groups/:id/settings",
    ({ params, body, localClient }) => localClient.updateGroupSettings(params.id, body));
  app.get<Id>("/api/groups/:id/decisions", ({ params, localClient }, reply) => {
    reply.header("Cache-Control", "no-store");
    return localClient.listGroupDecisions(params.id);
  });
  app.delete<{ Params: { id: string; decisionId: string }; Querystring: { expectedVersion?: string } }>(
    "/api/groups/:id/decisions/:decisionId", async ({ params, query, localClient }, reply) => {
      const expected = query.expectedVersion;
      if (typeof expected !== "string" || !/^[1-9]\d*$/.test(expected) || !Number.isSafeInteger(Number(expected))) {
        return reply.code(400).send({ error: "invalid_memory" });
      }
      await localClient.deleteGroupDecision(params.id, params.decisionId, Number(expected));
      return reply.code(204).send();
    });
  app.delete<Id>("/api/groups/:id", ({ params, localClient }) => localClient.deleteGroup(params.id));
  if (groupDirectory) app.get<Id>("/api/groups/:id/candidates", async ({ params, localClient: client }, reply) => {
    const [user, groups] = await Promise.all([client.currentUser(), client.listGroups()]);
    if (!groups.some(g => g.id === params.id && g.ownerId === user.id)) return reply.code(403).send({ error: "group_owner_required" });
    const [people, members] = await Promise.all([groupDirectory(user.id), client.listGroupMembers(params.id)]);
    const existing = new Set(members.map(member => member.id));
    return people.filter(person => person.id !== user.id && !existing.has(person.id)).map(({ id, name }) => ({ id, name }));
  });
  app.get<Id>("/api/groups/:id/members", ({ params, localClient: client }) => client.listGroupMembers(params.id));
  app.get<{ Params: { id: string; botId: string } }>("/api/groups/:id/bots/:botId/avatar",
    async ({ params, localClient: client }, reply) => bytes(reply, await client.botAvatar(params.botId, params.id)));
  app.post<WithBody<{ kind: MemberKind; memberId: string }>>("/api/groups/:id/members", async ({ params, body, localClient: client }, reply) => {
    if (!memberKind(body?.kind) || !resourceId(body?.memberId)) return reply.code(400).send({ error: "invalid_request" });
    if (groupDirectory && body.kind === "user") {
      const people = await groupDirectory((await client.currentUser()).id);
      if (!people.some(person => person.id === body.memberId)) return reply.code(404).send({ error: "member_not_found" });
    }
    await client.addGroupMember(params.id, body.kind, body.memberId);
    return reply.code(204).send();
  });
  app.delete<{ Params: { id: string; kind: MemberKind; memberId: string } }>("/api/groups/:id/members/:kind/:memberId",
    async ({ params, localClient: client }, reply) => {
      await client.removeGroupMember(params.id, params.kind, params.memberId);
      return reply.code(204).send();
    });
  app.get<Id & { Querystring: { before?: string } }>("/api/groups/:id/chat", ({ params, query, localClient: client }) =>
    client.groupChat(params.id, query.before, { includePendingDeliveries: true }));
  app.get<{ Params: { id: string; runId: string } }>("/api/groups/:id/runs/:runId/context",
    ({ params, localClient: client }) => client.groupRunContext(params.id, params.runId));
  app.get<Id>("/api/groups/:id/artifacts", ({ params, localClient: client }) => client.listGroupArtifacts(params.id));
  app.post<WithBody<Key & GroupMessageInput>>("/api/groups/:id/messages",
    ({ params, body: { key, ...message }, localClient: client }, reply) => validKey(key) ? client.postGroupMessage(params.id, message, key)
      : reply.code(400).send({ error: "invalid_message_key" }));
  app.get<Cursor>("/api/groups/:id/events", (request, reply) =>
    stream(request, reply, (cursor, signal) => request.localClient.groupEvents(request.params.id, cursor, signal, { includeMembers: true, includeDeliveries: true, includeSettings: true })));

  mountActions(app);
  mountEventMultiplexer(app, (request, channel) => {
    const action = resolveActionStream(request, channel);
    if (action) return action;
    const conversation = /^\/api\/conversations\/([^/]+)\/events$/.exec(channel);
    if (conversation) {
      let id: string;
      try { id = decodeURIComponent(conversation[1]); } catch { return undefined; }
      return resourceId(id) ? (cursor, signal) => request.localClient.conversationEvents(id, cursor, signal) : undefined;
    }
    const group = /^\/api\/groups\/([^/]+)\/events$/.exec(channel);
    if (group) {
      let id: string;
      try { id = decodeURIComponent(group[1]); } catch { return undefined; }
      return resourceId(id)
        ? (cursor, signal) => request.localClient.groupEvents(id, cursor, signal, { includeMembers: true, includeDeliveries: true, includeSettings: true })
        : undefined;
    }
    return undefined;
  });
  mountDesktop(app);

  app.get<Id>("/api/bots/:id/automation-destinations", ({ params, localClient: client }) => client.automationDestinations(params.id));
  app.get("/api/schedules", ({ localClient: client }) => client.listSchedules({ includeLatest: true }));
  app.post<{ Body: ScheduleSpec & { key?: string } }>("/api/schedules", ({ body: { key, ...spec }, localClient: client }, reply) => {
    if (key !== undefined && !validKey(key)) return reply.code(400).send({ error: "invalid_idempotency_key" });
    return client.createSchedule(spec, key);
  });
  app.post<WithBody<{ reads: string[] }>>("/api/schedules/:id/check/test", ({ params, body, localClient }) =>
    localClient.testScheduleCheck(params.id, body.reads));
  app.put<WithBody<{ reads: string[] | null; approved: true }>>("/api/schedules/:id/check", ({ params, body, localClient }) =>
    localClient.setScheduleCheck(params.id, body.reads, body.approved));
  app.get<Id>("/api/schedules/:id/history", ({ params, localClient: client }) => client.scheduleHistory(params.id));
  app.put<WithBody<{ enabled: boolean }>>("/api/schedules/:id", ({ params, body, localClient: client }) => client.setScheduleEnabled(params.id, body.enabled));
  app.patch<WithBody<ScheduleEdit & { key?: string }>>("/api/schedules/:id", ({ params, body: { key, ...edit }, localClient: client }, reply) => {
    if (key !== undefined && !validKey(key)) return reply.code(400).send({ error: "invalid_idempotency_key" });
    return client.updateSchedule(params.id, edit, key);
  });
  app.delete<{ Params: { id: string }; Querystring: { key?: string } }>("/api/schedules/:id", async ({ params, query, localClient: client }, reply) => {
    if (query.key !== undefined && !validKey(query.key)) return reply.code(400).send({ error: "invalid_idempotency_key" });
    await client.deleteSchedule(params.id, query.key);
    return reply.code(204).send();
  });
  app.post<WithBody<Key>>("/api/schedules/:id/run", ({ params, body, localClient: client }) => client.runScheduleNow(params.id, body.key));
  app.get("/api/webhooks", ({ localClient: client }) => client.listWebhooks({ includeLatest: true }));
  app.post<{ Body: WebhookSpec & { key?: string } }>("/api/webhooks", ({ body: { key, ...spec }, localClient: client }, reply) => {
    if (key !== undefined && !validKey(key)) return reply.code(400).send({ error: "invalid_idempotency_key" });
    return client.createWebhook(spec, key);
  });
  app.get<Id>("/api/webhooks/:id/history", ({ params, localClient: client }) => client.webhookHistory(params.id));
  app.post<WithBody<Key & { replacement: string }>>("/api/webhooks/:id/rotate-secret",
    async ({ params, body, localClient: client }, reply) => {
      if (body !== undefined && (!validKey(body?.key) || typeof body.replacement !== "string")) {
        return reply.code(400).send({ error: "invalid_webhook_rotation" });
      }
      return { secret: await client.rotateWebhookSecret(params.id, body && { idempotencyKey: body.key, replacement: body.replacement }) };
    });
  app.delete<Id>("/api/webhooks/:id", async ({ params, localClient: client }, reply) => {
    await client.disableWebhook(params.id);
    return reply.code(204).send();
  });
  app.get<{ Querystring: { fresh?: string } }>("/api/connectors",
    ({ localClient: client, query }) => client.connectorToolkits({ fresh: query.fresh === "1" }));
  app.get("/api/connector-triggers", ({ localClient: client }) => client.listConnectorTriggers({ includeLatest: true }));
  app.post<{ Body: ConnectorTriggerSpec & { key?: string } }>("/api/connector-triggers", ({ body: { key, ...spec }, localClient: client }, reply) => {
    if (key !== undefined && !validKey(key)) return reply.code(400).send({ error: "invalid_idempotency_key" });
    return client.createConnectorTrigger(spec, key);
  });
  app.get<Id>("/api/connector-triggers/:id/history", ({ params, localClient: client }) => client.connectorTriggerHistory(params.id));
  app.delete<Id>("/api/connector-triggers/:id", async ({ params, localClient: client }, reply) => {
    await client.disableConnectorTrigger(params.id);
    return reply.code(204).send();
  });
  app.get("/api/connections", ({ localClient: client }) => client.listConnections());
  app.post<{ Body: { toolkit: string } }>("/api/connections", ({ body, localClient: client }) => client.connectToolkit(body.toolkit));
  app.delete<Id>("/api/connections/link/:id", async ({ params, localClient: client }, reply) => {
    await client.cancelConnectionLink(params.id);
    return reply.code(204).send();
  });
  app.get<Id>("/api/connections/link/:id", ({ params, localClient: client }) => client.connectionLinkStatus(params.id));
  app.get<Id>("/api/connections/:id/grants", ({ params, localClient: client }) => client.listConnectionGrants(params.id));
  app.get<Id>("/api/connections/:id/tools", ({ params, localClient: client }) => client.listConnectionTools(params.id));
  app.post<WithBody<ConnectionGrantSpec>>("/api/connections/:id/grants", ({ params, body, localClient: client }) => client.grantConnection(params.id, body));
  app.delete<{ Params: { id: string; grantId: string } }>("/api/connections/:id/grants/:grantId", async ({ params, localClient: client }, reply) => {
    await client.removeConnectionGrant(params.id, params.grantId);
    return reply.code(204).send();
  });
  app.delete<Id>("/api/connections/:id", async ({ params, localClient: client }, reply) => {
    await client.revokeConnection(params.id);
    return reply.code(204).send();
  });
  return app;
}
