import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import test from "node:test";
import { mcpPlugin } from "../packages/mcp/dist/index.js";
import { activatePlugins } from "../packages/runtime/dist/index.js";
import { agentServices, toolServices, KeywordMemories, RecentTurns } from "../packages/core/dist/index.js";
import { HyperbotClient } from "../packages/sdk/dist/index.js";
import { createApi } from "../packages/http/dist/api.js";
import { ComposioProvider } from "../packages/composio/dist/gateway.js";
import { githubAccounts } from "../packages/composio/dist/native-github.js";
import { Store } from "../packages/persistence/dist/store.js";
import { publicConnectorAuthConfigId } from "../packages/persistence/dist/connector-gateway.js";
import { localHarnessPlugin } from "../packages/execution/dist/local-harness.js";
import { testDirectory } from "./support/process.mjs";
import { installMcp } from "./support/harness-mcp.mjs";

async function setup(t, configure = async () => []) {
  const dir = await testDirectory(t, "harness-apps-");
  await installMcp(dir);
  const old = process.env.PATH;
  process.env.PATH = dir;
  t.after(() => { process.env.PATH = old; });
  const store = new Store(":memory:");
  const token = randomUUID();
  const file = join(dir, "accounts.json"), tokenFile = join(dir, "pat");
  await writeFile(tokenFile, "fixture-secret");
  await writeFile(file, JSON.stringify({ work: { userId: "local-owner", repositories: ["acme/private"], login: "octo", tokenFile } }));
  const writes = [];
  const transport = {
    async listToolkits() { return [{ slug: "public", name: "Public", noAuth: true }]; },
    async resolveToolkitAuth() { return publicConnectorAuthConfigId; },
    async listToolkitTools() { return ["PUBLIC_POST"]; },
    async loadTool() { return { toolkit: "public", description: "Post", parameters: { type: "object", properties: {} } }; },
    async execute(_, name) { writes.push(name); return "posted"; },
  };
  const connector = new ComposioProvider(store, transport, new Map(), new URL("https://example.test"),
    undefined, undefined, true, githubAccounts(file));
  let localHarnesses;
  await localHarnessPlugin("codex,claude,pi").activate({
    require: () => store, provide: (_, value) => { localHarnesses = value; }, onDispose: fn => t.after(fn),
  });
  const app = createApi({ store, token, connector, localHarnesses, scopedToolProviders: await configure(store), maxActiveRuns: 1, memories: store, retriever: new KeywordMemories(),
    compressor: new RecentTurns(), runtime: { execute() { throw new Error("Unexpected Worker"); } } });
  t.after(() => app.close());
  const base = await app.listen({ port: 0, host: "127.0.0.1" });
  const c = new HyperbotClient(base, token);
  const real = globalThis.fetch, requests = [];
  t.mock.method(globalThis, "fetch", async (url, options) => {
    if (String(url).startsWith(base)) return real(url, options);
    assert.equal(options.headers.authorization, "Bearer fixture-secret");
    if (String(url) === "https://api.github.com/user") return Response.json({ login: "octo" });
    requests.push(String(url));
    return Response.json({ path: "doc", encoding: "base64", content: Buffer.from("sample fixture-secret").toString("base64") });
  });
  const link = async name => (await c.connectionLinkStatus((await c.connectToolkit(name)).id)).connectionId;
  return { c, requests, writes, link };
}
const wait = (c, run) => c.waitForRun(run.id, undefined, AbortSignal.timeout(10000));

test("native GitHub credentials stay on the host and grants cannot cross Bots, groups or revoked sessions", async t => {
  const { c, requests, link } = await setup(t);
  const id = await link("github_native_work");
  const tool = "GITHUB_NATIVE_WORK_READ";
  const repository = "acme/private";
  const input = JSON.stringify([[tool, { repository, operation: "contents", path: "doc" }]]);
  for (const harnessId of ["codex", "claude", "pi"]) {
    const bot = await c.createBot("Tools", "", { harnessId });
    const conversation = await c.createConversation(bot.id);
    const group = await c.createGroup("A"), other = await c.createGroup("B");
    for (const g of [group, other]) await c.addGroupMember(g.id, "bot", bot.id);
    const ask = async room => {
      const run = room ? (await c.postGroupMessage(room.id, { input, mentionedBotIds: [bot.id] }, randomUUID())).runs[0]
        : await c.sendMessage(conversation.id, input, randomUUID());
      const done = await wait(c, run);
      assert.equal(done.state, "succeeded", done.error);
      assert.doesNotMatch(done.output, /fixture-secret/);
      return JSON.parse(done.output);
    };
    assert.deepEqual((await ask()).names, []);
    await c.setBotTool(bot.id, "harness_connectors", true);
    assert.match((await ask()).results[0].content[0].text, /sample \[redacted\]/);
    assert.ok(!(await ask(group)).names.includes(tool));
    const grant = await c.grantConnection(id, { botId: bot.id, groupId: group.id, tool, fixedArguments: { repository }, readOnly: true });
    const scoped = await ask(group);
    assert.match(scoped.results[0].content[0].text, /sample \[redacted\]/);
    assert.ok(!(await ask(other)).names.includes(tool));
    await c.removeConnectionGrant(id, grant.id);
    const revoked = await ask(group);
    assert.ok(!revoked.names.includes(tool));
    assert.notEqual(revoked.pid, scoped.pid);
  }
  assert.equal(requests.length, 6);
});

