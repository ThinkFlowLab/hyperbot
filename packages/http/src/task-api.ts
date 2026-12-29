import { workspaceMode, workspaceModes } from "@hyperbot/contracts";
import { harnessDefinitions, workspaceSettings } from "@hyperbot/execution/harness-tools";
import type { BotPermissions } from "@hyperbot/contracts";
import { canGrant } from "./connection-api.js";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { canProposeBot } from "@hyperbot/execution/bot-creation";
import { gmailSearchTool, proposeBotTool, requestConnectorTool, isArtifactImage, maxUploadBytes, svgPreviewPolicy } from "@hyperbot/contracts";
import { validateBotCreationFields } from "./bot-api.js";
import type { ActionRequest, ActionResolution, Artifact, ArtifactPreview } from "@hyperbot/contracts";
import type { ArtifactStore } from "@hyperbot/core";
import { field, issue, requestKey, validExpectedAttempt, value } from "./http.js";
import type { ConnectorGateway, RuntimeStore } from "@hyperbot/persistence";
import type { ToolPause } from "@hyperbot/persistence/tool-store";
import type { ToolRegistry } from "@hyperbot/execution/tools";
import { featureUnavailable } from "./features.js";
import { serveEvents } from "./events.js";
import type { Principal } from "@hyperbot/persistence/access";
import { imageMediaType, isSvgArtifact } from "@hyperbot/persistence/artifact-media";

const previewByteLimit = 64 * 1024;
type ArtifactRoute = { Params: { id: string } };

function getResolution(action: ActionRequest, body: unknown): ActionResolution | undefined {
  const decision = value(body, "decision");
  if (action.kind === "approval") return decision === "approve" || decision === "deny" ? { decision } : undefined;
  const text = field(body, "text", 2000);
  const options = action.parameters.options;
  // ask_user offers options as shortcuts; the user may still type a custom answer unless the model set allowOther: false.
  const customAnswer = action.toolName === "ask_user" && action.parameters.allowOther !== false;
  if (decision === "answer" && text && (customAnswer || !Array.isArray(options) || options.includes(text))) return { decision, text };
  return undefined;
}

