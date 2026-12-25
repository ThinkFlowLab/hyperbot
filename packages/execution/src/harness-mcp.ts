import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { HarnessTools } from "./harness-tools.js";

const object = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && !!value && !Array.isArray(value);

// Each warm CLI has a private authenticated MCP endpoint. Attach the current
// run only while dispatching. In particular, never retain a previous run's
// callbacks or accept calls from an idle process.
export async function harnessMcp(id: string, cwd: string, args: string[], env: NodeJS.ProcessEnv) {
  const token = randomUUID();
  let active: { tools: HarnessTools; control: AbortController; pending: number; fail: (e: unknown) => void } | undefined;
  let host: string;
  async function handle(req: IncomingMessage, res: ServerResponse) {
    const turn = active;
    if (!turn || req.headers.host !== host || req.headers.origin !== undefined || req.url !== "/mcp"
        || req.headers.authorization !== "Bearer " + token) return res.writeHead(403).end();
    if (req.method !== "POST") return res.writeHead(405, { Allow: "POST" }).end();
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of req) {
      if ((size += chunk.length) > 256 * 1024) return res.writeHead(413).end();
      chunks.push(chunk);
    }
    const message = JSON.parse(Buffer.concat(chunks).toString());
    if (turn !== active || turn.control.signal.aborted) return res.writeHead(403).end();
    if (message.jsonrpc !== "2.0") return res.writeHead(400).end();
    const { method, params } = message;
    if (message.id == null) return res.writeHead(202).end();
    const response = (data: object) => res.writeHead(200, { "Content-Type": "application/json" })
      .end(JSON.stringify({ jsonrpc: "2.0", id: message.id, ...data }));
    if (method === "initialize") return response({ result: {
      protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "hyperbot", version: "1" },
    } });
    if (method === "ping") return response({ result: {} });
    if (method === "tools/list") return response({ result: {
      tools: turn.tools.definitions.map(({ name, description, parameters }) => ({ name, description, inputSchema: parameters })),
    } });
    if (method !== "tools/call") return response({ error: { code: -32601, message: "Unsupported method" } });
    if (!object(params) || typeof params.name !== "string" || params.arguments !== undefined && !object(params.arguments))
      return response({ error: { code: -32602, message: "Invalid tool call" } });
    turn.pending++;
    res.once("close", () => {
      if (!res.writableFinished && active === turn) {
        turn.control.abort();
        turn.fail(new Error("MCP client disconnected"));
      }
    });
    try {
      const result = await turn.tools.call(params.name, params.arguments ?? {}, turn.control.signal);
      if (turn !== active || turn.control.signal.aborted) return res.writeHead(403).end();
      return response({ result: { isError: !result.ok, content: [{ type: "text", text: result.content }] } });
    } catch (error) {
      turn.control.abort();
      turn.fail(error);
      return res.writeHead(403).end();
    } finally { turn.pending--; }
  }
  const server = createServer({ requestTimeout: 10_000, headersTimeout: 5_000 }, (req, res) => {
    void handle(req, res).catch(() => res.writeHead(400).end());
  });
  const close = () => { server.close(); server.closeAllConnections(); };
  try {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Cannot bind local MCP endpoint");
    host = "127.0.0.1:" + address.port;
    const url = "http://" + host + "/mcp";
    env.HYPERBOT_MCP_TOKEN = token;
    if (id === "claude") {
      const config = join(cwd, ".hyperbot-mcp.json");
      await writeFile(config, JSON.stringify({ mcpServers: { hyperbot: { type: "http", url,
        headers: { Authorization: "Bearer ${HYPERBOT_MCP_TOKEN}" } } } }), { mode: 0o600, flag: "wx" });
      args.push("--mcp-config", config, "--allowedTools", "mcp__hyperbot__*");
    } else if (id === "pi") {
      const extension = join(cwd, "hyperbot.mjs");
      // Loading Pi's builtin MCP extension also starts global mcp.json
      // servers, which can shadow this server. Load only our own client.
      await writeFile(extension, `export default async function(pi) {
        const authorization = "Bearer " + process.env.HYPERBOT_MCP_TOKEN;
        delete process.env.HYPERBOT_MCP_TOKEN;
        let id = 0;
        async function rpc(method, params, signal) {
          const res = await fetch(${JSON.stringify(url)}, {
            method: "POST", headers: { authorization, "content-type": "application/json" },
            body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }), signal
          });
          if (!res.ok) throw new Error("Hyperbot tool unavailable");
          return (await res.json()).result;
        }
        const { tools } = await rpc("tools/list", {});
        for (const { name, description, inputSchema } of tools) pi.registerTool({
          name: "hyperbot_" + name, label: name, description, parameters: inputSchema,
          async execute(_id, args, signal) {
            const result = await rpc("tools/call", { name, arguments: args }, signal);
            if (result.isError) throw new Error(result.content[0].text);
            return { content: result.content, details: {} };
          }
        });
      }`, { mode: 0o600, flag: "wx" });
      args.splice(args.indexOf("--no-tools"), 1, "--no-builtin-tools", "--tools", "hyperbot_*");
      args.push("--extension", extension);
    }
    return {
      // Codex may auto-dispatch to this private endpoint only. Hyperbot
      // validates the exact call and holds writes for its own approval.
      config: { hyperbot: { url, bearer_token_env_var: "HYPERBOT_MCP_TOKEN", required: true, default_tools_approval_mode: "approve", tool_timeout_sec: 120 } },
      enter(tools: HarnessTools, fail: (error: unknown) => void) {
        active = { tools, fail, pending: 0, control: new AbortController() };
      },
      busy: () => !!active?.pending,
      leave() { active?.control.abort(); active = undefined; },
      close,
    };
  } catch (error) { close(); throw error; }
}