test("connector writes require the exact private approval, with no side effects on denial or revocation", async t => {
  const { c, writes, link } = await setup(t);
  const id = await link("public");
  const bot = await c.createBot("Tools", "", { harnessId: "claude", enabledTools: ["harness_connectors"] });
  const grant = await c.grantConnection(id, { botId: bot.id, tool: "PUBLIC_POST" });
  const unrelated = await c.createBot("Other", "", { harnessId: "pi", enabledTools: ["ask_user"] });
  const other = await c.createConversation(unrelated.id);
  const conversation = await c.createConversation(bot.id);
  for (const decision of ["deny", "approve", "disable", "revoke"]) {
    const run = await c.sendMessage(conversation.id, JSON.stringify([["PUBLIC_POST"]]), randomUUID());
    let action;
    for (let i = 0; i < 80 && !action; i++) {
      [action] = await c.listActions(run.id);
      if (!action) await sleep(40);
    }
    assert.equal(action?.kind, "approval", JSON.stringify(await c.getRun(run.id)));
    // A parked write must not monopolize the only execution slot.
    if (decision === "deny") {
      const probe = await c.sendMessage(other.id, '[]', randomUUID());
      assert.equal((await wait(c, probe)).state, "succeeded");
    }
    assert.equal(writes.length, ["disable", "revoke"].includes(decision) ? 1 : 0);
    if (decision === "revoke" || decision === "disable") {
      if (decision === "disable") await c.setBotTool(bot.id, "harness_connectors", false);
      else await c.removeConnectionGrant(id, grant.id);
      await assert.rejects(c.resolveAction(action.id, { decision: "approve" }));
      assert.notEqual((await wait(c, run)).state, "succeeded");
      if (decision === "disable") await c.setBotTool(bot.id, "harness_connectors", true);
    } else {
      await c.resolveAction(action.id, { decision });
      assert.equal((await wait(c, run)).state, "succeeded");
    }
  }
  assert.deepEqual(writes, ["PUBLIC_POST"]);
});

test("the mounted MCP provider retains its per-Bot private grant when used from Pi", async t => {
  let allowed, calls = 0;
  const { c } = await setup(t, async store => {
    allowed = store.createBot("Granted", "", "local-owner", null, ["harness_connectors"], false, "pi");
    const plugins = await activatePlugins([{ id: "fixture", version: "1", provides: [agentServices.runtime],
      activate: host => host.provide(agentServices.runtime, {
        async discoverMcp() { return [{ name: "lookup", description: "Read", parameters: { type: "object" }, revision: "v1", readOnlyHint: true }]; },
        async invokeMcp() { calls++; return { status: "completed", content: "authorized" }; },
      }) },
      mcpPlugin([{ name: "docs", url: "https://example.test/mcp", readOnly: true,
        tools: [{ name: "lookup", effect: "read", grants: [{ userId: "local-owner", botId: allowed.id }] }] }])]);
    t.after(() => plugins.close());
    return plugins.collect(toolServices.scoped).map(item => item.value);
  });
  const other = await c.createBot("Other", "", { harnessId: "pi", enabledTools: ["harness_connectors"] });
  for (const bot of [allowed, other]) {
    const conversation = await c.createConversation(bot.id);
    const run = await c.sendMessage(conversation.id, '[["mcp_docs_lookup"]]', randomUUID());
    const reply = await wait(c, run);
    assert.equal(reply.state, "succeeded", reply.error);
    assert.equal(reply.output.includes("authorized"), bot === allowed);
  }
  assert.equal(calls, 1);
});
