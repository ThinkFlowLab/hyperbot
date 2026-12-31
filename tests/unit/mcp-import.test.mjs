import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { activatePlugins } from "../../packages/runtime/dist/index.js";
import { agentServices, toolServices } from "../../packages/core/dist/index.js";
import { importMcpJson, mcpPlugin } from "../../packages/mcp/dist/index.js";

const grant = { userId: "owner", botId: "bot" };
const tools = [{ name: "check", grants: [grant], effect: "read" }];

test("desktop and editor imports are inert, secret-free previews until granted and approved", async t => {
  const dir = await mkdtemp(join(tmpdir(), "mcp-import-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, "mcp.json");
  const source = JSON.stringify({ mcpServers: { My_App: { command: "node", args: ["check.js"],
    env: { KEY: "sensitive" }, tools, approved: true } } });
  await writeFile(file, source);
  const preview = importMcpJson(await readFile(file, "utf8"));
  assert.equal(await readFile(file, "utf8"), source);
  assert.doesNotMatch(JSON.stringify(preview), /sensitive|node|check.js/);
  const [entry] = preview.entries;
  assert.deepEqual(entry.envKeys, ["KEY"]);
  assert.equal(entry.approved, false);
  assert.throws(() => entry.enable({ tools, command: process.execPath }), /Approve/);
  assert.throws(() => entry.enable({ tools, approved: true }), /absolute/);
  const approved = { command: process.execPath, approved: true, env: { KEY: "replacement", OTHER: "unrelated" } };
  assert.throws(() => entry.enable({ ...approved, tools: [{ name: "check", grants: [] }] }), /grants/);
  let calls = 0;
  async function mount(servers) {
    const plugins = await activatePlugins([{ id: "fixture", version: "1", provides: [agentServices.runtime],
      activate: host => host.provide(agentServices.runtime, {
        async discoverMcp() {
          calls++;
          return [{ name: "check", revision: "v1", parameters: { type: "object" }, description: "fixture" }];
        }, async invokeMcp() { throw new Error("not expected"); },
      }) }, mcpPlugin(servers)]);
    t.after(() => plugins.close());
    return plugins.collect(toolServices.scoped)[0].value;
  }
  const scope = { ...grant, appId: null, groupId: null };
  assert.deepEqual((await mount(preview.servers)).definitions(scope), []);
  assert.equal(calls, 0);
  const server = entry.enable({ ...approved, tools });
  assert.deepEqual(server.env, { KEY: "replacement" });
  const provider = await mount([server]);
  assert.equal(calls, 1);
  assert.equal(provider.definitions(scope)[0].definition.effect, "write");
  assert.deepEqual(provider.definitions({ ...scope, groupId: "other" }), []);
});

test("remote imports require replacement credentials and never repeat parse errors or header values", () => {
  for (const [field, type] of [["mcpServers", "sse"], ["servers", "http"]]) {
    const preview = importMcpJson(JSON.stringify({ [field]: { api: { type, url: "https://example.test/mcp",
      headers: { Authorization: "sensitive" } } } }));
    assert.doesNotMatch(JSON.stringify(preview), /sensitive/);
    const [remote] = preview.entries;
    assert.throws(() => remote.enable({ tools }), /Unsupported/);
    assert.equal(remote.enable({ tools, authorization: "replacement" }).authorization, "replacement");
  }
  assert.throws(() => importMcpJson("sensitive"), { message: "Unsupported MCP configuration" });
  assert.throws(() => importMcpJson('{"servers":{"a":{"url":"x"},"A":{"url":"y"}}}'), /Unsupported/);
});
