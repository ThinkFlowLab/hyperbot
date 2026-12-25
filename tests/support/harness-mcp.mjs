import { writeFile } from "node:fs/promises";
import { join } from "node:path";

export async function installMcp(dir) {
  for (const cli of ["codex", "pi", "claude"]) {
    await writeFile(join(dir, cli), "#!" + process.execPath + "\n(" + fixture.toString() + ")()", { mode: 0o700 });
  }
}

// Exercise the actual CLI launch, MCP listener and host policy with synthetic model decisions.
async function fixture() {
  const assert = require("node:assert/strict");
  const fs = require("node:fs");
  const argv = process.argv.slice(2);
  const codex = argv[0] === "app-server", pi = argv.includes("rpc");
  const secret = process.env.HYPERBOT_MCP_TOKEN;
  const event = data => console.log(JSON.stringify(data));
  const threadId = "thread-" + process.pid;
  let url;
  if (secret) {
    assert(!argv.join(" ").includes(secret));
    if (pi) {
      const file = fs.readFileSync(argv[argv.indexOf("--extension") + 1], "utf8");
      url = file.match(/http:\/\/127\.0\.0\.1:\d+\/mcp/)[0];
      assert(!file.includes(secret));
    } else if (!codex) {
      assert(argv.includes("--strict-mcp-config") && argv.includes("mcp__hyperbot__*"));
      const config = JSON.parse(fs.readFileSync(argv[argv.indexOf("--mcp-config") + 1], "utf8"));
      url = config.mcpServers.hyperbot.url;
    }
  }
  async function rpc(method, params, headers = {}) {
    const response = await fetch(url, { method: "POST",
      headers: { authorization: "Bearer " + secret, "content-type": "application/json", ...headers },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
    return response.ok ? (await response.json()).result : response.status;
  }
  for await (const line of require("node:readline").createInterface({ input: process.stdin })) {
    const { method, params, message, id } = JSON.parse(line);
    if (method === "initialize") { event({ id, result: {} }); continue; }
    if (method === "initialized") continue;
    if (method === "thread/start" || method === "thread/resume") {
      const server = params.config.mcp_servers.hyperbot;
      if (server) {
        assert.equal(server.default_tools_approval_mode, "approve");
        assert.equal(server.bearer_token_env_var, "HYPERBOT_MCP_TOKEN");
        url = server.url;
      }
      event({ id, result: { thread: { id: params.threadId ?? threadId } } });
      continue;
    }
    const prompt = codex ? params.input.at(-1).text : pi ? message : message.content.at(-1).text;
    const { input } = JSON.parse(prompt.split("\n").at(-1));
    const turns = JSON.parse(input);
    assert(!prompt.includes("fixture-secret"));
    const value = { pid: process.pid, names: [], results: [] };
    if (url) {
      assert(!prompt.includes(secret));
      assert.equal(await rpc("tools/list", {}, { authorization: "Bearer invalid" }), 403);
      assert.equal(await rpc("tools/list", {}, { origin: "https://example.test" }), 403);
      const catalog = await rpc("tools/list");
      value.names = catalog.tools.map(t => t.name);
      value.results = await Promise.all(turns.map(([name, args = {}]) => rpc("tools/call", { name, arguments: args })));
    }
    const output = JSON.stringify(value);
    if (codex) {
      event({ id, result: { turn: { id: "turn" } } });
      event({ method: "item/completed", params: { threadId, turnId: "turn", item: { type: "agentMessage", text: output } } });
      event({ method: "turn/completed", params: { threadId, turn: { id: "turn", status: "completed" } } });
    } else if (pi) {
      event({ type: "agent_end", messages: [{ role: "assistant", content: [{ type: "text", text: output }] }] });
    } else event({ type: "result", subtype: "success", result: output });
  }
}
