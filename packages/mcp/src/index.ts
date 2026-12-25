export { importMcpJson } from "./import.js";
import { createHash } from "node:crypto";
import { isAbsolute } from "node:path";
import type { AutomationSource } from "@hyperbot/contracts";
import { loopback, type AuthorizationSource } from "./proxy.js";
import { McpLog } from "./log.js";
import { resolveCredential, vaultServices, permissionSources, matchesPermission, secretRedactor, mcpDiagnostics, agentServices, toolServices, ToolNotDispatched, ToolReadFailed, type BoundTool, type McpCallReply, type McpConnection,
  type ScopedToolProvider, type ToolScope } from "@hyperbot/core";
import { pluginService, type HyperbotPlugin } from "@hyperbot/runtime";

export interface McpToolGrant {
  botId: string;
  userId: string;
  applicationId?: string;
  groupId?: string;
  automationSource?: AutomationSource;
}

export interface McpToolProfile {
  name: string;
  exposedName?: string;
  effect?: "read" | "write";
  grants: readonly McpToolGrant[];
}

export interface McpResourceProfile {
  name: string;
  uri: string;
  exposedName?: string;
  grants: readonly McpToolGrant[];
}

export type McpServerProfile = McpConnection & {
  readOnly?: boolean;
  /** A non-secret account/revision identifier and a host-only resolver. */
  credential?: { id: string } & ({ resolve: AuthorizationSource; secretRef?: never } | { secretRef: string; resolve?: never });
  tools?: readonly McpToolProfile[];
  resources?: readonly McpResourceProfile[];
};

const serverName = /^[a-z][a-z0-9-]{0,39}$/;
const remoteName = /^[A-Za-z0-9_.-]{1,128}$/;
const localName = /^mcp_[A-Za-z0-9_-]{1,60}$/;
const authorizationValue = /^[ -~]{1,4096}$/;
const resourceUri = /^[A-Za-z][A-Za-z0-9+.-]*:[^\x00-\x20\x7f]+$/;
const envKey = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;

function endpoint(profile: McpServerProfile): McpConnection {
  const { name, transport } = profile;
  if (transport === "stdio") {
    const { command, args, cwd, env } = profile;
    const absolute = (path: string) => typeof path === "string" && path.length <= 2048 && !path.includes("\0") && isAbsolute(path);
    const argument = (value: string) => typeof value === "string" && value.length <= 4096 && !value.includes("\0");
    if (!absolute(command) || (cwd !== undefined && !absolute(cwd))
      || (args !== undefined && (!Array.isArray(args) || args.length > 32 || !args.every(argument)))
      || (env !== undefined && (!env || typeof env !== "object" || Array.isArray(env) || Object.keys(env).length > 24
        || Object.entries(env).some(([key, value]) => !envKey.test(key) || !argument(value))))) {
      throw new Error("MCP stdio requires an absolute command path and bounded process arguments");
    }
    return { name, transport, command, args: args && [...args], cwd, env: env && { ...env } };
  }
  const url = new URL(profile.url);
  const localHttp = url.protocol === "http:" && ["127.0.0.1", "[::1]"].includes(url.hostname);
  if ((transport !== undefined && transport !== "streamable-http" && transport !== "sse")
    || (url.protocol !== "https:" && !localHttp) || url.username || url.password || url.hash
    || (profile.authorization !== undefined && !authorizationValue.test(profile.authorization))) throw new Error("Invalid MCP HTTP endpoint");
  return { name, url: url.href, authorization: profile.authorization, ...(transport && { transport }) };
}

function allows(grant: McpToolGrant, scope: ToolScope): boolean {
  return grant.botId === scope.botId && grant.userId === scope.userId
    && (grant.applicationId ?? null) === scope.appId && (grant.groupId ?? null) === scope.groupId
    && (grant.automationSource ?? null) === (scope.triggerSource ?? null);
}

