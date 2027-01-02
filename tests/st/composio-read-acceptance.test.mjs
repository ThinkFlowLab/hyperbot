import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import {
  composioReadOutcome,
  githubRepositoryReader,
  verifyComposioAgentRun,
} from "../support/composio-agent-run.mjs";

test("the GitHub acceptance routes one scoped read through Agent Core using the dedicated account", { timeout: 55_000 }, async (t) => {
  const configuration = {
    userId: randomUUID(), remoteId: "fixture-account", authConfigId: "fixture-config",
    repository: { owner: "fixture-owner", repo: "fixture-repo" },
  };
  const expectedAccount = {
    toolkit: "github", userId: configuration.userId, remoteId: configuration.remoteId, authConfigId: configuration.authConfigId,
  };
  let reads = 0;
  const transport = {
    async listToolkitTools(toolkit) {
      assert.equal(toolkit, "github");
      return [githubRepositoryReader];
    },
    async isActive(account) {
      return Object.entries(expectedAccount).every(([key, value]) => account[key] === value);
    },
    async loadTool(tool) {
      assert.equal(tool, githubRepositoryReader);
      return {
        toolkit: "github", description: "Read a synthetic repository",
        parameters: { type: "object", properties: { owner: { type: "string" }, repo: { type: "string" } },
          required: ["owner", "repo"], additionalProperties: false },
      };
    },
    async execute(account, tool, input, signal, authorized) {
      signal.throwIfAborted();
      assert(await this.isActive(account));
      assert.equal(tool, githubRepositoryReader);
      assert.deepEqual(input, configuration.repository);
      assert(authorized());
      reads++;
      return { data: { full_name: "fixture-owner/fixture-repo" } };
    },
  };
  const result = await composioReadOutcome(transport, configuration,
    () => verifyComposioAgentRun(t, { ...configuration, transport }));
  assert.equal(result, "passed");
  assert.equal(reads, 1);
});

test("GitHub acceptance distinguishes unsupported tools, credential blocks and provider failures", async () => {
  const supported = () => Promise.resolve([githubRepositoryReader]);
  const active = () => Promise.resolve(true);
  const verify = () => assert.fail("This setup must not execute a read");
  const unavailable = { listToolkitTools: async () => [], isActive: active };
  assert.equal(await composioReadOutcome(unavailable, {}, verify), "unsupported");
  assert.equal(await composioReadOutcome({ listToolkitTools: supported, isActive: async () => false }, {}, verify), "credential_blocked");

  for (const metadata of [{ status: 401 }, { statusCode: 403 }]) {
    const reject = async () => { throw Object.assign(new Error("private provider response"), metadata); };
    assert.equal(await composioReadOutcome({ listToolkitTools: reject, isActive: active }, {}, verify), "credential_blocked");
    assert.equal(await composioReadOutcome({ listToolkitTools: supported, isActive: active }, {}, reject), "credential_blocked");
  }
  const overloaded = async () => { throw Object.assign(new Error("private retry payload"), { status: 429 }); };
  assert.equal(await composioReadOutcome({ listToolkitTools: supported, isActive: active }, {}, overloaded), "failed");
});

