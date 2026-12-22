import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { KeywordMemories, RecentTurns } from "../packages/core/dist/index.js";
import { HyperbotClient } from "../packages/sdk/dist/index.js";
import { createApi } from "../packages/http/dist/api.js";
import { ComposioProvider } from "../packages/composio/dist/gateway.js";
import { Store } from "../packages/persistence/dist/store.js";

test("linking GitHub makes private reads available without catalog downloads or manual grants", async t => {
  const store = new Store(":memory:");
  const token = "connector-owner-token-only-for-tests";
  const name = "GITHUB_GET_A_PULL_REQUEST";
  const parameters = { owner: "org", repo: "example", pull_number: 14 };
  let toolkit = "github", callback, lists = 0, loads = 0, scope, remote;
  const calls = [];
  const transport = {
    async resolveToolkitAuth() { return "ac_github"; },
    async link(_, __, url) {
      callback = new URL(url);
      remote = "ca_" + randomUUID();
      return { remoteId: remote, url: "https://connect.example/github" };
    },
    async isActive() { return true; },
    async disableAccount() {},
    async listToolkitTools() { lists++; return [name]; },
    async loadTool() {
      loads++;
      return { toolkit, description: "Get a PR", parameters: { type: "object", properties: { repo: { type: "string" } } } };
    },
    async execute(account, slug, input, signal, allowed) {
      assert(allowed());
      calls.push([account.remoteId, slug, input]);
      return "Fixture PR";
    },
  };
  const connector = new ComposioProvider(store, transport, new Map(), new URL("https://example.test"), undefined, undefined, true);
  const app = createApi({ store, token, connector, memories: store, retriever: new KeywordMemories(), compressor: new RecentTurns(),
    runtime: {
      async execute({ runId, tools }) {
        scope = store.toolScope(runId);
        if (!tools.some(t => t.name === name)) return { protocol: 1, runId, output: "Unavailable" };
        return { protocol: 1, runId, continuation: "fixture", tools: [{ name, parameters, interruptId: "pr", callId: "get" }] };
      },
      async resume(runId, _, replies) { return { protocol: 1, runId, output: replies[0].content }; },
    } });
  t.after(() => app.close());
  const base = await app.listen({ port: 0, host: "127.0.0.1" });
  const client = new HyperbotClient(base, token);
  const bot = await client.createBot("GitHub Bot", "Use GitHub.");
  const conversation = await client.createConversation(bot.id);
  async function ask() {
    const run = await client.sendMessage(conversation.id, "Show me PR 14", randomUUID());
    return (await client.waitForRun(run.id, undefined, AbortSignal.timeout(5000))).output;
  }
  async function connect() {
    const link = await client.connectToolkit("github");
    callback.searchParams.set("connected_account_id", remote);
    callback.searchParams.set("status", "success");
    assert.equal((await fetch(new URL(callback.pathname + callback.search, base))).status, 200);
    return (await client.connectionLinkStatus(link.id)).connectionId;
  }
  assert.equal(await ask(), "Unavailable");
  const id = await connect();
  assert.deepEqual(await client.listConnectionGrants(id), []);
  assert.equal(await ask(), "Fixture PR");
  assert.deepEqual(calls, [[remote, name, parameters]]);
  assert.deepEqual([lists, loads], [0, 1]);
  const reads = change => connector.definitions({ ...scope, ...change }).filter(o => o.definition.name.startsWith("GITHUB_"));
  assert.equal(reads({}).length, 6);
  for (const change of [{ groupId: "group" }, { triggerSource: "schedule" }, { userId: "stranger" }, { conversationId: null }]) {
    assert.deepEqual(reads(change), []);
  }
  toolkit = "other";
  assert.notEqual(await ask(), "Fixture PR");
  assert.equal(calls.length, 1);
  toolkit = "github";
  const second = await connect();
  assert.deepEqual(reads({}), []);
  await client.revokeConnection(second);
  const grant = await client.grantConnection(id, { botId: bot.id, tool: name, fixedArguments: { repo: "restricted" } });
  assert.deepEqual(reads({}).filter(o => o.definition.name === name).map(o => o.binding), [grant.id]);
  await client.removeConnectionGrant(id, grant.id);
  assert.equal(await ask(), "Unavailable");
  await client.revokeConnection(id);
  assert.deepEqual(reads({}), []);
  assert.equal(calls.length, 1);
});