function configuredServers(servers: readonly McpServerProfile[]) {
  if (servers.length > 8) throw new Error("Configure at most eight MCP servers");
  const endpointNames = new Set<string>();
  const toolNames = new Set<string>();
  return servers.map((profile) => {
    const { name, tools = [], resources = [] } = profile;
    if (!serverName.test(name) || endpointNames.has(name) || (!tools.length && !resources.length) || tools.length > 32 || resources.length > 32) {
      throw new Error("Invalid MCP server profile");
    }
    if (profile.readOnly !== undefined && typeof profile.readOnly !== "boolean") throw new Error("Invalid MCP read-only option");
    endpointNames.add(name);
    const label = name.replaceAll("-", "_");
    function register(exposed: string, grants: readonly McpToolGrant[]) {
      if (!localName.test(exposed) || toolNames.has(exposed) || !grants.length || grants.some((grant) => !grant.botId || !grant.userId)) {
        throw new Error("MCP capabilities require unique names and explicit Bot and user grants");
      }
      toolNames.add(exposed);
      return grants.map((grant) => ({ ...grant }));
    }
    const listed = new Set<string>();
    const entries = tools.map(({ name: remote, exposedName, effect = "write", grants }) => {
      const exposed = exposedName ?? `mcp_${label}_${remote.replace(/[^A-Za-z0-9_-]/g, "_")}`;
      if (!remoteName.test(remote) || listed.has(remote) || (effect !== "read" && effect !== "write")) throw new Error("Invalid MCP tool profile");
      listed.add(remote);
      return { remote, exposed, readOnly: profile.readOnly === true, grants: register(exposed, grants), effect };
    });
    const uris = new Set<string>();
    const resourceEntries = resources.map(({ name: alias, uri, exposedName, grants }) => {
      const exposed = exposedName ?? `mcp_${label}_resource_${alias.replace(/[^A-Za-z0-9_-]/g, "_")}`;
      if (!remoteName.test(alias) || typeof uri !== "string" || uri.length > 2048 || !resourceUri.test(uri) || uris.has(uri)) {
        throw new Error("Invalid MCP resource profile");
      }
      uris.add(uri);
      return { uri, exposed, grants: register(exposed, grants) };
    });
    const credential = profile.credential;
    if (credential !== undefined && (!credential || profile.transport === "stdio" || profile.authorization !== undefined
      || !remoteName.test(credential.id) || (credential.secretRef === undefined
        ? typeof credential.resolve !== "function"
        : credential.resolve !== undefined || typeof credential.secretRef !== "string"
          || !remoteName.test(credential.secretRef) || new URL(profile.url).protocol !== "https:"))) {
      throw new Error("Invalid MCP credential source");
    }
    return { server: endpoint(profile), entries, resourceEntries,
      credential: credential && { id: credential.id, secretRef: credential.secretRef, resolve: credential.resolve } };
  });
}

type ActiveTool = {
  resource?: boolean;
  readOnlyHint?: boolean;
  server: string;
  grants: readonly McpToolGrant[];
  offer: BoundTool;
  invoke(parameters: Record<string, unknown>, signal: AbortSignal): Promise<McpCallReply>;
};

type Server = ReturnType<typeof configuredServers>[number];
type State = "connecting" | "ready" | "error" | "needs-approval";
type Mount = {
  key: string; processKey?: string; state: State; tools: ActiveTool[];
  secretRef?: string; resolver?: AuthorizationSource; controller: AbortController; loading?: Promise<void>;
};
type Update = { refresh?: readonly string[]; approveStdio?: readonly string[] };
export const mcpLifecycle = pluginService<{
  status(name: string): State | "off";
  reconcile(next: readonly McpServerProfile[], options?: Update): Promise<void>;
}>("mcp-lifecycle");