export function registerTaskApi(app: FastifyInstance, store: RuntimeStore, registry: ToolRegistry,
                                artifacts: ArtifactStore, wake: () => void,
                                authorize: (request: FastifyRequest) => Principal | undefined,
                                stop: (id: string, pause?: ToolPause) => void, connector?: ConnectorGateway,
                                sources: readonly import("@hyperbot/core").PermissionSource[] = [],
                                plans?: import("./approval-api.js").ApprovalMatcher, localHarnesses?: import("@hyperbot/execution").LocalHarnesses) {
  const { actions, tools } = store;
  const gmailInFlight = new Set<string>();
  const usable = (principal: Principal, runId: string) =>
    store.isRunVisible(runId, principal) && store.canManageRun(runId, principal.userId);
  const human = (principal: Principal | undefined): principal is Principal =>
    !!principal && store.access.isHuman(principal.userId);
  const sharedApp = ({ principal }: FastifyRequest) => principal.appId
    && (principal.scopes.includes("bots") || principal.scopes.includes("groups")) ? principal.appId : undefined;
  const canDownload = (request: FastifyRequest, { id, runId, groupId, published }: Artifact) => {
    const { principal } = request;
    if (!runId) {
      if (groupId) return principal.scopes.includes("groups") && store.groups.hasMember(groupId, "user", principal.userId)
        && (published || store.ownsUpload(id, principal));
      if (principal.scopes.includes("bots") && store.ownsUpload(id, principal)) return true;
    } else if (store.visibleRun(runId, principal) && (published || store.canManageRun(runId, principal.userId))) return true;
    const appId = sharedApp(request);
    return !!(appId && store.workspaces.canReadSharedArtifact(id, appId, principal.userId));
  };
  const readableArtifact = (request: FastifyRequest<ArtifactRoute>) => {
    const artifact = tools.artifact(request.params.id);
    return artifact && canDownload(request, artifact) ? artifact : undefined;
  };
  const readArtifact = (file: Artifact) => tools.readContent(artifacts, file);
  const ownedArtifact = (request: FastifyRequest, id: string, { includePrivateUploads = false } = {}) => {
    const artifact = tools.artifact(id);
    const { principal } = request;
    if (artifact?.runId && store.isRunOwner(artifact.runId, principal.userId) && store.visibleRun(artifact.runId, principal)) return artifact;
    if (includePrivateUploads && artifact && !artifact.runId && !artifact.groupId && principal.scopes.includes("bots")
      && store.ownsUpload(id, principal)) return artifact;
  };

  app.register(async (uploads) => {
    uploads.addContentTypeParser("application/octet-stream", { parseAs: "buffer" }, (_request, body, done) => done(null, body));
    uploads.post<{ Querystring: { groupId?: string }; Body: Buffer }>("/v1/artifacts/uploads", { bodyLimit: maxUploadBytes },
      async ({ query, body, headers, principal }, reply) => {
        const groupId = query.groupId ?? null;
        if (!principal.scopes.includes(groupId === null ? "bots" : "groups")) return issue(reply, 403, "scope_required");
        if (!human(principal)) return issue(reply, 403, "human_action_required");
        if (groupId !== null && !store.groups.hasMember(groupId, "user", principal.userId)) return issue(reply, 404, "group_not_found");
        if (groupId !== null && !store.features.enabled("group-chat")) return featureUnavailable(reply, "group-chat");
        const key = headers["idempotency-key"];
        if (!requestKey(key) || !Buffer.isBuffer(body)) return issue(reply, 400, "invalid_artifact_upload");
        const header = headers["x-hyperbot-file-name"];
        let name = "";
        try { if (typeof header === "string") name = decodeURIComponent(header).trim(); }
        catch { return issue(reply, 400, "invalid_artifact_upload"); }
        if (!name || name.length > 120 || /[\/\\\x00-\x1f\x7f]/.test(name)) return issue(reply, 400, "invalid_artifact_upload");
        const result = store.saveUpload(artifacts, principal, key, groupId, name, body);
        if (!result) return issue(reply, 409, "idempotency_conflict");
        return reply.code(result.created ? 201 : 200).send(result.file);
      });
  });

  app.get("/v1/permissions", async (request, reply) => {
    const { principal } = request;
    if (!human(principal) || !principal.scopes.includes("bots")) return issue(reply, 403, "scope_required");
    reply.header("Cache-Control", "no-store");
    const definitions = registry.definitions();
    const grants = connector && principal.scopes.includes("connections")
      ? store.connections.list(principal.userId).filter(account => account.status === "active").flatMap(account =>
        store.connections.grants(account.id).filter(grant => canGrant(store, request, grant.botId, grant.groupId))
          .map(({ id, connectionId, botId, tool, groupId, effect, fixedArguments }) =>
            ({ botId, id, connectionId, tool, groupId, effect, toolkit: account.toolkit, constrained: !!Object.keys(fixedArguments).length })))
      : undefined;
    return store.listBots(principal.userId).map(({ id: botId }): BotPermissions => {
      const enabled = tools.enabled(botId);
      const harness = store.botHarness(botId);
      const subject = Object.freeze({ botId, userId: principal.userId, appId: principal.appId });
      const rules = sources.flatMap(source => source(subject)).filter(rule => !rule.groupId ||
        (principal.scopes.includes("groups") && store.groups.hasMember(rule.groupId, "user", principal.userId)
          && store.groups.hasMember(rule.groupId, "bot", botId)));
      const policy = plans?.supports(botId, subject.appId) ? store.approvalRules.read(subject) : undefined;
      return {
        ...(plans?.supportsOwnerAutoApproval?.(subject.appId) && store.ownsBot(botId, subject.userId)
          && store.canUseBot(botId, principal) && { ownerAutoApproval: store.approvalRules.ownerAutoApproval(subject) }),
        ...(policy && { approvalSettings: { enabled: true, mode: policy.mode ?? "auto_review", rules: policy.rules } }),
        botId,
        ...(rules.length && { rules }),
        tools: (harness ? harnessDefinitions(harness, registry) : definitions).filter(tool => enabled.has(tool.name) && !workspaceModes.some(mode => mode === tool.name)).map(({ name, effect }) => ({
          name, effect, approval: effect === "write" ? "write" : effect === "user_input" ? "question"
            : effect === "desktop" ? "provider" : "none",
        })),
        ...(store.features.enabled("local-tools") && { location: !!store.location(principal.userId, principal.appId, botId) }),
        ...(grants && { connections: grants.filter(grant => grant.botId === botId).map(({ botId: _, ...item }) => item) }),
      };
    });
  });

  app.get<{ Params: { id: string }; Querystring: { conversationId?: string; groupId?: string } }>(
    "/v1/bots/:id/skills", async ({ params, query, principal }, reply) => {
      const { id: botId } = params;
      const { userId, appId, scopes } = principal;
      const { groupId, conversationId } = query;
      const target = groupId ?? conversationId;
      if (Object.keys(query).length !== 1 || typeof target !== "string" || !target.trim()) {
        return issue(reply, 400, "invalid_skill_target");
      }
      if (!scopes.includes("bots") || !store.ownsBot(botId, userId) || !store.canUseBot(botId, principal)
          || (groupId ? !scopes.includes("groups") || !store.groups.hasMember(groupId, "user", userId)
            || !store.groups.hasMember(groupId, "bot", botId)
            : store.getConversation(target, userId, appId)?.botId !== botId)) {
        return issue(reply, 404, "skill_target_not_found");
      }
      if (store.botHarness(botId)) return [];
      return registry.skillSummaries({ botId, userId, appId, conversationId: conversationId ?? null, groupId: groupId ?? null });
    });

  app.get<{ Params: { id: string }; Querystring: { includeWorkspace?: string } }>("/v1/bots/:id/tools", async ({ params, principal, query }, reply) => {
    if (!principal.scopes.includes("bots") || !store.ownsBot(params.id, principal.userId)) return issue(reply, 404, "bot_not_found");
    const enabled = tools.enabled(params.id);
    const id = store.botHarness(params.id);
    if (id && !localHarnesses?.list(principal)) return [];
    const selected = workspaceMode(enabled, !!id);
    const definitions = id ? harnessDefinitions(id, registry) : [...workspaceSettings(registry), ...registry.definitions()];
    return definitions.flatMap(tool => {
      if (!workspaceModes.some(mode => mode === tool.name)) return [{ ...tool, enabled: enabled.has(tool.name) }];
      return query.includeWorkspace === "true" ? [{ ...tool, enabled: selected === tool.name }] : [];
    });
  });

  app.put<{ Params: { id: string; name: string } }>("/v1/bots/:id/tools/:name", async ({ params, body, principal }, reply) => {
    if (!principal.scopes.includes("bots") || !store.ownsBot(params.id, principal.userId)) return issue(reply, 404, "bot_not_found");
    const id = store.botHarness(params.id);
    const available = id ? localHarnesses?.list(principal) && harnessDefinitions(id, registry).some(t => t.name === params.name)
      : registry.has(params.name) || workspaceSettings(registry).some(t => t.name === params.name);
    if (!available) return issue(reply, 404, "tool_not_found");
    const enabled = value(body, "enabled");
    if (typeof enabled !== "boolean") return issue(reply, 400, "invalid_tool_state");
    for (const { runId, pause } of store.setBotTool(params.id, params.name, enabled)) stop(runId, pause);
    return reply.code(204).send();
  });

  function pending(principal: Principal, runId?: string): ActionRequest[] {
    if (!human(principal)) return [];
    const allowedRuns = new Map<string, boolean>();
    const canActOnRun = (id: string) => {
      let ok = allowedRuns.get(id);
      if (ok === undefined) {
        ok = usable(principal, id) && store.canExecute(id);
        allowedRuns.set(id, ok);
      }
      return ok;
    };
    return actions.pending(principal.userId, Date.now(), canActOnRun, runId).map((action) => {
      if (plans && principal.scopes.includes("bots") && store.ownsBot(action.botId, principal.userId)
        && store.toolScope(action.runId)?.appId === principal.appId && plans.supports(action.botId, principal.appId)) {
        const approvalPlan = plans.match(action.id);
        if (approvalPlan) return { ...action, approvalPlan };
      }
      if (action.toolName !== "computer_stage_artifact") return action;
      const artifact = store.authorizedInputArtifacts(action.runId).find(({ id }) => id === action.parameters.artifact_id);
      return artifact ? { ...action, inputArtifact: { id: artifact.id, name: artifact.name } } : action;
    });
  }

  app.get<{ Querystring: { runId?: string } }>("/v1/actions", async ({ principal, query }) => pending(principal, query.runId));
  app.get("/v1/actions/inbox", async ({ principal }, reply) => {
    if (!human(principal)) return issue(reply, 403, "human_action_required");
    return { items: pending(principal), eventCursor: actions.cursor() };
  });
  app.get("/v1/actions/events", async (request, reply) => {
    if (!human(request.principal)) return issue(reply, 403, "human_action_required");
    let scanned = 0;
    return serveEvents(reply, request.headers["last-event-id"], { updates: store.eventUpdates, topic: "actions" },
      () => human(authorize(request)), (cursor) => {
        const principal = authorize(request);
        if (!human(principal)) return { events: [], done: true };
        const page = actions.events(principal.userId, Math.max(cursor, scanned), (id) => usable(principal, id));
        scanned = page.scanned;
        return page;
      });
  });

  app.post<{ Params: { id: string } }>("/v1/actions/:id/resolve", async (request, reply) => {
    const action = actions.get(request.params.id);
    if (!action || !usable(request.principal, action.runId)) return issue(reply, 404, "action_not_found");
    if (!store.access.isHuman(request.principal.userId)) return issue(reply, 403, "human_action_required");
    const attempt = value(request.body, "expectedAttempt");
    if (!validExpectedAttempt(attempt)) return issue(reply, 400, "invalid_run_attempt");
    const currentAttempt = () => attempt === undefined || (store.getRun(action.runId)?.attempt ?? 0) === attempt;
    if (!currentAttempt()) return issue(reply, 409, "run_attempt_changed");
    if (action.kind === "takeover") return issue(reply, 409, "computer_handback_required");
    if (action.toolName === "computer_browser_fill_secret" && (request.principal.appId !== null
      || !store.ownsBot(action.botId, request.principal.userId))) return issue(reply, 404, "action_not_found");
    if (action.toolName === gmailSearchTool) {
      const { principal } = request;
      const decision = value(request.body, "decision");
      const connectionId = field(request.body, "connectionId", 64);
      const query = field(action.parameters, "query", 500);
      const authorized = () => {
        const scope = store.toolScope(action.runId);
        return !!scope && scope.userId === principal.userId && scope.appId === principal.appId
          && store.access.canUsePrincipal(principal, "connections") && !!connector?.canSearchGmail?.(scope)
          && actions.get(action.id)?.status === "pending" && Date.parse(action.expiresAt) > Date.now() && store.canExecute(action.runId);
      };
      if (!authorized()) return issue(reply, 409, "action_unavailable");
      if (gmailInFlight.has(action.id)) return issue(reply, 409, "gmail_search_in_progress");
      const finish = (text: string) => {
        const updated = store.resolveAction(action, { decision: "answer", text }, { id: principal.userId });
        wake();
        return updated;
      };
      if (decision === "deny") return finish("The user declined this Gmail search.");
      if (decision !== "search_gmail" || !connectionId || !query) return issue(reply, 400, "invalid_action_response");
      const account = store.connections.account(connectionId);
      if (account?.userId !== principal.userId || account.toolkit !== "gmail" || account.status !== "active"
        || !connector?.searchGmail) return issue(reply, 404, "connection_not_found");
      const stillAuthorized = () => currentAttempt() && authorized() && store.connections.account(account.id)?.status === "active";
      gmailInFlight.add(action.id);
      try {
        const text = await connector.searchGmail(account, query, AbortSignal.timeout(30_000), stillAuthorized);
        if (!currentAttempt()) return issue(reply, 409, "run_attempt_changed");
        if (!stillAuthorized()) return issue(reply, 409, "action_unavailable");
        return finish(text);
      } catch {
        if (!currentAttempt()) return issue(reply, 409, "run_attempt_changed");
        return issue(reply, 502, "gmail_search_unavailable");
      } finally {
        gmailInFlight.delete(action.id);
      }
    }
    if (action.toolName === proposeBotTool) {
      const { principal } = request;
      const decision = value(request.body, "decision");
      const declineText = "The user declined creating this Bot.";
      const isDecline = decision === "deny" || (decision === "answer" && field(request.body, "text", 32) === "Decline");
      if (action.status !== "pending") {
        if (isDecline && JSON.stringify(action.resolution) === JSON.stringify({ decision: "answer", text: declineText })) return action;
        return issue(reply, 409, "action_already_closed");
      }
      const scope = store.toolScope(action.runId);
      const authorized = !!scope
        && scope.userId === principal.userId
        && scope.appId === principal.appId
        && principal.scopes.includes("bots")
        && store.access.canUsePrincipal(principal, "bots")
        && canProposeBot(store, scope);
      if (Date.parse(action.expiresAt) <= Date.now() || !store.canExecute(action.runId) || !authorized) {
        wake();
        return issue(reply, 409, "action_unavailable");
      }
      if (isDecline) {
        const updated = store.resolveAction(action, { decision: "answer", text: declineText }, { id: principal.userId });
        wake();
        return updated;
      }
      if (decision !== "create_bot") return issue(reply, 400, "invalid_action_response");
      const botBody = value(request.body, "bot");
      if (!botBody || typeof botBody !== "object" || Array.isArray(botBody)) return issue(reply, 400, "invalid_bot");
      const validated = validateBotCreationFields(botBody, registry, store.access.isHuman(principal.userId));
      if (!validated.ok) return issue(reply, 400, validated.code);
      const resolved = store.resolveBotProposal(action, validated, principal.userId);
      if (!resolved) return issue(reply, 409, "action_already_closed");
      wake();
      return { ...resolved.action, createdBot: resolved.bot };
    }
    const resolution = getResolution(action, request.body);
    if (!resolution) return issue(reply, 400, "invalid_action_response");
    if (action.status !== "pending") {
      if (JSON.stringify(action.resolution) === JSON.stringify(resolution)) return action;
      return issue(reply, 409, "action_already_closed");
    }
    if (Date.parse(action.expiresAt) <= Date.now() || !store.canExecute(action.runId)) {
      wake();
      return issue(reply, 409, "action_unavailable");
    }
    if (action.toolName === requestConnectorTool) {
      const scope = store.toolScope(action.runId);
      const { principal } = request;
      if (!scope || scope.userId !== principal.userId || scope.appId !== principal.appId ||
        !store.access.canUsePrincipal(principal, "connections") || !connector?.canRequestConnector?.(scope)) {
        return issue(reply, 409, "action_unavailable");
      }
      if (resolution.decision !== "answer" || !["Connected", "Decline"].includes(resolution.text)) {
        return issue(reply, 400, "invalid_action_response");
      }
      if (resolution.text === "Connected" && !store.connections.list(scope.userId).some(account =>
        account.status === "active" && account.toolkit === action.parameters.toolkit)) return issue(reply, 409, "connection_required");
    }
    const updated = store.resolveAction(action, resolution, { id: request.principal.userId });
    wake();
    return updated;
  });

  app.get<{ Params: { id: string } }>("/v1/runs/:id/expired-approval", async ({ params, principal }, reply) => {
    const summary = store.expiredApproval(params.id, principal);
    if (!summary) return issue(reply, 404, "run_not_found");
    reply.header("Cache-Control", "no-store");
    return {
      ...summary,
      actions: summary.actions.map((action) => {
        if (action.toolName !== "computer_stage_artifact") return action;
        const artifact = store.authorizedInputArtifacts(action.runId).find(({ id }) => id === action.parameters.artifact_id);
        return artifact ? { ...action, inputArtifact: { id: artifact.id, name: artifact.name } } : action;
      }),
    };
  });

  app.post<{ Params: { id: string } }>("/v1/runs/:id/request-approval", async ({ params, principal }, reply) => {
    if (!usable(principal, params.id)) return issue(reply, 404, "run_not_found");
    if (!human(principal)) return issue(reply, 403, "human_action_required");
    const result = store.requestApprovalAgain(params.id, principal);
    if (!result) return issue(reply, 404, "run_not_found");
    if (result === "unavailable") return issue(reply, 409, "approval_retry_unavailable");
    wake();
    return result;
  });

  app.get<{ Params: { id: string } }>("/v1/runs/:id/artifacts", async ({ params, principal }, reply) => {
    if (!store.visibleRun(params.id, principal)) return issue(reply, 404, "run_not_found");
    return tools.artifacts(params.id, store.canManageRun(params.id, principal.userId));
  });
  app.get<{ Params: { id: string } }>("/v1/runs/:id/input-artifacts", async (request, reply) => {
    const { params, principal } = request;
    if (!store.visibleRun(params.id, principal)) return issue(reply, 404, "run_not_found");
    return store.authorizedInputArtifacts(params.id).filter((file) => canDownload(request, file));
  });
  app.get<{ Params: { id: string } }>("/v1/runs/:id/deliveries", async ({ params, principal }, reply) =>
    store.listResultDeliveries(params.id, principal) ?? issue(reply, 404, "run_not_found"));
  app.post<{ Params: { id: string; deliveryId: string } }>("/v1/runs/:id/deliveries/:deliveryId/retry", async ({ params, principal }, reply) => {
    const delivery = store.retryResultDelivery(params.id, params.deliveryId, principal, (artifact) => !!readArtifact(artifact));
    if (!delivery) return issue(reply, 404, "delivery_not_found");
    if (delivery === "unavailable") return issue(reply, 409, "delivery_destination_unavailable");
    if (delivery === "artifact_content_unavailable") return issue(reply, 503, delivery);
    return delivery;
  });
  app.post<{ Params: { id: string } }>("/v1/artifacts/:id/publish", async (request, reply) => {
    const artifact = ownedArtifact(request, request.params.id);
    if (!artifact) return issue(reply, 404, "artifact_not_found");
    if (!artifact.groupId) return issue(reply, 409, "artifact_has_no_group");
    if (!store.features.enabled("group-chat")) return featureUnavailable(reply, "group-chat");
    if (!artifact.published && !readArtifact(artifact)) return issue(reply, 503, "artifact_content_unavailable");
    const published = store.publishArtifact(artifact.id, request.principal);
    if (!published) return issue(reply, 404, "artifact_not_found");
    return published === "pending" ? issue(reply, 503, "result_delivery_pending") : published;
  });
  app.get("/v1/artifacts/shared", async (request, reply) => {
    const appId = sharedApp(request);
    if (!appId) return issue(reply, 403, "app_scope_required");
    return store.workspaces.sharedArtifactIds(appId, request.principal.userId).flatMap((id) => tools.artifact(id) ?? []);
  });
  const uploadSharing = { includePrivateUploads: true };
  app.get<{ Params: { id: string } }>("/v1/artifacts/:id/shares", async (request, reply) =>
    ownedArtifact(request, request.params.id, uploadSharing) ? store.workspaces.artifactShares(request.params.id) : issue(reply, 404, "artifact_not_found"));
  app.post<{ Params: { id: string } }>("/v1/artifacts/:id/shares", async (request, reply) => {
    const artifact = ownedArtifact(request, request.params.id, uploadSharing);
    const workspace = store.access.workspaceOf(request.principal.userId);
    if (!artifact || !workspace) return issue(reply, 404, "artifact_not_found");
    const applicationId = field(request.body, "applicationId", 64);
    const userId = field(request.body, "userId", 64);
    if (!applicationId || !userId) return issue(reply, 400, "invalid_artifact_share");
    const share = store.workspaces.shareArtifact(workspace, artifact.id, applicationId, userId);
    return share ? reply.code(201).send(share) : issue(reply, 404, "workspace_recipient_not_found");
  });
  app.delete<{ Params: { id: string; shareId: string } }>("/v1/artifacts/:id/shares/:shareId", async (request, reply) => {
    const { id, shareId } = request.params;
    if (!ownedArtifact(request, id, uploadSharing)) return issue(reply, 404, "artifact_not_found");
    if (!store.workspaces.revokeArtifactShare(id, shareId)) return issue(reply, 404, "artifact_share_not_found");
    return reply.code(204).send();
  });
  app.get<ArtifactRoute>("/v1/artifacts/:id/preview", async (request, reply) => {
    const artifact = readableArtifact(request);
    if (!artifact) return issue(reply, 404, "artifact_not_found");
    const { id, name, mediaType } = artifact;
    if (mediaType !== "text/plain" && mediaType !== "text/markdown") return issue(reply, 415, "artifact_preview_unavailable");
    const content = readArtifact(artifact);
    if (!content) return issue(reply, 404, "artifact_content_unavailable");
    const truncated = content.length > previewByteLimit;
    try {
      // Keep a partial UTF-8 character buffered when the byte limit cuts it off.
      const text = new TextDecoder("utf-8", { fatal: true }).decode(content.subarray(0, previewByteLimit), { stream: truncated });
      return { id, name, mediaType, text, truncated } satisfies ArtifactPreview;
    } catch {
      return issue(reply, 415, "artifact_preview_unavailable");
    }
  });
  app.get<ArtifactRoute>("/v1/artifacts/:id/download", async (request, reply) => {
    const artifact = readableArtifact(request);
    if (!artifact) return issue(reply, 404, "artifact_not_found");
    const content = readArtifact(artifact);
    if (!content) return issue(reply, 404, "artifact_content_unavailable");
    if (artifact.mediaType === "image/svg+xml") reply.header("Content-Security-Policy", svgPreviewPolicy);
    const filename = encodeURIComponent(artifact.name).replace(/['()*]/g, (part) => `%${part.charCodeAt(0).toString(16)}`);
    return reply.type(artifact.mediaType).header("X-Content-Type-Options", "nosniff")
      .header("Content-Disposition", `attachment; filename*=UTF-8''${filename}`).send(Buffer.from(content));
  });
  app.get<ArtifactRoute>("/v1/artifacts/:id/image", async (request, reply) => {
    const artifact = readableArtifact(request);
    if (!artifact) return issue(reply, 404, "artifact_not_found");
    const svg = artifact.mediaType === "image/svg+xml";
    if (!svg && !isArtifactImage(artifact.mediaType)) return issue(reply, 415, "artifact_preview_unavailable");
    const content = readArtifact(artifact);
    if (!content || !(svg ? isSvgArtifact(artifact.name, content) : imageMediaType(content) === artifact.mediaType)) {
      return issue(reply, 404, "artifact_content_unavailable");
    }
    if (svg) reply.header("Content-Security-Policy", svgPreviewPolicy).header("Referrer-Policy", "no-referrer");
    return reply.type(artifact.mediaType).header("X-Content-Type-Options", "nosniff").send(Buffer.from(content));
  });
}