test("INT-08 discovery accepts only one active GitHub connection and keeps explicit scope", async () => {
  const { composioReadSettings, missingLiveConfiguration } = await import("../support/live-dependencies.mjs");
  const env = { HYPERBOT_COMPOSIO_API_KEY: "key", HYPERBOT_COMPOSIO_DISCOVER_GITHUB: "true" };
  const account = { id: "ca_test", user_id: "tester", toolkit: { slug: "github" }, status: "ACTIVE",
    is_disabled: false, auth_config: { id: "ac_test", is_disabled: false }, data: { private: "omit" } };
  const list = async () => ({ items: [account], total_items: 1, next_cursor: null });
  assert.deepEqual(missingLiveConfiguration("composio", env), []);
  assert(missingLiveConfiguration("live-group", env).includes("HYPERBOT_COMPOSIO_LIVE_ACCOUNT_ID"));
  assert.equal(missingLiveConfiguration("composio", { HYPERBOT_COMPOSIO_API_KEY: "key" }).length, 4);
  const expected = { apiKey: "key", remoteId: "ca_test", userId: "tester", authConfigId: "ac_test",
    repository: { owner: "octocat", repo: "Hello-World" } };
  assert.deepEqual(await composioReadSettings(env, list), expected);
  const target = { ...env, HYPERBOT_COMPOSIO_LIVE_REPO: "test/repo" };
  assert.deepEqual((await composioReadSettings(target, list)).repository, { owner: "test", repo: "repo" });
  const partial = { ...target, HYPERBOT_COMPOSIO_LIVE_USER_ID: "owner" };
  const blocked = () => assert.fail("explicit IDs must never trigger discovery");
  assert(missingLiveConfiguration("composio", partial).includes("HYPERBOT_COMPOSIO_LIVE_ACCOUNT_ID"));
  await assert.rejects(composioReadSettings(partial, blocked), /Configure the Composio/);
  const pinned = { ...partial, HYPERBOT_COMPOSIO_LIVE_ACCOUNT_ID: "ca_other", HYPERBOT_COMPOSIO_LIVE_AUTH_CONFIG_ID: "ac_other" };
  assert.equal((await composioReadSettings(pinned, blocked)).remoteId, "ca_other");
  for (const page of [{ items: [] }, { items: [account, account] }, { items: [account], next_cursor: "more" },
    { items: [account], total_items: 2 }, { items: [account], total_pages: 2 }]) {
    assert.equal(await composioReadSettings(env, async () => page), undefined);
  }
  for (const change of [{ toolkit: { slug: "gmail" } }, { is_disabled: true }, { status: "REVOKED" },
    { user_id: "" }, { auth_config: { id: "ac_test", is_disabled: true } }, { experimental: { account_type: "SHARED" } }]) {
    assert.equal(await composioReadSettings(env, async () => ({ items: [{ ...account, ...change }] })), undefined);
  }
});

test("manual INT-08 resolves only the pinned connection without substituting another account", async () => {
  const { composioReadSettings, missingLiveConfiguration } = await import("../support/live-dependencies.mjs");
  const env = { HYPERBOT_COMPOSIO_API_KEY: "key", HYPERBOT_COMPOSIO_DISCOVER_GITHUB: "true",
    HYPERBOT_COMPOSIO_LIVE_ACCOUNT_ID: "ca_selected" };
  const selected = { id: "ca_selected", user_id: "owner", toolkit: { slug: "github" },
    status: "ACTIVE", is_disabled: false, auth_config: { id: "ac_config", is_disabled: false } };
  const lookup = async (key, pin) => {
    assert.equal(key, "key");
    assert.equal(pin, selected.id);
    return { items: [selected] };
  };
  assert.deepEqual(missingLiveConfiguration("composio", env), []);
  assert(missingLiveConfiguration("composio", { ...env, HYPERBOT_COMPOSIO_DISCOVER_GITHUB: "false" }).length);
  assert(missingLiveConfiguration("live-group", env).includes("HYPERBOT_COMPOSIO_LIVE_USER_ID"));
  assert.deepEqual(await composioReadSettings(env, lookup), { apiKey: "key", userId: "owner", remoteId: selected.id,
    authConfigId: "ac_config", repository: { owner: "octocat", repo: "Hello-World" } });
  const nightly = { ...env, HYPERBOT_COMPOSIO_DISCOVER_GITHUB: "false", HYPERBOT_COMPOSIO_RESOLVE_PINNED: "true" };
  assert.deepEqual(missingLiveConfiguration("composio", nightly), []);
  assert.deepEqual(await composioReadSettings(nightly, lookup), await composioReadSettings(env, lookup));
  assert(missingLiveConfiguration("live-group", nightly).includes("HYPERBOT_COMPOSIO_LIVE_USER_ID"));
  for (const partial of [{ HYPERBOT_COMPOSIO_LIVE_ACCOUNT_ID: " " }, { HYPERBOT_COMPOSIO_LIVE_USER_ID: "owner" },
    { HYPERBOT_COMPOSIO_LIVE_AUTH_CONFIG_ID: "ac_test" }]) {
    const config = { ...nightly, ...partial };
    assert(missingLiveConfiguration("composio", config).length);
    await assert.rejects(composioReadSettings(config, () => assert.fail("must not discover")), /Configure the Composio/);
  }
  const badPin = { ...env, HYPERBOT_COMPOSIO_LIVE_ACCOUNT_ID: "ca_a/../b" };
  assert.equal(await composioReadSettings(badPin, () => assert.fail("invalid ID reached Composio")), undefined);
  for (const change of [{ id: "ca_other" }, { status: "EXPIRED" }, { toolkit: { slug: "gmail" } }]) {
    assert.equal(await composioReadSettings(env, async () => ({ items: [{ ...selected, ...change }] })), undefined);
  }
  await assert.rejects(composioReadSettings(env, async () => { throw new Error("not found"); }), /not found/);
});