function digest(value: unknown) {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

export function mcpPlugin(servers: readonly McpServerProfile[], waitMs = 1500, vaultOwnerId?: string): HyperbotPlugin {
  if (!Number.isInteger(waitMs) || waitMs < 0 || waitMs > 15_000) throw new Error("Invalid MCP wait deadline");
  return {
    id: "agent-core-mcp",
    version: "1",
    requires: [agentServices.runtime], optional: [vaultServices.secrets],
    contributes: [toolServices.scoped, permissionSources],
    provides: [mcpDiagnostics, mcpLifecycle],
    async activate(host) {
      const log = new McpLog();
      host.provide(mcpDiagnostics, log);
      const vault = host.get(vaultServices.secrets);
      const runtime = host.require(agentServices.runtime);
      const discover = runtime.discoverMcp?.bind(runtime);
      const invoke = runtime.invokeMcp?.bind(runtime);
      const discoverResources = runtime.discoverMcpResources?.bind(runtime);
      const readResource = runtime.readMcpResource?.bind(runtime);

      async function load({ server, entries, resourceEntries, credential }: Server, signal: AbortSignal, lifetime: AbortSignal): Promise<ActiveTool[]> {
        if (entries.length && (!discover || !invoke)) throw new Error("The selected Agent Core runtime does not support MCP tools");
        if (resourceEntries.length && (!discoverResources || !readResource)) throw new Error("The selected Agent Core runtime does not support MCP resources");
        let source: Parameters<typeof loopback>[2] = credential?.resolve;
        const ref = credential?.secretRef;
        if (ref) {
          if (!vault || !vaultOwnerId || server.transport === "stdio") throw new Error("Vault mount unavailable");
          const origin = new URL(server.url).origin;
          source = async (_, signal) => {
            const credential = await resolveCredential(vault, ref, { principal: { userId: vaultOwnerId, appId: null },
              botId: null, capability: "mcp." + server.name, origin, signal });
            return { authorization: credential.read(), redact: credential.redact };
          };
        }
        const client = server.transport === "stdio" ? server : await loopback(server, lifetime, source);
        const identity = ref ? [server, credential!.id, ref, vaultOwnerId] : credential ? [server, credential.id] : server;
        const [tools, resources] = await Promise.all([
          entries.length ? discover!(client, entries.map(({ remote }) => remote), signal) : [],
          resourceEntries.length ? discoverResources!(client, resourceEntries.map(({ uri }) => uri), signal) : [],
        ]).catch((cause: unknown) => { throw new Error(`Could not load MCP catalog for ${server.name}`, { cause }); });
        const auth = server.transport === "stdio" ? "" : server.authorization ?? "";
        const redact = secretRedactor(server.transport === "stdio" ? Object.values(server.env ?? {}) :
          [auth, auth.replace(/^\S+\s+/, ""), ...new URL(server.url).searchParams.values()]);
        async function protect(call: () => Promise<McpCallReply>): Promise<McpCallReply> {
          try {
            const result = await call();
            return { ...result, content: redact(result.content), errorCode: result.errorCode && redact(result.errorCode) };
          } catch {
            throw new Error("MCP request failed");
          }
        }
        const toolCatalog = new Map(tools.map((tool) => [tool.name, tool]));
        const resourceCatalog = new Map(resources.map((resource) => [resource.uri, resource]));
        return [
          ...entries.filter(({ readOnly, effect, remote }) => !readOnly ||
            (effect === "read" && toolCatalog.get(remote)?.readOnlyHint === true)
          ).map(({ remote, exposed, grants, effect }): ActiveTool => {
            const tool = toolCatalog.get(remote);
            if (!tool || tool.parameters.type !== "object") throw new Error(`MCP catalog is missing a valid tool named ${remote}`);
            const binding = createHash("sha256").update(JSON.stringify([identity, exposed, remote, effect, tool.revision])).digest("hex");
            return { server: server.name, readOnlyHint: tool.readOnlyHint, grants, invoke: (parameters, signal) => protect(() => invoke!(client, tool, parameters, signal)), offer: {
              binding,
              definition: { name: exposed, version: binding.slice(0, 40), description: redact(tool.description), parameters: tool.parameters, effect },
            } };
          }),
          ...resourceEntries.map(({ uri, exposed, grants }): ActiveTool => {
            const resource = resourceCatalog.get(uri);
            if (!resource) throw new Error(`MCP catalog is missing the configured resource for ${exposed}`);
            const binding = createHash("sha256").update(JSON.stringify([identity, exposed, "resource", uri, resource.revision])).digest("hex");
            return { server: server.name, resource: true, grants, invoke: (_parameters, signal) => protect(() => readResource!(client, resource, signal)), offer: {
              binding, definition: { name: exposed, version: binding.slice(0, 40), description: redact(resource.description), effect: "read",
                parameters: { type: "object", properties: {}, additionalProperties: false } },
            } };
          }),
        ];
      }

      const mounts = new Map<string, Mount>();
      let closed = false;
      function remove(name: string) {
        const previous = mounts.get(name);
        mounts.delete(name);
        previous?.controller.abort();
      }
      async function reconcile(next: readonly McpServerProfile[], options: Update = {}, initial = false) {
        if (closed) throw new Error("MCP is closed");
        const configs = next.length || initial ? configuredServers(next) : [];
        for (const name of mounts.keys()) if (!configs.some(c => c.server.name === name)) remove(name);
        // Replace synchronously before awaiting I/O. A late catalog can only update its own mount.
        for (const config of configs) {
          const { server } = config;
          const name = server.name;
          const key = digest(config);
          const old = mounts.get(name);
          const processKey = server.transport === "stdio" ? digest(server) : undefined;
          const approved = initial || options.approveStdio?.includes(name) ||
            (old?.processKey === processKey && old?.state !== "needs-approval");
          if (old?.key === key && old.resolver === config.credential?.resolve && !options.refresh?.includes(name)
              && !(old.state === "needs-approval" && approved)) continue;
          remove(name);
          const mount: Mount = { key, processKey, secretRef: config.credential?.secretRef, resolver: config.credential?.resolve, state: "connecting", tools: [], controller: new AbortController() };
          mounts.set(name, mount);
          if (processKey && !approved) {
            mount.state = "needs-approval";
            continue;
          }
          const signal = AbortSignal.any([mount.controller.signal, AbortSignal.timeout(14_000)]);
          signal.addEventListener("abort", () => { if (mount.state === "connecting") { mount.state = "error"; mount.controller.abort(); } }, { once: true });
          mount.loading = load(config, signal, mount.controller.signal).then(tools => {
            if (mounts.get(name) !== mount) return;
            if (signal.aborted) { mount.state = "error"; return; }
            mount.tools = tools;
            mount.state = "ready";
          }, () => { mount.state = "error"; mount.controller.abort(); });
        }
        let timer: ReturnType<typeof setTimeout> | undefined;
        const deadline = new Promise<void>(resolve => { timer = setTimeout(resolve, waitMs); });
        try { await Promise.race([Promise.all([...mounts.values()].map(item => item.loading)), deadline]); }
        finally { clearTimeout(timer); }
      }
      const unsubscribe = vault?.onRevoke?.(ref => {
        for (const [name, mount] of mounts) if (mount.secretRef === ref) remove(name);
      });
      if (unsubscribe) host.onDispose(unsubscribe);
      host.onDispose(() => { closed = true; for (const name of mounts.keys()) remove(name); });
      host.provide(mcpLifecycle, {
        status: name => mounts.get(name)?.state ?? "off",
        reconcile: (next, options) => reconcile(next, options),
      });
      await reconcile(servers, {}, true);
      const active = () => [...mounts.values()].flatMap(mount => mount.tools);
      const provider: ScopedToolProvider = {
        harnessMcp: true,
        definitions(scope) {
          return active().filter((tool) => tool.grants.some((grant) => allows(grant, scope))).map(({ offer }) => offer);
        },
        async execute(tool, parameters, context) {
          const selected = active().find(item => item.offer.definition.name === tool.definition.name);
          if (!selected || tool.binding !== selected.offer.binding || !selected.grants.some((grant) => allows(grant, context))) {
            throw new ToolNotDispatched("The MCP tool is no longer authorized.");
          }
          context.signal.throwIfAborted();
          const result = await log.measure(context, selected.server, tool.definition.name, parameters,
            () => selected.invoke(parameters, context.signal));
          if (result.status === "changed") throw new ToolNotDispatched("The MCP tool definition changed. Refresh the catalog before trying again.");
          if (result.status === "unavailable") throw new ToolNotDispatched("The MCP server could not complete this request.");
          if (result.status === "failed") {
            if (tool.definition.effect === "read") throw new ToolReadFailed(result.content, result.errorCode ?? undefined);
            throw new Error("The MCP tool returned an error.");
          }
          return { content: result.content };
        },
      };
      host.contribute(toolServices.scoped, provider);
      host.contribute(permissionSources, subject => active().flatMap(({ server, grants, offer, resource, readOnlyHint }) =>
        grants.filter(grant => matchesPermission(subject, grant)).map(({ groupId, automationSource }) => ({
          provider: "mcp" as const, server, tool: offer.definition.name, groupId, automationSource,
          effect: offer.definition.effect === "read" ? "read" as const : "write" as const,
          resource: !!resource, readOnlyHint: !!readOnlyHint,
        }))));
    },
  };
}
