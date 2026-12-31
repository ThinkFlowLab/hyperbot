import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { KeywordMemories, RecentTurns } from "../../packages/core/dist/index.js";
import { HyperbotClient } from "../../packages/sdk/dist/index.js";
import { createApi } from "../../packages/http/dist/api.js";
import { ComposioProvider } from "../../packages/composio/dist/gateway.js";
import { githubLookups } from "../../packages/composio/dist/github.js";
import { Store } from "../../packages/persistence/dist/store.js";

// Databases upgraded from earlier discovery mode keep GitHub lookups granted with effect "write" (#747).
test("legacy write grants for GitHub lookups no longer shadow the built-in read shortcuts", async t => {
  const store = new Store(":memory:");
  const token = "connector-owner-token-only-for-tests";
  const name = "GITHUB_GET_A_PULL_REQUEST";
  const lookup = githubLookups.find(tool => tool.name === name);
  const parameters = { owner: "org", repo: "example", pull_number: 14 };
  let callback, remote, request = { name, parameters }, upstream, offered = [];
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
    async listToolkits() { return [{ slug: "github", name: "GitHub" }]; },
    async listToolkitTools() { return [...githubLookups.map(tool => tool.name), "GITHUB_CREATE_AN_ISSUE"]; },
    async loadTool() {
      return { toolkit: "github", description: "Get a PR", readOnlyHint: true,
        parameters: { type: "object", properties: { owner: { type: "string" }, repo: { type: "string" },
          pull_number: { type: "integer" } } } };
    },
    async execute(account, slug, input, signal, allowed) {
      assert(allowed());
      calls.push([slug, input]);
      if (upstream) throw Object.assign(new Error("Not Found"), { status: upstream });
      return "Fixture PR";
    },
  };
  const connector = new ComposioProvider(store, transport, new Map(), new URL("https://example.test"), undefined, undefined, true);
  const app = createApi({ store, token, connector, memories: store, retriever: new KeywordMemories(), compressor: new RecentTurns(),
    runtime: {
      async execute({ runId, tools }) {
        offered = tools.filter(tool => tool.name === name).map(tool => tool.effect);
        if (!tools.some(tool => tool.name === request.name)) return { protocol: 1, runId, output: "Unavailable" };
        return { protocol: 1, runId, continuation: "fixture", tools: [{ ...request, interruptId: "pr", callId: "get" }] };
      },
      async resume(runId, _, replies) { return { protocol: 1, runId, output: replies[0].content }; },
    } });
  t.after(() => app.close());
  const base = await app.listen({ port: 0, host: "127.0.0.1" });
  const client = new HyperbotClient(base, token);
  const link = await client.connectToolkit("github");
  callback.searchParams.set("connected_account_id", remote);
  callback.searchParams.set("status", "success");
  assert.equal((await fetch(new URL(callback.pathname + callback.search, base))).status, 200);
  const id = (await client.connectionLinkStatus(link.id)).connectionId;

  async function chat(botName) {
    const bot = await client.createBot(botName, "Use GitHub.");
    return { bot, conversation: await client.createConversation(bot.id) };
  }
  const terminal = ["succeeded", "failed", "interrupted", "cancelled"];
  async function ask({ conversation }) {
    const run = await client.sendMessage(conversation.id, "Show me PR 14", randomUUID());
    const signal = AbortSignal.timeout(5000);
    let action;
    while (!(action = (await client.listActions(run.id))[0]) && !terminal.includes((await client.getRun(run.id)).state)) {
      await sleep(20, undefined, { signal });
    }
    const finished = action ? await client.getRun(run.id) : await client.waitForRun(run.id, undefined, signal);
    return { run: finished, action };
  }
  async function deny(action) {
    assert.equal(action?.kind, "approval");
    await client.resolveAction(action.id, { decision: "deny" });
    await client.waitForRun(action.runId, undefined, AbortSignal.timeout(5000));
  }
  const legacy = { ...lookup, effect: "write" };

  // 1. An enabled legacy write grant without fixed arguments yields to the read shortcut.
  const upgraded = await chat("Upgraded");
  const old = store.connections.registerGrant(id, upgraded.bot.id, null, legacy, {});
  assert.equal(old.effect, "write");
  let { run, action } = await ask(upgraded);
  assert.deepEqual(offered, ["read"], "only the built-in read shortcut is offered");
  assert.equal(action, undefined, "a legacy write grant must not require approval for a read");
  assert.equal(run.state, "succeeded");
  assert.equal(run.output, "Fixture PR");
  assert.deepEqual(calls.pop(), [name, parameters]);
  assert.equal((await client.listConnectionGrants(id)).find(grant => grant.id === old.id)?.effect, "write",
    "the stored grant is left untouched");

  // A harmless upstream 404 is a recoverable read error, not an unknown write outcome.
  upstream = 404;
  ({ run, action } = await ask(upgraded));
  upstream = undefined;
  assert.equal(action, undefined);
  assert.equal(run.state, "succeeded");
  assert.equal(JSON.parse(run.output).error, "tool_read_failed");
  assert.equal(JSON.parse(run.output).upstream_code, "404");
  calls.pop();

  // Discovery through find_github_tools still points at the direct read.
  request = { name: "find_github_tools", parameters: { query: name } };
  ({ run } = await ask(upgraded));
  assert.equal(JSON.parse(run.output).callDirectly, name);
  request = { name, parameters };

  // 2. A legacy write grant restricted by fixed arguments keeps precedence.
  const restricted = await chat("Restricted");
  store.connections.registerGrant(id, restricted.bot.id, null, legacy, { repo: "restricted" });
  ({ action } = await ask(restricted));
  assert.deepEqual(offered, ["write"], "a fixed grant keeps the shortcut hidden");
  await deny(action);
  assert.equal(calls.length, 0);

  // 3. Revoking the legacy grant remains an opt-out for that Bot.
  await client.removeConnectionGrant(id, old.id);
  ({ run } = await ask(upgraded));
  assert.deepEqual(offered, []);
  assert.equal(run.output, "Unavailable");
  assert.equal(calls.length, 0);

  // 4. A current read grant for the same lookup keeps working as a read.
  const current = await chat("Current");
  const readGrant = await client.grantConnection(id, { botId: current.bot.id, tool: name });
  assert.equal(readGrant.effect, "read");
  ({ run, action } = await ask(current));
  assert.equal(action, undefined);
  assert.equal(run.output, "Fixture PR");
  assert.deepEqual(calls.pop(), [name, parameters]);

  // 5. A legacy write grant for a real write still requires approval.
  const writer = await chat("Writer");
  const write = "GITHUB_CREATE_AN_ISSUE";
  store.connections.registerGrant(id, writer.bot.id, null,
    { name: write, version: "1", effect: "write", description: "Create an issue", parameters: { type: "object" } }, {});
  request = { name: write, parameters: {} };
  ({ action } = await ask(writer));
  await deny(action);
  assert.equal(calls.length, 0);
});
