import { harnessDefinitions } from "@hyperbot/execution/harness-tools";

declare module "fastify" {
  interface FastifyContextConfig { healthProbe?: boolean }
}

import { livenessBody, readinessResponse } from "./health-probes.js";
import { registerVaultApi } from "./vault-api.js";

import { registerApprovalApi, type ApprovalMatcher } from "./approval-api.js";
import { registerLocationApi } from "./location-api.js";
import { timingSafeEqual } from "node:crypto";
import Fastify, { LogController, type FastifyReply, type FastifyRequest, type FastifyServerOptions } from "fastify";
import { nativeIdentity, type Principal } from "@hyperbot/persistence/access";
import { registerAdminApi } from "./admin-api.js";
import { administrativeWorkspace, registerWorkspaceApi } from "./workspace-api.js";
import { registerBotApi } from "./bot-api.js";
import { attachmentMessageInput, isConversationResourceId, readArtifactIds, registerGroupApi, submitGroupMessage, supportsAutomaticTeams } from "./group-api.js";
import { registerUsageApi } from "./usage-api.js";
import { registerTrajectoryApi } from "./trajectory-api.js";
import { registerSteeringApi, steerMessage } from "./steering-api.js";
import { registerTaskApi } from "./task-api.js";
import { registerConnectionApi } from "./connection-api.js";
import { registerConnectorTriggerApi } from "./connector-trigger-api.js";
import { registerComputerApi } from "./computer-api.js";
import { registerMemoryApi } from "./memory-api.js";
import { registerHostExecutionApi } from "./host-execution-api.js";
import type { ConnectorGateway } from "@hyperbot/persistence";
import { serveEvents } from "./events.js";
import type { EventTopic } from "@hyperbot/events";
import { featureUnavailable, registerUnavailable } from "./features.js";
import { field, issue, requestKey, validExpectedAttempt, value } from "./http.js";
import { isTerminal, type AutomationDestinations, type BotModel, type HostToolCatalogReference, type RunState } from "@hyperbot/contracts";
import { readReplyOptions } from "./reply-options.js";
import { type IdentityProvider, type ModelCatalog, type WebhookIngress } from "@hyperbot/core";
import { createExecutionSession, type ExecutionSessionOptions } from "@hyperbot/execution";

const runStates: readonly RunState[] =
  ["queued", "running", "waiting_user", "waiting_computer", "waiting_child", "succeeded", "failed", "interrupted", "cancelled"];

interface Options extends ExecutionSessionOptions {
  mcpCalls?: import("@hyperbot/core").McpDiagnostics;
  reviewPlans?: ApprovalMatcher;
  closeStoreOnClose?: boolean;
  vaultAdmin?: import("@hyperbot/core").VaultAdministration;
  token: string;
  identity?: IdentityProvider;
  webhookIngress?: WebhookIngress;
  modelCatalog?: ModelCatalog;
  diagnostics?: {
    plugins: readonly { id: string; version: string }[];
    hostProfiles: readonly { id: string; version: string; routes: readonly { id: string; version: string; model?: BotModel; mode?: "execution" }[];
      catalogs: readonly HostToolCatalogReference[] }[];
  };
  connector?: ConnectorGateway;
  logger?: FastifyServerOptions["logger"];
}