test("a native checkpoint adds only the confirmed toolkit and survives the next tool pause", { timeout: 65000 }, async t => {
  const { spawnWorker } = await import("../support/process.mjs");
  const { startFakeModel, modelReply } = await import("../support/openai.mjs");
  const { WorkerRuntime } = await import("../../packages/agent-core/dist/index.js");
  const { Store } = await import("../../packages/persistence/dist/store.js");
  const { ComposioProvider } = await import("../../packages/composio/dist/gateway.js");
  const { publicConnectorAuthConfigId } = await import("../../packages/persistence/dist/index.js");
  const { KeywordMemories, RecentTurns } = await import("../../packages/core/dist/index.js");
  const { createApi } = await import("../../packages/http/dist/api.js");
  const { HyperbotClient } = await import("../../packages/sdk/dist/index.js");
  const name = "connector-catalog-fixture", menus = [];
  const model = await startFakeModel(t, (body, response) => {
    const i = menus.length;
    menus.push(body.tools?.map(t => t.function.name) ?? []);
    const command = i ? ["find_public_tools", { query: "*" }] : ["request_connector", { toolkit: "public" }];
    const message = i < 2 ? { role: "assistant", content: null, tool_calls: [{
      type: "function", id: "call-" + i, function: { name: command[0], arguments: JSON.stringify(command[1]) },
    }] } : { role: "assistant", content: JSON.stringify(body.messages.at(-1)).includes("PUBLIC_LOOKUP") ? "Verified" : "Missing" };
    modelReply(response, body, message, { id: "catalog-" + i, model: name });
  });
  const token = randomUUID(), store = new Store(":memory:");
  const worker = await spawnWorker(t, token, { name, url: model.origin + "/v1" });
  const connector = new ComposioProvider(store, {
    async resolveToolkitAuth() { return publicConnectorAuthConfigId; },
    async listToolkits() { return [{ slug: "public", name: "Public", noAuth: true }]; },
    async listToolkitTools() { return ["PUBLIC_LOOKUP"]; },
  }, new Map(), new URL("http://127.0.0.1"), undefined, undefined, true);
  const app = createApi({ store, token, connector, memories: store, retriever: new KeywordMemories(),
    compressor: new RecentTurns(), runtime: new WorkerRuntime(new URL(worker.address), token) });
  t.after(() => app.close());
  const client = new HyperbotClient(await app.listen({ port: 0, host: "127.0.0.1" }), token);
  const bot = await client.createBot("Catalog", "Use connected tools.");
  const chat = await client.createConversation(bot.id);
  const run = await client.sendMessage(chat.id, "Connect to Public and list actions", randomUUID());
  const signal = AbortSignal.timeout(30000);
  let action;
  while (!(action = (await client.listActions(run.id))[0])) {
    assert.equal((await client.getRun(run.id)).error, null);
    await new Promise(resolve => setTimeout(resolve, 50));
    signal.throwIfAborted();
  }
  await client.connectorToolkits();
  const link = await client.connectToolkit("public");
  assert.equal((await client.connectionLinkStatus(link.id)).status, "active");
  await client.resolveAction(action.id, { decision: "answer", text: "Connected" });
  const result = await client.waitForRun(run.id, undefined, signal);
  assert.equal(result.output, "Verified", result.error);
  assert.deepEqual(menus.map(m => m.includes("find_public_tools")), [false, true, true]);
});
