import { isAbsolute } from "node:path";
import type { McpServerProfile, McpToolProfile } from "./index.js";

type Selection = {
  tools: readonly Pick<McpToolProfile, "name" | "grants">[];
  approved?: boolean;
  command?: string;
  env?: Readonly<Record<string, string>>;
  authorization?: string;
};

function invalid(): never { throw new Error("Unsupported MCP configuration"); }
function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) invalid();
  return value as Record<string, unknown>;
}

/** Preview untrusted JSON without resolving secrets or running commands. */
export function importMcpJson(text: string) {
  if (typeof text !== "string" || text.length > 1_048_576) invalid();
  let parsed: unknown;
  try { parsed = JSON.parse(text); } catch { invalid(); }
  const root = object(parsed);
  const items = Object.entries(object(root.mcpServers ?? root.servers));
  if (!items.length || items.length > 8) invalid();
  const names = new Set<string>();
  const entries = items.map(([id, value]) => {
    const name = id.toLowerCase().replace(/[_. ]/g, "-");
    if (!/^[a-z][a-z0-9-]{0,39}$/.test(name) || names.has(name)) invalid();
    names.add(name);
    const item = object(value);
    const { command, cwd, args, type, url } = item;
    const stdio = typeof command === "string" && !!command;
    const transport = stdio ? "stdio" : type === "sse" ? "sse" : "streamable-http";
    if (stdio ? url !== undefined || (type !== undefined && type !== "stdio")
      : command !== undefined || typeof url !== "string" || (type !== undefined && !["http", "sse", "streamable-http"].some(value => type === value))) invalid();
    if (args !== undefined && (!Array.isArray(args) || args.some(arg => typeof arg !== "string"))) invalid();
    if (cwd !== undefined && typeof cwd !== "string") invalid();
    const envKeys = Object.keys(object(item.env ?? {}));
    if (envKeys.some(key => !/^[a-zA-Z_][a-zA-Z0-9_]{0,63}$/.test(key))) invalid();
    const headers = Object.keys(object(item.headers ?? {}));
    if (headers.some(key => key.toLowerCase() !== "authorization") || (stdio ? headers.length : envKeys.length)) invalid();
    const enable = (selection: Selection): McpServerProfile => {
      const tools = selection.tools.map(({ name, grants }) => ({ name, effect: "write" as const, grants }));
      if (!tools.length || tools.some(tool => !tool.grants.length)) throw new Error("Explicit grants required");
      if (stdio) {
        const path = selection.command ?? command;
        if (selection.approved !== true || !isAbsolute(path)) throw new Error("Approve an absolute executable first");
        const env = Object.fromEntries(envKeys.map(key => {
          if (!selection.env || !Object.hasOwn(selection.env, key) || typeof selection.env[key] !== "string") invalid();
          return [key, selection.env[key]];
        }));
        return { name, transport: "stdio", command: path, args, cwd, env, tools };
      }
      if (headers.length && !selection.authorization) invalid();
      const endpoint = URL.parse(String(url));
      if (!endpoint || endpoint.username || endpoint.password || endpoint.search || endpoint.hash) invalid();
      return { name, transport: type === "sse" ? "sse" : "streamable-http", url: endpoint.href,
        authorization: selection.authorization, tools };
    };
    return { name, transport, envKeys: [...envKeys], needsAuthorization: !!headers.length, approved: false, enable };
  });
  return { entries, servers: [] as McpServerProfile[] };
}