export function createApi(options: Options) {
  const { store, closeStoreOnClose = true, token, clock = Date.now, steeringPolicy, connector: installedConnector,
    memories, modelCatalog, identity = nativeIdentity, webhookIngress, logger = { level: "warn" } } = options;
  const features = store.features;
  const connector = features.enabled("app-connections") ? installedConnector : undefined;
  const memoryEnabled = features.enabled("bot-memory");
  const contextEnabled = features.enabled("context-history");
  // Default JSON bodies must fit a 64k-char Unicode message (hostExecutionInputLimit) as UTF-8.
  const app = Fastify({ bodyLimit: 1_048_576, logger, logController: new LogController({ disableRequestLogging: true }),
    forceCloseConnections: true, return503OnClosing: false });
  const execution = createExecutionSession(options, {
    queueError(_error, code) { app.log.error({ event: "queue.error", code }, "Job queue failed"); },
    scheduleError(error) { app.log.error({ kind: error instanceof Error ? error.name : "UnknownError" }, "Schedule tick failed"); },
    memoryError(runId) { app.log.warn({ event: "memory.capture_failed", runId }, "Background Bot memory capture failed"); },
  });
  const { queue, tools, artifacts, computers, resumable, capturesMemory, hostExecutions } = execution;
  const canReadExecutionEvents = store.canReadExecutionEvents?.bind(store);
  const executionEventPage = store.executionEventPage?.bind(store);
  app.setErrorHandler((error, request, reply) => {
    const status = value(error, "statusCode");
    if (typeof status === "number" && Number.isInteger(status) && status >= 400 && status < 500) {
      const code = value(error, "code");
      if (code === "FST_ERR_CTP_INVALID_JSON_BODY" || code === "FST_ERR_CTP_EMPTY_JSON_BODY") {
        return issue(reply, status, "invalid_json");
      }
      if (status === 413) return issue(reply, status,
        request.routeOptions.url === "/v1/artifacts/uploads" ? "upload_too_large" : "request_too_large");
      if (status === 415) return issue(reply, status, "unsupported_media_type");
      return issue(reply, status, status === 400 ? "invalid_request" : "request_failed");
    }
    app.log.error({ event: "http.error", route: request.routeOptions.url, status: 500 }, "HTTP request failed");
    return issue(reply, 500, "internal_error");
  });
  app.setNotFoundHandler((_request, reply) => issue(reply, 404, "route_not_found"));
  store.observeRuns((diagnostic) => {
    if (diagnostic.event === "run.issue") {
      const level = diagnostic.code === "context_compressor_fallback" || diagnostic.code === "memory_retriever_fallback" ? "warn" : "error";
      app.log[level](diagnostic, "Run issue");
    } else if (diagnostic.error) {
      app.log.warn(diagnostic, "Run state or delivery requires attention");
    } else app.log.info(diagnostic, "Run activity");
  });
  const expected = Buffer.from(`Bearer ${token}`);
  const shutdown = new AbortController();
  app.decorateRequest("principal");
  function authenticate({ headers }: FastifyRequest) {
    const header = headers.authorization;
    const provided = Buffer.from(header ?? "");
    if (provided.length === expected.length && timingSafeEqual(provided, expected)) return store.access.admin();
    if (!header) return undefined;
    let credential: string | undefined;
    try {
      credential = identity.resolve({ authorization: header, origin: headers.origin });
    } catch {
      return undefined;
    }
    return typeof credential === "string" ? store.access.resolve(credential, headers.origin) : undefined;
  }
  function authorize(request: FastifyRequest): Principal | undefined {
    if (shutdown.signal.aborted) return undefined;
    const principal = authenticate(request);
    return principal === "origin_not_allowed" ? undefined : principal;
  }
  function authenticateRequest(request: FastifyRequest, reply: FastifyReply) {
    if (request.routeOptions.config.healthProbe) return;
    if (shutdown.signal.aborted) return issue(reply, 503, "server_shutting_down");
    if (request.routeOptions.config.signedWebhook || request.routeOptions.config.connectorCallback
      || request.routeOptions.config.workspaceInvitationAcceptance) return;
    const principal = authenticate(request);
    if (principal === "origin_not_allowed") return issue(reply, 403, principal);
    if (!principal) {
      reply.header("WWW-Authenticate", "Bearer");
      return issue(reply, 401, "unauthorized");
    }
    request.principal = principal;
  }
  app.addHook("onRequest", async (request, reply) => {
    reply.header("Cache-Control", "no-store");
    return authenticateRequest(request, reply);
  });
  app.addHook("preHandler", async (request, reply) => {
    // Credential or origin policy may have changed while the body was being read.
    if (request.body !== undefined || shutdown.signal.aborted) return authenticateRequest(request, reply);
  });
  app.addHook("onReady", async () => execution.prepare());
  app.addHook("preClose", async () => {
    shutdown.abort();
    await execution.close();
  });
  app.addHook("onListen", async () => execution.startBackground());
  if (closeStoreOnClose) app.addHook("onClose", async () => { store.close(); });

  const calls = options.mcpCalls;
  if (calls) app.get<{ Querystring: { afterId?: string } }>("/v1/mcp/calls", ({ principal, query }, reply) => {
    if (!principal.scopes.includes("bots") && !principal.scopes.includes("groups")) return issue(reply, 403, "scope_required");
    const cursor = query.afterId ?? "0";
    if (typeof cursor !== "string" || !/^\d+$/.test(cursor) || !Number.isSafeInteger(Number(cursor))) {
      return issue(reply, 400, "invalid_mcp_cursor");
    }
    return calls.read(principal.userId, principal.appId, Number(cursor), id => !!store.visibleRun(id, principal));
  });
  if (options.vaultAdmin) registerVaultApi(app, store, options.vaultAdmin);
  registerAdminApi(app, store, (id, pause) => queue.cancel(id, pause));
  registerWorkspaceApi(app, store, (id, pause) => queue.cancel(id, pause));
  const canSteerConversation = steeringPolicy && resumable ? queue.canSteerConversation.bind(queue) : undefined;
  if (features.enabled("group-chat")) registerGroupApi(app, store, () => queue.wake(), authorize, (id, pause) => queue.cancel(id, pause), !!options.runtime.resume, canSteerConversation);
  else registerUnavailable(app, "group-chat", "/v1/groups");
  registerTaskApi(app, store, tools, artifacts, () => queue.wake(), authorize, (id, pause) => queue.cancel(id, pause), connector,
    options.permissionSources, options.reviewPlans, options.localHarnesses);
  if (hostExecutions) registerHostExecutionApi(app, hostExecutions, store, authorize);
  if (resumable) registerUsageApi(app, store);
  if (resumable || options.localHarnesses) registerTrajectoryApi(app, store);
  if (steeringPolicy && resumable) registerSteeringApi(app, store, (run, queued) => queued ? queue.canSteerConversation(run) : queue.canSteer(run));
  registerComputerApi(app, store, computers, () => queue.wake());
  if (memoryEnabled) registerMemoryApi(app, store, memories, capturesMemory);
  else registerUnavailable(app, "bot-memory", "/v1/bots/:id/memories");
  if (connector) {
    registerConnectionApi(app, store, connector, (id, pause) => queue.cancel(id, pause));
  } else {
    registerUnavailable(app, "app-connections", "/v1/connectors", "/v1/connections");
    app.get("/v1/connections/callback", { config: { connectorCallback: true } }, async (_request, reply) => featureUnavailable(reply, "app-connections"));
  }
  const connectorTriggersEnabled = !!connector?.webhookSecret && features.enabled("connector-triggers");
  const createConnectorTrigger = connector && connectorTriggersEnabled
    ? registerConnectorTriggerApi(app, store, connector, () => queue.wake(), shutdown.signal) : undefined;
  if (!createConnectorTrigger) {
    registerUnavailable(app, "connector-triggers", "/v1/connector-triggers");
    app.post("/v1/hooks/composio", { config: { signedWebhook: true } }, async (_request, reply) => featureUnavailable(reply, "connector-triggers"));
  }
  let webhookBearer = false;
  app.register(async (automations) => {
    const createSchedule = features.enabled("schedules")
      ? (await import("./schedule-api.js")).registerScheduleApi(automations, store, () => queue.wake(), clock) : undefined;
    if (!createSchedule) registerUnavailable(automations, "schedules", "/v1/schedules");
    const verifier = features.enabled("webhooks")
      ? webhookIngress ?? (await import("@hyperbot/automation")).nativeWebhookIngress : undefined;
    webhookBearer = typeof verifier?.verifyBearer === "function";
    const createWebhook = verifier
      ? (await import("./webhook-api.js")).registerWebhookApi(automations, store, () => queue.wake(), verifier, shutdown.signal) : undefined;
    if (!createWebhook) {
      registerUnavailable(automations, "webhooks", "/v1/webhooks");
      automations.post("/v1/hooks/:id", { config: { signedWebhook: true } }, async (_request, reply) => featureUnavailable(reply, "webhooks"));
    }
    const automationCreators = {
      schedule: { create: createSchedule, feature: "schedules" },
      webhook: { create: createWebhook, feature: "webhooks" },
      composio: { create: createConnectorTrigger, feature: "connector-triggers" },
    } as const;
    automations.post("/v1/automations", async ({ body, principal, headers }, reply) => {
      if (!principal.scopes.includes("bots")) return issue(reply, 403, "scope_required");
      const source = value(body, "source");
      if (source !== "schedule" && source !== "webhook" && source !== "composio") return issue(reply, 400, "invalid_automation_source");
      const { create, feature } = automationCreators[source];
      return create ? create({ body: value(body, "spec"), principal, headers }, reply) : featureUnavailable(reply, feature);
    });
  });
  app.get<{ Params: { id: string } }>("/v1/bots/:id/automation-destinations", async ({ params: { id }, principal }, reply) => {
    if (!principal.scopes.includes("bots") || !store.ownsBot(id, principal.userId)) return issue(reply, 404, "bot_not_found");
    const conversations = store.listConversations(id, principal.userId, principal.appId);
    const previews = store.conversations.privatePreviews(conversations.map(({ id }) => id), principal.userId, principal.appId);
    const groups: AutomationDestinations["groups"] = principal.scopes.includes("groups")
      ? store.automationDestinationGroups(principal, id) : [];
    return { conversations: conversations.map((conversation) => ({ ...conversation, preview: previews.get(conversation.id) ?? null })), groups };
  });
  // Unauthenticated container probes. They report only a status word, never diagnostics or configuration.
  const probe = { config: { healthProbe: true } };
  app.get("/health/live", probe, async () => livenessBody());
  app.get("/health/ready", probe, async (_request, reply) => {
    let ready = false;
    if (!shutdown.signal.aborted) {
      try {
        store.queueState();
        const workerId = await runtime.workerId?.();
        const workerReady = !runtime.workerId || !!workerId;
        const models = workerReady ? await modelCatalog?.list(AbortSignal.timeout(4_000)).catch(() => null) : null;
        ready = workerReady && !!models?.defaultModelId && !shutdown.signal.aborted;
      } catch { ready = false; }
    }
    const response = readinessResponse(ready);
    return reply.code(response.code).send(response.body);
  });
  app.get("/v1/health", async ({ principal }, reply) =>
    principal.appId === null ? queue.health() : issue(reply, 403, "owner_required"));
  const { diagnostics, runtime } = options;
  if (diagnostics) app.get("/v1/diagnostics", async ({ principal }, reply) => {
    if (principal.appId !== null) return issue(reply, 403, "owner_required");
    const workerId = await runtime.workerId?.();
    const workerReady = !runtime.workerId || !!workerId;
    const models = await modelCatalog?.list(AbortSignal.timeout(4_000)).catch(() => null);
    return {
      version: 1, ready: workerReady && !!models?.defaultModelId,
      worker: { ready: workerReady, ...(workerId && { id: workerId, ...runtime.workerVersion?.(workerId) }) },
      models: models ?? null,
      plugins: diagnostics.plugins, hostProfiles: diagnostics.hostProfiles,
    };
  });
  app.get("/v1/capabilities", async ({ principal }) => ({
    ...(principal.scopes.includes("bots") ? { botTools: tools.definitions().map(({ name }) => name),
      localHarnesses: options.localHarnesses?.list(principal)?.map(cli => {
        const names = harnessDefinitions(cli.id, tools).map(t => t.name);
        return names.length ? { ...cli, tools: names } : cli;
      }) } : {}),
    apiVersion: 1, execution: "openjiuwen", features: [
      ...(store.archiveChat && store.canArchiveChat?.(principal) ? ["private-chat-archive"] : []),
      ...(features.enabled("group-chat") && principal.scopes.includes("groups") && store.groupSettings && store.updateGroupSettings
        ? ["group-settings"] : []),
      ...(features.enabled("group-chat") && principal.scopes.includes("groups") && memoryEnabled && memories?.groupDecisions
        && memories.deleteMemoryIfVersion && store.access.isHuman(principal.userId) ? ["group-decisions"] : []),
      ...(features.enabled("group-chat") && store.disbandGroup && store.canDisbandGroup?.(principal) ? ["group-disband"] : []),
      ...(principal.scopes.includes("bots") && store.access.isHuman(principal.userId) ? ["permissions"] : []),
      ...(tools.isolatedWorkspace ? ["workspace-permissions"] : []),
      "run-events", "run-cancel", "actions", "artifacts", "workspaces",
      ...(features.enabled("group-chat") && administrativeWorkspace(store, { principal }) ? ["workspace-admin"] : []),
      ...(hostExecutions?.canSubmit(principal) ? ["host-executions", "host-queue", ...(steeringPolicy && resumable ? ["host-steering"] : [])] : []),
      ...(resumable && (principal.scopes.includes("bots") || principal.scopes.includes("groups")) ? ["model-usage"] : []),
      ...((resumable || options.localHarnesses) && (principal.scopes.includes("bots") || principal.scopes.includes("groups")) ? ["run-trajectory"] : []),
      ...(resumable && steeringPolicy && store.access.isHuman(principal.userId)
        && (principal.scopes.includes("bots") || (principal.scopes.includes("groups") && features.enabled("group-chat"))) ? ["run-steering", "queue-only-steering"] : []),
      ...(principal.scopes.includes("bots") || (principal.scopes.includes("groups") && features.enabled("group-chat")) ? ["run-event-feed"] : []),
      ...(store.access.isHuman(principal.userId) ? ["action-inbox-events"] : []),
      ...(principal.scopes.includes("bots") || principal.scopes.includes("groups") ? ["artifact-shares", "artifact-preview"] : []),
      ...(store.access.isHuman(principal.userId)
        && (principal.scopes.includes("bots") || (principal.scopes.includes("groups") && features.enabled("group-chat")))
        ? ["artifact-uploads"] : []),
      ...(memoryEnabled && store.scopedGroupMemory && principal.scopes.includes("bots") ? ["scoped-group-memory"] : []),
      ...(capturesMemory && principal.scopes.includes("bots") ? ["bot-memory-capture"] : []),
      ...(principal.scopes.includes("bots") || (principal.scopes.includes("groups") && features.enabled("group-chat"))
        ? ["conversation-messages", "conversation-run-events", "message-quotes"] : []),
      ...(options.runtime.resume && supportsAutomaticTeams(store, principal) ? ["automatic-teams"] : []),
      ...(principal.scopes.includes("groups") && features.enabled("group-chat") ? ["group-run-context"] : []),
      ...(principal.scopes.includes("bots") || principal.scopes.includes("groups")
        ? ["run-list", "run-context", ...(canReadExecutionEvents && executionEventPage ? ["execution-events"] : [])] : []),
      ...(options.vaultAdmin && principal.appId === null && principal.scopes.includes("bots") && store.access.isHuman(principal.userId)
        ? ["vault-logins"] : []),
      ...(principal.scopes.includes("bots") ? ["direct-runs", "bot-creation-idempotency", "private-conversations", "conversation-run-snapshot", "bot-shares", "run-input-artifacts",
        ...(["bot-memory", "webhooks", "schedules", "local-tools", "bot-creation"] as const).filter((feature) => features.enabled(feature))] : []),
      ...(principal.scopes.includes("bots") && webhookBearer ? ["webhook-bearer"] : []),
      ...(principal.scopes.includes("bots") && features.enabled("webhooks")
        ? ["webhook-creation-idempotency", "webhook-rotation-idempotency",
          ...(store.webhooks.supportsConditions ? ["webhook-conditions"] : [])] : []),
      ...(principal.scopes.includes("bots") && features.enabled("schedules") ? ["schedule-creation-idempotency"] : []),
      ...(principal.scopes.includes("bots") && principal.scopes.includes("connections") && connectorTriggersEnabled
        ? ["connector-trigger-creation-idempotency"] : []),
      ...(principal.scopes.includes("bots") && (features.enabled("schedules") || features.enabled("webhooks")
        || (connectorTriggersEnabled && principal.scopes.includes("connections"))) ? ["automation-create", "automation-destination-options", "automation-private-destination", "automation-run-retry"] : []),
      ...(contextEnabled && (principal.scopes.includes("bots") || (principal.scopes.includes("groups") && features.enabled("group-chat")))
        ? ["context-history"] : []),
      ...(resumable && (principal.scopes.includes("bots") || (principal.scopes.includes("groups") && features.enabled("group-chat")))
        ? ["persistent-agent"] : []),
      ...(principal.scopes.includes("groups") && features.enabled("group-chat")
        ? ["group-chat", "group-artifacts", "result-delivery", ...(features.enabled("bot-handoff") ? ["bot-handoff", "handoff-retry"] : [])] : []),
      ...(principal.scopes.includes("computers") ? ["bot-computer", ...(computers ? ["desktop-cua"] : [])] : []),
      ...(principal.scopes.includes("computers") && computers?.canExportFiles ? ["desktop-artifact-export"] : []),
      ...(principal.scopes.includes("computers") && computers?.canStageArtifacts ? ["desktop-artifact-input"] : []),
      ...(features.enabled("app-connections") && principal.scopes.includes("connections") ? ["connection-settings"] : []),
      ...(connector && (connector.configuredFor?.(principal.userId) ?? connector.configured) !== false && principal.scopes.includes("connections") ? ["app-connections"] : []),
      ...(connectorTriggersEnabled && principal.scopes.includes("connections") && principal.scopes.includes("bots")
        ? ["connector-triggers"] : []),
    ],
  }));
  app.get("/v1/me", async ({ principal }) => store.access.getUser(principal.userId)!);
  if (features.enabled("local-tools")) registerLocationApi(app, store);
  registerApprovalApi(app, store, options.reviewPlans);
  registerBotApi(app, store, tools, (id, pause) => queue.cancel(id, pause), modelCatalog, options.localHarnesses);
  for (const kind of ["bot", "conversation"] as const) {
    app.delete<{ Params: { id: string } }>(`/v1/${kind}s/:id`, async ({ params, principal }, reply) => {
      if (!store.archiveChat || !store.canArchiveChat) return issue(reply, 503, "capability_unavailable");
      if (!store.canArchiveChat(principal)) return issue(reply, 403, "scope_required");
      const result = store.archiveChat(kind, params.id, principal);
      if (result === "forbidden") return issue(reply, 403, "scope_required");
      if (result === "not_found") return issue(reply, 404, kind + "_not_found");
      if (result === "in_use") return issue(reply, 409, "chat_in_use");
      const { stopped, ...receipt } = result;
      if (stopped) for (const { runId, pause } of stopped) queue.cancel(runId, pause);
      return receipt;
    });
  }
  function usableConversation(id: string, principal?: Principal) {
    if (!principal?.scopes.includes("bots")) return undefined;
    const conversation = store.getConversation(id, principal.userId, principal.appId);
    return conversation && store.canUseBot(conversation.botId, principal) ? conversation : undefined;
  }
  function readableConversation(id: string, principal?: Principal) {
    if (!principal) return undefined;
    const conversation = store.conversations.get(id);
    if (!conversation || conversation.workspaceId !== store.access.workspaceOf(principal.userId)) return undefined;
    if (conversation.kind === "private") return usableConversation(id, principal) ? conversation : undefined;
    return features.enabled("group-chat") && principal.scopes.includes("groups") && store.groups.hasMember(id, "user", principal.userId)
      ? conversation : undefined;
  }
  app.post("/v1/conversations", async (request, reply) => {
    const { principal } = request;
    if (!principal.scopes.includes("bots")) return issue(reply, 403, "scope_required");
    const botId = field(request.body, "botId", 64);
    if (!botId || !store.canUseBot(botId, principal)) return issue(reply, 404, "bot_not_found");
    const applicationId = store.ownsBot(botId, principal.userId) ? null : principal.appId;
    const key = request.headers["idempotency-key"];
    if (key !== undefined && !requestKey(key)) return issue(reply, 400, "invalid_idempotency_key");
    const reuseExisting = value(request.body, "reuseExisting");
    if (reuseExisting !== undefined && typeof reuseExisting !== "boolean") return issue(reply, 400, "invalid_request");
    const conversation = store.createConversation(botId, principal.userId, applicationId, key, reuseExisting);
    // A replay of an old creation receipt must never resurrect an archived chat.
    if (key && !store.getConversation(conversation.id, principal.userId, principal.appId)) return issue(reply, 409, "idempotency_conflict");
    return reply.code(201).send(conversation);
  });
  app.get<{ Querystring: { q?: unknown; limit?: unknown } }>("/v1/conversations/search", ({ principal, query }, reply) => {
    if (!principal.scopes.includes("bots") && !principal.scopes.includes("groups")) return issue(reply, 403, "scope_required");
    const q = typeof query.q === "string" ? query.q.trim() : "";
    const limit = query.limit === undefined ? 20
      : typeof query.limit === "string" && /^\d+$/.test(query.limit) ? Number(query.limit) : 0;
    if (!q || q.length > 256 || q.includes("\0") || limit < 1 || limit > 50) return issue(reply, 400, "invalid_search");
    return store.searchConversationMessages?.(q, principal, id => !!readableConversation(id, principal), limit)
      ?? issue(reply, 503, "search_unavailable");
  });
  app.get<{ Querystring: { botId?: unknown; includePreview?: string } }>("/v1/conversations", async (request, reply) => {
    const { principal, query } = request;
    if (!principal.scopes.includes("bots")) return issue(reply, 403, "scope_required");
    if (typeof query.botId !== "string" || !store.canUseBot(query.botId, principal)) return issue(reply, 404, "bot_not_found");
    const conversations = store.listConversations(query.botId, principal.userId, principal.appId);
    if (query.includePreview !== "1") return conversations;
    const previews = store.conversations.privatePreviews(conversations.map(({ id }) => id), principal.userId, principal.appId);
    return conversations.map((conversation) => ({ ...conversation, preview: previews.get(conversation.id) ?? null }));
  });
  app.get<{ Params: { id: string }; Querystring: { includeEventCursor?: string } }>("/v1/conversations/:id/runs", async (request, reply) => {
    if (!request.principal.scopes.includes("bots")) return issue(reply, 403, "scope_required");
    const { id } = request.params;
    if (!usableConversation(id, request.principal)) return issue(reply, 404, "conversation_not_found");
    return request.query.includeEventCursor === "1"
      ? store.conversationRunSnapshot(id, request.principal) : store.listRuns(id, request.principal);
  });
  app.get<{ Params: { id: string } }>("/v1/conversations/:id", async ({ params, principal }, reply) =>
    readableConversation(params.id, principal) ?? issue(reply, 404, "conversation_not_found"));
  app.get<{ Params: { id: string } }>("/v1/conversations/:id/members", async ({ params, principal }, reply) =>
    readableConversation(params.id, principal) ? store.conversations.members(params.id) : issue(reply, 404, "conversation_not_found"));
  app.get<{ Params: { id: string }; Querystring: { before?: unknown } }>("/v1/conversations/:id/chat", async ({ params, principal, query }, reply) => {
    if (!readableConversation(params.id, principal)) return issue(reply, 404, "conversation_not_found");
    if (query.before !== undefined && !isConversationResourceId(query.before)) return issue(reply, 400, "invalid_message_cursor");
    return store.conversationChatPage(params.id, query.before) ?? issue(reply, 400, "invalid_message_cursor");
  });
  app.get<{ Params: { id: string }; Querystring: { after?: unknown } }>("/v1/conversations/:id/messages", async ({ params, principal, query }, reply) => {
    if (!readableConversation(params.id, principal)) return issue(reply, 404, "conversation_not_found");
    if (query.after !== undefined && !isConversationResourceId(query.after)) return issue(reply, 400, "invalid_message_cursor");
    return store.conversations.messages(params.id, query.after) ?? issue(reply, 400, "invalid_message_cursor");
  });
  app.get<{ Params: { id: string } }>("/v1/conversations/:id/messages/events", async (request, reply) => {
    const { id } = request.params;
    if (!readableConversation(id, request.principal)) return issue(reply, 404, "conversation_not_found");
    return serveEvents(reply, request.headers["last-event-id"], { updates: store.eventUpdates, topic: `messages:${id}` },
      () => !!readableConversation(id, authorize(request)), (cursor) => ({ events: store.conversations.eventsAfter(id, cursor) }));
  });
  app.get<{ Params: { id: string } }>("/v1/conversations/:id/events", async (request, reply) => {
    const { id } = request.params;
    const canRead = (principal?: Principal) => readableConversation(id, principal);
    if (!canRead(request.principal)) return issue(reply, 404, "conversation_not_found");
    return serveEvents(reply, request.headers["last-event-id"], { updates: store.eventUpdates, topic: `conversation:${id}` },
      () => !!canRead(authorize(request)), (cursor) => ({ events: store.conversationEventsAfter(id, cursor) }));
  });

  function submit(reply: FastifyReply, botId: string, conversationId: string | null, input: unknown, key: unknown, principal: Principal,
                  dispatch = false, artifactIds: string[] = [], replyToMessageId?: string, replyOptions?: import("@hyperbot/contracts").ReplyOptions) {
    if (!requestKey(key) || typeof input !== "string") {
      return issue(reply, 400, "invalid_run_or_idempotency_key");
    }
    const accepted = store.enqueue(botId, conversationId, input, key, principal, { messageScoped: dispatch, artifactIds, replyToMessageId, replyOptions });
    if (typeof accepted === "string") return issue(reply, 404, accepted);
    if (!accepted) return issue(reply, 409, "idempotency_conflict");
    queue.wake();
    if (dispatch && conversationId) {
      const message = store.messageForRun(conversationId, accepted.run.id);
      if (!message) throw new Error("Conversation run has no source message");
      return reply.code(accepted.created ? 201 : 200).send({ message, runs: [accepted.run] });
    }
    return reply.code(accepted.created ? 202 : 200).send(accepted.run);
  }

  app.post("/v1/runs", async (request, reply) => {
    const { principal } = request;
    if (!principal.scopes.includes("bots")) return issue(reply, 403, "scope_required");
    const botId = field(request.body, "botId", 64);
    if (!botId || !store.canUseBot(botId, principal)) return issue(reply, 404, "bot_not_found");
    const conversationId = field(request.body, "conversationId", 64);
    if (value(request.body, "conversationId") !== undefined) {
      if (!conversationId) return issue(reply, 400, "invalid_conversation_id");
      const conversation = usableConversation(conversationId, principal);
      if (!conversation || conversation.botId !== botId) return issue(reply, 404, "conversation_not_found");
    }
    const files = readArtifactIds(value(request.body, "artifactIds"));
    if (!files) return issue(reply, 400, "invalid_artifact_references");
    return submit(reply, botId, conversationId ?? null, attachmentMessageInput(request.body, files),
      request.headers["idempotency-key"], principal, false, files);
  });
  app.post<{ Params: { id: string }; Querystring: { format?: unknown } }>("/v1/conversations/:id/messages", async (request, reply) => {
    const { principal, params, query } = request;
    if (!principal.scopes.includes("bots") && !principal.scopes.includes("groups")) return issue(reply, 403, "scope_required");
    if (query.format !== undefined && query.format !== "dispatch") return issue(reply, 400, "invalid_message_format");
    const conversation = readableConversation(params.id, principal);
    if (!conversation) return issue(reply, 404, "conversation_not_found");
    if (conversation.kind === "group") return query.format === "dispatch"
      ? submitGroupMessage(store, () => queue.wake(), conversation.id, request, reply, true, canSteerConversation)
      : issue(reply, 404, "conversation_not_found");
    const canonical = query.format === "dispatch";
    const files = canonical ? readArtifactIds(value(request.body, "artifactIds")) : [];
    if (!files) return issue(reply, 400, "invalid_artifact_references");
    const quote = value(request.body, "replyToMessageId");
    if (quote !== undefined && !isConversationResourceId(quote)) return issue(reply, 400, "invalid_message_reference");
    if (canonical) {
      if (value(request.body, "replyMode") !== undefined || value(request.body, "audience") !== undefined) return issue(reply, 400, "invalid_mentions");
      const mentions = value(request.body, "mentionedBotIds");
      if (mentions !== undefined && (!Array.isArray(mentions) || mentions.length)) return issue(reply, 400, "invalid_mentions");
      if (value(request.body, "handoffBotId") !== undefined) return issue(reply, 400, "invalid_handoff");
    }
    const input = attachmentMessageInput(request.body, files);
    const key = request.headers["idempotency-key"];
    const steerIfActive = value(request.body, "steerIfActive");
    if (steerIfActive !== undefined && typeof steerIfActive !== "boolean") return issue(reply, 400, "invalid_request");
    const answerId = canonical ? value(request.body, "answerToActionId") : undefined;
    if (answerId !== undefined && answerId !== null && (!isConversationResourceId(answerId) || quote || files.length)) {
      return issue(reply, 400, "invalid_action_response");
    }
    const control = value(request.body, "control");
    const replyOptions = readReplyOptions(value(request.body, "replyOptions"));
    if (replyOptions === null || (replyOptions && (!canonical || steerIfActive || answerId || control !== undefined))) {
      return issue(reply, 400, "invalid_reply_options");
    }
    if (control !== undefined) {
      if (!canonical || !requestKey(key) || (control !== "status" && control !== "cancel")
        || value(request.body, "input") !== "" || quote || files.length || steerIfActive) return issue(reply, 400, "invalid_request");
      const handled = store.handleActiveFollowUp(conversation.id, conversation.botId, principal, key, control, answerId ?? undefined);
      if (handled === "idempotency_conflict") return issue(reply, 409, "idempotency_conflict");
      if (!handled) return issue(reply, 409, answerId ? "action_unavailable" : "steering_unavailable");
      for (const stopped of handled.stopped) queue.cancel(stopped.runId, stopped.pause);
      return reply.code(handled.replayed ? 200 : 201).send(handled.dispatch);
    }
    if (!replyOptions && answerId !== null && (!steerIfActive || answerId) && input && requestKey(key) && !quote && files.length === 0 && (canonical ||
      ["artifactIds", "mentionedBotIds", "handoffBotId"].every(name => value(request.body, name) === undefined))) {
      const answered = store.answerChatQuestion?.(conversation.botId, conversation.id, input, key, principal, answerId);
      if (answered) {
        if (answered.created) queue.wake();
        return reply.code(answered.created ? (canonical ? 201 : 202) : 200)
          .send(canonical ? { message: answered.message, runs: [answered.run] } : answered.run);
      }
    }
    if (answerId) return issue(reply, 409, "action_unavailable");
    if (canonical && steerIfActive && canSteerConversation && input && requestKey(key) && !quote && files.length === 0) {
      const steered = steerMessage(store, canSteerConversation, request, reply, conversation.id, key, input);
      if (steered) return steered;
    }
    return submit(reply, conversation.botId, conversation.id, input, key, principal, canonical, files, quote, replyOptions);
  });
  app.get<{ Params: { id: string } }>("/v1/runs/:id", async (request, reply) => {
    return store.visibleRun(request.params.id, request.principal) ?? issue(reply, 404, "run_not_found");
  });
  app.get<{ Querystring: { before?: unknown; limit?: unknown; state?: unknown; includeEventCursor?: string } }>("/v1/runs", async ({ principal, query }, reply) => {
    if (!principal.scopes.includes("bots") && !principal.scopes.includes("groups")) return issue(reply, 403, "scope_required");
    const { before, state } = query;
    const limit = query.limit === undefined ? 40 : typeof query.limit === "string" && /^\d{1,3}$/.test(query.limit) ? Number(query.limit) : 0;
    if (limit < 1 || limit > 100 || (before !== undefined && (typeof before !== "string" || !/^[a-zA-Z0-9-]{1,64}$/.test(before)))
      || (state !== undefined && (typeof state !== "string" || !runStates.some((allowed) => allowed === state)))) {
      return issue(reply, 400, "invalid_run_query");
    }
    return store.visibleRuns(principal, { before, limit, state: state as RunState | undefined,
      includeEventCursor: query.includeEventCursor === "1" }) ?? issue(reply, 400, "invalid_run_cursor");
  });
  app.get<{ Params: { id: string } }>("/v1/runs/:id/summary", async ({ params, principal }, reply) => {
    const summary = store.visibleRunSummary(params.id, principal);
    if (!summary) return issue(reply, 404, "run_not_found");
    if (steeringPolicy && resumable && store.canSubmitSteering(params.id, principal) && queue.canSteer(summary.run)) summary.canSteer = true;
    return summary;
  });
  app.get<{ Params: { id: string }; Querystring: { attempt?: unknown } }>("/v1/runs/:id/context", async ({ params, principal, query }, reply) => {
    const run = store.visibleRun(params.id, principal);
    if (!run || !store.canManageRun(params.id, principal.userId)) return issue(reply, 404, "run_not_found");
    const attempt = typeof query.attempt === "string" && /^\d+$/.test(query.attempt) ? Number(query.attempt) : undefined;
    if (query.attempt !== undefined && !Number.isSafeInteger(attempt)) return issue(reply, 400, "invalid_run_attempt");
    return store.runContext(run, attempt) ?? issue(reply, 404, "run_context_not_found");
  });
  app.post<{ Params: { id: string } }>("/v1/runs/:id/cancel", async ({ params, principal, body }, reply) => {
    const run = store.visibleRun(params.id, principal);
    if (!run || !store.canManageRun(run.id, principal.userId)) return issue(reply, 404, "run_not_found");
    const expectedAttempt = value(body, "expectedAttempt");
    if (!validExpectedAttempt(expectedAttempt)) return issue(reply, 400, "invalid_request");
    const onlyIfQueued = value(body, "onlyIfQueued");
    if (onlyIfQueued !== undefined && typeof onlyIfQueued !== "boolean") return issue(reply, 400, "invalid_request");
    const result = store.cancelRun(run, expectedAttempt, onlyIfQueued);
    if (result === "attempt_changed") return issue(reply, 409, "run_attempt_changed");
    for (const stopped of result.stopped) queue.cancel(stopped.runId, stopped.pause);
    return result.run;
  });
  app.post<{ Params: { id: string } }>("/v1/runs/:id/retry-handoff", async ({ params, principal, headers, body }, reply) => {
    if (!features.enabled("bot-handoff")) {
      const run = store.visibleRun(params.id, principal);
      if (!run || !store.isRunOwner(run.id, principal.userId)) return issue(reply, 404, "run_not_found");
      return featureUnavailable(reply, "bot-handoff");
    }
    const key = headers["idempotency-key"];
    if (!requestKey(key)) return issue(reply, 400, "invalid_run_or_idempotency_key");
    const expectedAttempt = value(body, "expectedAttempt");
    if (!validExpectedAttempt(expectedAttempt)) return issue(reply, 400, "invalid_request");
    const result = store.retryHandoff(params.id, key, principal, expectedAttempt);
    if (!result) return issue(reply, 404, "run_not_found");
    if (result === "unavailable") return issue(reply, 409, "handoff_retry_unavailable");
    queue.wake();
    return reply.code(result.created ? 202 : 200).send(result.run);
  });
  app.post<{ Params: { id: string } }>("/v1/runs/:id/retry-automation", async ({ params, principal, headers, body }, reply) => {
    const key = headers["idempotency-key"];
    if (!requestKey(key)) return issue(reply, 400, "invalid_run_or_idempotency_key");
    const expectedAttempt = value(body, "expectedAttempt");
    if (!validExpectedAttempt(expectedAttempt)) return issue(reply, 400, "invalid_request");
    const result = store.retryAutomation(params.id, key, principal, expectedAttempt);
    if (!result) return issue(reply, 404, "run_not_found");
    if (result === "unavailable") return issue(reply, 409, "automation_retry_unavailable");
    queue.wake();
    return reply.code(result.created ? 202 : 200).send(result.run);
  });
  app.get<{ Querystring: { runId?: unknown; conversationId?: unknown } }>("/v1/events", async (request, reply) => {
    const { runId, conversationId } = request.query;
    if ((runId !== undefined && !isConversationResourceId(runId))
      || (conversationId !== undefined && !isConversationResourceId(conversationId))) {
      return issue(reply, 400, "invalid_event_filter");
    }
    const { principal } = request;
    const maySubscribe = (identity: Principal) => identity.scopes.includes("bots")
      || (identity.scopes.includes("groups") && features.enabled("group-chat"));
    if (!maySubscribe(principal)) return issue(reply, 403, "scope_required");
    if (runId && !store.canReadRunEvent(runId, principal)) return issue(reply, 404, "run_not_found");
    if (conversationId && !readableConversation(conversationId, principal)) return issue(reply, 404, "conversation_not_found");
    let subscriber = principal;
    const topic: EventTopic = runId ? `run:${runId}` : conversationId ? `conversation:${conversationId}` : "runs";
    return serveEvents(reply, request.headers["last-event-id"], { updates: store.eventUpdates, topic }, () => {
      const current = authorize(request);
      if (!current || current.userId !== principal.userId || current.appId !== principal.appId
        || current.credentialId !== principal.credentialId || !maySubscribe(current)) return false;
      if (runId && !store.canReadRunEvent(runId, current)) return false;
      if (conversationId && !readableConversation(conversationId, current)) return false;
      subscriber = current;
      return true;
    }, (cursor) => store.visibleRunEvents(subscriber, { runId, conversationId }, cursor),
    (event) => store.canReadRunEvent(event.runId, subscriber, event.type === "run.delivery_changed"));
  });

  app.get<{ Params: { id: string }; Querystring: { follow?: string } }>("/v1/runs/:id/events", async (request, reply) => {
    const { id } = request.params;
    const follow = request.query.follow === "1";
    if (!store.visibleRun(id, request.principal)) return issue(reply, 404, "run_not_found");
    return serveEvents(reply, request.headers["last-event-id"], { updates: store.eventUpdates, topic: `run:${id}` }, () => {
      const principal = authorize(request);
      return !!principal && !!store.visibleRun(id, principal);
    }, (cursor) => {
      const terminal = isTerminal(store.getRun(id)!.state);
      const { events, more } = store.runEventPage(id, cursor, follow ? authorize(request) : undefined);
      const finiteReplay = terminal && !follow;
      return { events, done: finiteReplay && !more, drain: finiteReplay && more, idlePollMs: terminal ? 1000 : undefined };
    });
  });

  app.get<{ Params: { id: string } }>("/v1/runs/:id/execution-events", async (request, reply) => {
    if (!canReadExecutionEvents || !executionEventPage) {
      return reply.code(503).send({ error: "capability_unavailable", feature: "execution-events" });
    }
    const { id } = request.params;
    const canRead = () => {
      const principal = authorize(request);
      return !!principal && canReadExecutionEvents(id, principal);
    };
    if (!canRead()) return issue(reply, 404, "run_not_found");
    return serveEvents(reply, request.headers["last-event-id"], { updates: store.eventUpdates, topic: `run:${id}` },
      canRead, (cursor) => {
        const principal = authorize(request);
        const page = principal && executionEventPage(id, cursor, principal);
        if (!page) return { events: [], done: true };
        return { events: page.events, done: page.terminal && !page.more, drain: page.terminal && page.more };
      });
  });


  return app;
}
