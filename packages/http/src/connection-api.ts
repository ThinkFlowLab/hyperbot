import { randomBytes, randomUUID } from "node:crypto";
import type { FastifyInstance, FastifyRequest } from "fastify";
import type { ConnectorGateway, RuntimeStore } from "@hyperbot/persistence";
import { field, isObject, issue, value } from "./http.js";
import { featureUnavailable } from "./features.js";
import { isLocalConnectorAuth, publicConnectorAuthConfigId } from "@hyperbot/persistence/connector-gateway";
import type { ToolPause } from "@hyperbot/persistence/tool-store";

declare module "fastify" {
  interface FastifyContextConfig { connectorCallback?: boolean }
}

function connectorFailure(error: unknown, fallback: string) {
  for (let depth = 0; depth < 3 && isObject(error); depth++, error = error.cause) {
    const status = error.status ?? error.statusCode ?? value(error.response, "status");
    if (status === 401 || status === 403) return "connector_auth_rejected";
    if (status === 429) return "connector_rate_limited";
    if (error.code === "ENOTFOUND" || error.code === "EAI_AGAIN") return "connector_dns_failed";
    if (status === 408 || status === 504 || error.name === "TimeoutError" || error.code === "ETIMEDOUT"
        || error.code === "UND_ERR_CONNECT_TIMEOUT") return "connector_timeout";
  }
  return fallback;
}

export function canGrant(store: RuntimeStore, request: FastifyRequest, botId: string, groupId: string | null) {
  const { principal } = request;
  return principal.scopes.includes("bots") && store.ownsBot(botId, principal.userId)
    && (!groupId || (principal.scopes.includes("groups") && store.groups.get(groupId)?.ownerId === principal.userId
      && store.groups.hasMember(groupId, "bot", botId)));
}

export function registerConnectionApi(app: FastifyInstance, store: RuntimeStore, connector: ConnectorGateway,
                                      stop: (runId: string, pause?: ToolPause) => void) {
  const { connections } = store;
  const devices = new Map<string, { owner: string; abort: AbortController }>();
  app.addHook("onClose", async () => {
    for (const device of devices.values()) device.abort.abort();
    devices.clear();
  });
  const remoteRevocations = new Map<string, Promise<void>>();
  const transportFor = (id: string) => connector.transportFor ? connector.transportFor(id) : connector.transport;
  const canAccess = (request: FastifyRequest) => request.principal.scopes.includes("connections");
  function owned(request: FastifyRequest, id: string) {
    const account = canAccess(request) && connections.account(id);
    return account && account.userId === request.principal.userId ? account : undefined;
  }
  app.get<{ Querystring: { fresh?: string } }>("/v1/connectors", async (request, reply) => {
    if (!canAccess(request)) return issue(reply, 403, "scope_required");
    try { return await connector.toolkits({ userId: request.principal.userId, fresh: request.query.fresh === "1" }); }
    catch (error) { return issue(reply, 502, connectorFailure(error, "connector_catalog_unavailable")); }
  });

  app.get<{ Params: { id: string } }>("/v1/connections/:id/tools", async (request, reply) => {
    const account = owned(request, request.params.id);
    if (!account || account.status !== "active") return issue(reply, 404, "connection_not_found");
    try {
      return await (connector.toolkitTools?.(account)
        ?? Object.keys(connector.policy.get(account.toolkit)?.tools ?? {}));
    } catch (error) { return issue(reply, 502, connectorFailure(error, "connector_catalog_unavailable")); }
  });

  app.get("/v1/connections", async (request, reply) => {
    if (!canAccess(request)) return issue(reply, 403, "scope_required");
    const accounts = connections.list(request.principal.userId);
    const active = accounts.filter(account => account.status === "active");
    return accounts.map(account => {
      if (account.status !== "active") return account;
      const readTools = connector.readTools?.(account.toolkit, request.principal.userId);
      return { ...account, ...(readTools?.length ? { readTools } : {}),
        ...(connector.automaticAccount?.(account.toolkit, active) === account.id ? { automaticTools: true } : {}) };
    });
  });

  app.get<{ Params: { id: string } }>("/v1/connections/link/:id", async (request, reply) => {
    if (!canAccess(request)) return issue(reply, 403, "scope_required");
    return connections.linkStatus(request.params.id, request.principal) ?? issue(reply, 404, "connection_not_found");
  });

  app.delete<{ Params: { id: string } }>("/v1/connections/link/:id", async (request, reply) => {
    if (!canAccess(request)) return issue(reply, 403, "scope_required");
    if (!connections.cancelLink(request.params.id, request.principal)) return issue(reply, 404, "connection_not_found");
    devices.get(request.params.id)?.abort.abort();
    devices.delete(request.params.id);
    return reply.code(204).send();
  });

  app.post("/v1/connections/link", async (request, reply) => {
    if (!canAccess(request)) return issue(reply, 403, "scope_required");
    const toolkit = field(request.body, "toolkit", 64);
    if (!toolkit || !/^[a-z0-9][a-z0-9_-]{0,63}$/.test(toolkit)) return issue(reply, 404, "connector_toolkit_not_found");
    const id = randomUUID();
    const state = randomBytes(32).toString("base64url");
    const callback = new URL("/v1/connections/callback", connector.publicUrl);
    if (callback.port === "0" && ["127.0.0.1", "localhost", "[::1]"].includes(callback.hostname)) {
      const address = app.server.address();
      if (address && typeof address !== "string") callback.port = String(address.port);
    }
    callback.searchParams.set("hb_state", state);
    try {
      const authConfigId = await (connector.resolveToolkitAuth?.(toolkit, request.principal.userId) ?? connector.policy.get(toolkit)?.authConfigId);
      if (!authConfigId) return issue(reply, 409, "connector_auth_config_required");
      const expiry = Date.now() + 15 * 60_000;
      if (!store.access.canUsePrincipal(request.principal, "connections")) return issue(reply, 403, "scope_revoked");
      if (toolkit === "github_native") {
        const login = connector.deviceLogin;
        const principal = request.principal;
        const owner = principal.userId;
        if (!login || login.authConfigId !== authConfigId) return issue(reply, 409, "connector_auth_config_required");
        if (devices.size >= 32 || [...devices.values()].some(d => d.owner === owner)
          || connections.list(owner).some(a => a.toolkit === toolkit && a.status === "active")) {
          return issue(reply, 409, "github_sign_in_pending");
        }
        const abort = new AbortController();
        const signal = AbortSignal.any([abort.signal, AbortSignal.timeout(expiry - Date.now())]);
        devices.set(id, { owner, abort });
        try {
          const remoteId = "local-" + id;
          let label: string | undefined;
          const loginRequest = await login.begin(owner, remoteId, signal, value => { label = value; });
          void loginRequest.result.then(sealed => {
            if (signal.aborted) return;
            const link = connections.link(state);
            if (!link || !store.access.canUsePrincipal(link, "connections") || !connections.activateLink(link, sealed, label)) {
              connections.cancelLink(id, principal);
            }
          }).catch(() => {
            if (!abort.signal.aborted) connections.cancelLink(id, principal);
          }).finally(() => devices.delete(id));
          if (!store.access.canUsePrincipal(principal, "connections") || signal.aborted) {
            abort.abort();
            return issue(reply, 403, "scope_revoked");
          }
          connections.saveLink(id, state, principal, toolkit, authConfigId, remoteId, expiry);
          return reply.header("Cache-Control", "no-store").code(201).send({
            id, url: loginRequest.url, deviceCode: loginRequest.deviceCode, expiresAt: new Date(expiry).toISOString(),
          });
        } catch {
          abort.abort();
          devices.delete(id);
          return issue(reply, 502, "github_sign_in_unavailable");
        }
      }
      if (isLocalConnectorAuth(authConfigId)) {
        const active = connections.list(request.principal.userId).find((account) => account.toolkit === toolkit && account.status === "active");
        const linked = active && connections.account(active.id);
        if (linked && linked.authConfigId !== authConfigId) return issue(reply, 409, "connector_account_unavailable");
        const remoteId = linked?.remoteId ?? (authConfigId === publicConnectorAuthConfigId ? `public-${id}` : `local-${id}`);
        connections.saveLink(id, state, request.principal, toolkit, authConfigId, remoteId, expiry);
        const pending = connections.link(state);
        const label = authConfigId === publicConnectorAuthConfigId ? "Public access" : connector.localAccountLabel?.(toolkit, request.principal.userId);
        if (!pending || !connections.activateLink(pending, undefined, label)) return issue(reply, 409, "connector_account_unavailable");
        return reply.code(201).send({ id, url: "", expiresAt: new Date(expiry).toISOString() });
      }
      const result = await transportFor(request.principal.userId).link(request.principal.userId, authConfigId, callback.href);
      const link = new URL(result.url);
      if (link.protocol !== "https:" || link.username || link.password || !result.remoteId) throw new Error("Invalid Connect Link");
      if (!store.access.canUsePrincipal(request.principal, "connections")) return issue(reply, 403, "scope_revoked");
      connections.saveLink(id, state, request.principal, toolkit, authConfigId, result.remoteId, expiry);
      const code = result.deviceCode;
      const deviceCode = typeof code === "string" && /^[A-Z0-9-]{4,24}$/i.test(code) ? code : undefined;
      return reply.header("Cache-Control", "no-store").code(201).send({ id, url: link.href, expiresAt: new Date(expiry).toISOString(), deviceCode });
    } catch (error) {
      return issue(reply, 502, connectorFailure(error, "connector_link_unavailable"));
    }
  });

  app.get<{ Querystring: { hb_state?: unknown; status?: unknown; connected_account_id?: unknown } }>(
    "/v1/connections/callback", { config: { connectorCallback: true } }, async ({ query }, reply) => {
      reply.header("Referrer-Policy", "no-referrer");
      const { hb_state: state, status, connected_account_id: remoteId } = query;
      const link = typeof state === "string" && /^[A-Za-z0-9_-]{43}$/.test(state) ? connections.link(state) : undefined;
      if (status !== "success" || !link || link.expiresAt <= Date.now() || remoteId !== link.remoteId
        || !store.access.canUsePrincipal(link, "connections") || isLocalConnectorAuth(link.authConfigId)
        || !(connector.acceptsToolkitAuth?.(link.toolkit, link.authConfigId, link.userId) ?? (connector.policy.get(link.toolkit)?.authConfigId === link.authConfigId))) {
        return issue(reply, 400, "invalid_connection_callback");
      }
      if (!link.completedAt) {
        let label: string | undefined;
        try {
          if (!await transportFor(link.userId).isActive(link, value => { label = value; })) return issue(reply, 409, "connector_account_not_active");
        } catch {
          return issue(reply, 502, "connector_account_unavailable");
        }
        if (!store.access.canUsePrincipal(link, "connections") || !connections.activateLink(link, undefined, label)) {
          return issue(reply, 409, "connector_account_unavailable");
        }
      }
      return reply.type("text/plain; charset=utf-8").send("Connection complete. You can close this tab.");
    },
  );

  app.delete<{ Params: { id: string } }>("/v1/connections/:id", async (request, reply) => {
    const account = owned(request, request.params.id);
    if (!account) return issue(reply, 404, "connection_not_found");
    if (account.status === "active") {
      for (const { runId, pause } of store.revokeConnection(account.id)) stop(runId, pause);
    }
    if (connections.remoteRevocationConfirmed(account.id)) return reply.code(204).send();
    if (isLocalConnectorAuth(account.authConfigId)) {
      connections.confirmRemoteRevocation(account.id);
      return reply.code(204).send();
    }
    let pending = remoteRevocations.get(account.id);
    if (!pending) {
      pending = Promise.resolve()
        .then(() => transportFor(account.userId).disableAccount(account.remoteId))
        .then(() => connections.confirmRemoteRevocation(account.id))
        .finally(() => remoteRevocations.delete(account.id));
      remoteRevocations.set(account.id, pending);
    }
    try {
      await pending;
      return reply.code(204).send();
    } catch {
      return issue(reply, 502, "connection_revoked_locally");
    }
  });

  app.get<{ Params: { id: string } }>("/v1/connections/:id/grants", async (request, reply) => {
    if (!owned(request, request.params.id)) return issue(reply, 404, "connection_not_found");
    return connections.grants(request.params.id).filter((grant) => canGrant(store, request, grant.botId, grant.groupId));
  });

  app.post<{ Params: { id: string } }>("/v1/connections/:id/grants", async (request, reply) => {
    const account = owned(request, request.params.id);
    if (!account || account.status !== "active") return issue(reply, 404, "connection_not_found");
    const botId = field(request.body, "botId", 64);
    const groupId = field(request.body, "groupId", 64) ?? null;
    const tool = field(request.body, "tool", 256);
    const fixed = value(request.body, "fixedArguments") ?? {};
    const readOnly = value(request.body, "readOnly");
    if ((readOnly !== undefined && typeof readOnly !== "boolean") || !botId || !tool
      || (value(request.body, "groupId") !== undefined && !groupId) || !fixedArguments(fixed)) {
      return issue(reply, 400, "invalid_connection_grant");
    }
    if (groupId && !store.features.enabled("group-chat")) return featureUnavailable(reply, "group-chat");
    if (!canGrant(store, request, botId, groupId)) return issue(reply, 404, "automation_destination_unavailable");
    let definition;
    try {
      definition = await connector.toolDefinition(account, tool, fixed);
    } catch {
      return issue(reply, 502, "connector_schema_unavailable");
    }
    if (!definition || (readOnly && definition.effect !== "read")) {
      return issue(reply, 400, "connector_tool_or_arguments_not_allowed");
    }
    if (!store.access.canUsePrincipal(request.principal, "connections") || owned(request, account.id)?.status !== "active"
      || !canGrant(store, request, botId, groupId)) return issue(reply, 409, "connection_grant_unavailable");
    const grant = connections.registerGrant(account.id, botId, groupId, definition, fixed, tool);
    return grant ? reply.code(201).send(grant) : issue(reply, 409, "connection_grant_conflict");
  });

  app.delete<{ Params: { id: string; grantId: string } }>("/v1/connections/:id/grants/:grantId", async (request, reply) => {
    const { id, grantId } = request.params;
    const grant = owned(request, id) && connections.grants(id).find((item) => item.id === grantId);
    if (!grant || !canGrant(store, request, grant.botId, grant.groupId)) return issue(reply, 404, "connection_grant_not_found");
    const runs = store.removeConnectionGrant(id, grantId);
    if (!runs) return issue(reply, 404, "connection_grant_not_found");
    for (const { runId, pause } of runs) stop(runId, pause);
    return reply.code(204).send();
  });
}

function fixedArguments(input: unknown): input is Record<string, string> {
  return isObject(input) && Object.keys(input).length <= 24 && Object.entries(input).every(([name, value]) =>
    /^[A-Za-z][A-Za-z0-9_-]{0,63}$/.test(name) && typeof value === "string" && value.length <= 500);
}
