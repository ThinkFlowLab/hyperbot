import { readFile } from "node:fs/promises";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import test from "node:test";
import { forwardDeepSeek, githubAcceptanceToken, deepSeekSettings, missingLiveConfiguration, realtimeSubscription, receiveGithubCommit,
  verifyLiveGroupSetup } from "../support/live-dependencies.mjs";

async function listen(t, handler) {
  const server = createServer(handler);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return new URL(`http://127.0.0.1:${server.address().port}`);
}

test("live model settings default to official DeepSeek independently of Worker settings", () => {
  const env = { HYPERBOT_MODEL_KEY: "other-key", HYPERBOT_MODEL_URL: "https://model.example/v1" };
  assert.throws(() => deepSeekSettings(env), /DEEPSEEK_API_KEY/);
  const settings = deepSeekSettings({ ...env, DEEPSEEK_API_KEY: "fixture" });
  assert.equal(settings.model, "deepseek-flash");
  assert.equal(settings.key, "fixture");
  assert.equal(settings.url.href, "https://api.deepseek.com/");
  assert.equal(deepSeekSettings({ DEEPSEEK_API_KEY: "fixture", DEEPSEEK_MODEL: "deepseek-v4-pro" }).model, "deepseek-v4-pro");
});

test("only the dedicated gateway key selects LLMBots and stays paired with its endpoint", () => {
  const env = { LLMBOTS_API_KEY: " gateway ", HYPERBOT_MODEL_URL: "https://other.example" };
  assert.deepEqual(missingLiveConfiguration("deepseek", env), []);
  assert(!missingLiveConfiguration("live-group", env).includes("DEEPSEEK_API_KEY"));
  assert.deepEqual(deepSeekSettings({ ...env, DEEPSEEK_API_KEY: "official" }), {
    key: "gateway", url: new URL("https://api-4-agent-ci-infra.llmbots.co/v1"), model: "deepseek-flash", endpointType: "llmbots",
  });
  const official = deepSeekSettings({ LLMBOTS_API_KEY: " ", DEEPSEEK_API_KEY: "official" });
  assert.equal(official.key, "official");
  assert.equal(official.url.origin, "https://api.deepseek.com");
});

test("the live model relay preserves the requested model, tool schema and upstream stream", async (t) => {
  const observed = [];
  const stream = 'data: {"choices":[{"delta":{"content":"first"}}]}\n\ndata: [DONE]\n\n';
  const upstream = await listen(t, async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    observed.push([request.url, request.headers.authorization, Buffer.concat(chunks).toString()]);
    response.writeHead(200, { "content-type": "text/event-stream" });
    response.end(stream);
  });
  const model = "deepseek-flash";
  const relay = await listen(t, async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const raw = Buffer.concat(chunks);
    await forwardDeepSeek({ model, key: "acceptance-fixture-key", url: upstream },
      request, response, raw, JSON.parse(raw));
  });
  const url = new URL("/v1/chat/completions", relay);
  const body = JSON.stringify({ model, stream: true, messages: [{ role: "user", content: "Run the granted tool." }],
    tools: [{ type: "function", function: { name: "granted_tool", parameters: { type: "object" } } }],
  }, null, 2);
  const reply = await fetch(url, { method: "POST", body });
  assert.equal(reply.status, 200);
  assert.equal(reply.headers.get("content-type"), "text/event-stream");
  assert.equal(await reply.text(), stream);
  assert.deepEqual(observed, [["/chat/completions", "Bearer acceptance-fixture-key", body]]);
  assert.equal((await fetch(url, { method: "POST", body: '{"model":"another-model"}' })).status, 400);
  assert.equal(observed.length, 1);
});

test("the model relay preserves throttle hints and single-call experiments", async t => {
  const upstream = await listen(t, async (_request, response) => {
    response.writeHead(429, { "retry-after": "9", "retry-after-ms": "1200",
      "x-should-retry": "true", "x-internal": "private" }).end();
  });
  const relay = await listen(t, async (request, response) => {
    if (request.headers["x-single-call"]) response.setHeader("x-should-retry", "false");
    const raw = Buffer.concat(await Array.fromAsync(request));
    await forwardDeepSeek({ model: "fixture", key: "fixture", url: upstream }, request, response, raw, JSON.parse(raw));
  });
  for (const single of [true, false]) {
    const reply = await fetch(new URL("/v1/chat/completions", relay), {
      method: "POST", headers: single ? { "x-single-call": "1" } : {}, body: '{"model":"fixture"}',
    });
    assert.equal(reply.status, 429);
    assert.equal(reply.headers.get("retry-after"), "9");
    assert.equal(reply.headers.get("retry-after-ms"), "1200");
    assert.equal(reply.headers.get("x-should-retry"), single ? "false" : "true");
    assert.equal(reply.headers.get("x-internal"), null);
  }
});

const connection = { apiKey: "fixture-composio-key", remoteId: "ca_test", userId: "test-user",
  authConfigId: "ac_test", repository: { owner: "integration", repo: "acceptance" } };
const triggerId = "ti_test";
const triggerSlug = "GITHUB_COMMIT_EVENT";
const priorSha = "a".repeat(40);
const newSha = "b".repeat(40);

test("the live group setup check uses read-only requests and checks the exact trigger and repository", async () => {
  const env = { DEEPSEEK_API_KEY: "fixture",
    HYPERBOT_COMPOSIO_API_KEY: connection.apiKey, HYPERBOT_COMPOSIO_LIVE_ACCOUNT_ID: connection.remoteId,
    HYPERBOT_COMPOSIO_LIVE_USER_ID: connection.userId, HYPERBOT_COMPOSIO_LIVE_AUTH_CONFIG_ID: connection.authConfigId,
    HYPERBOT_COMPOSIO_LIVE_REPO: "integration/acceptance", HYPERBOT_COMPOSIO_LIVE_TRIGGER_ID: triggerId,
    HYPERBOT_GITHUB_ACCEPTANCE_TOKEN: "fixture-github-token" };
  const instance = { id: triggerId, connectedAccountId: connection.remoteId, triggerName: triggerSlug,
    triggerConfig: connection.repository };
  let found = instance;
  const triggers = { async listActive(filters) {
    assert.deepEqual(filters, { triggerIds: [triggerId], connectedAccountIds: [connection.remoteId],
      authConfigIds: [connection.authConfigId], triggerNames: [triggerSlug] });
    return { items: [found] };
  } };
  let reads = 0;
  let push = true;
  const request = async (url, options) => {
    reads++;
    assert.equal(url.href, "https://api.github.com/repos/integration/acceptance");
    assert.equal(options.method, "GET");
    assert.equal(options.redirect, "error");
    assert.equal(options.headers.authorization, "Bearer fixture-github-token");
    return Response.json({ full_name: "integration/acceptance", default_branch: "main", permissions: { push } });
  };
  await assert.rejects(verifyLiveGroupSetup({ ...env, HYPERBOT_GITHUB_ACCEPTANCE_TOKEN: "", HYPERBOT_COMPOSIO_LIVE_TRIGGER_ID: "" },
    { triggers, request }), /HYPERBOT_COMPOSIO_LIVE_TRIGGER_ID, HYPERBOT_GITHUB_ACCEPTANCE_TOKEN/);
  found = { ...instance, triggerConfig: { ...connection.repository, repo: "unrelated" } };
  await assert.rejects(verifyLiveGroupSetup(env, { triggers, request }), /active|enabled/);
  assert.equal(reads, 0);
  found = instance;
  await verifyLiveGroupSetup(env, { triggers, request });
  push = false;
  await assert.rejects(verifyLiveGroupSetup(env, { triggers, request }), /push access/);
  assert.equal(reads, 2);
});

test("the configured GitHub writer is required and cannot target the CI repository", () => {
  assert.throws(() => githubAcceptanceToken(connection.repository, {}), /HYPERBOT_GITHUB_ACCEPTANCE_TOKEN/);
  assert.throws(() => githubAcceptanceToken(connection.repository, {
    HYPERBOT_GITHUB_ACCEPTANCE_TOKEN: "fixture", GITHUB_REPOSITORY: "INTEGRATION/Acceptance",
  }), /separate from the CI repository/);
});

test("the live group trigger matches the subscribed GitHub commit even when the event arrives before the write response", async () => {
  const calls = [];
  const ready = Promise.withResolvers();
  const channel = {
    subscribed: false,
    bind(event, callback) {
      assert.equal(event, "pusher:subscription_succeeded");
      ready.resolve(callback);
    },
    unbind(event) { assert.equal(event, "pusher:subscription_succeeded"); },
  };
  let deliver;
  const result = receiveGithubCommit(connection, triggerId, "fixture-github-token", {
    triggers: realtimeSubscription({
      pusherService: { connection: { channel } },
      async subscribe(callback, filters) {
        assert.deepEqual(filters, { triggerId, triggerSlug: [triggerSlug], connectedAccountId: connection.remoteId,
          authConfigId: connection.authConfigId, userId: connection.userId });
        deliver = callback;
        calls.push("subscribe");
      },
      async unsubscribe() { calls.push("unsubscribe"); },
    }),
    async request(url, { method, body, headers, redirect }) {
      assert.equal(url.href, "https://api.github.com/repos/integration/acceptance/contents/hyperbot-acceptance-event.txt");
      assert.equal(headers.authorization, "Bearer fixture-github-token");
      assert.equal(redirect, "error");
      calls.push(method);
      if (method === "GET") return Response.json({ type: "file", sha: priorSha });
      const { message, content, sha } = JSON.parse(body);
      assert.match(message, /^hyperbot acceptance [0-9a-f-]{36}$/);
      assert.equal(Buffer.from(content, "base64").toString("utf8"), message + "\n");
      assert.equal(sha, priorSha);
      const account = { id: connection.remoteId, authConfigId: connection.authConfigId, userId: connection.userId, status: "ACTIVE" };
      const event = { triggerSlug, userId: connection.userId,
        metadata: { id: triggerId, connectedAccount: account }, payload: { id: newSha, message } };
      deliver({ ...event, payload: { message: "An unrelated commit", id: priorSha } });
      deliver({ ...event, metadata: { ...event.metadata, connectedAccount: { ...account, id: "ca_unrelated" } },
        payload: { message, id: priorSha } });
      deliver(event);
      return Response.json({ commit: { sha: newSha } });
    },
  });
  const registered = await Promise.race([ready.promise, result]);
  assert.equal(typeof registered, "function");
  assert.deepEqual(calls, ["subscribe"]);
  channel.subscribed = true;
  registered();
  const webhook = await result;
  assert.deepEqual(calls, ["subscribe", "GET", "PUT", "unsubscribe"]);
  assert.equal(webhook.id, `github-commit-${newSha}`);
  assert.equal(webhook.type, "composio.trigger.message");
  assert.deepEqual(webhook.metadata, { log_id: webhook.id, trigger_id: triggerId, trigger_slug: triggerSlug,
    connected_account_id: connection.remoteId, auth_config_id: connection.authConfigId, user_id: connection.userId });
  assert.equal(webhook.data.commit_sha, newSha);
  assert.match(webhook.data.message, /^hyperbot acceptance /);
});

test("a realtime subscription error prevents writes to the GitHub test repository", async () => {
  const binding = Promise.withResolvers();
  let rejected;
  let unbound = false;
  let closed = false;
  const channel = { subscribed: false, bind: () => binding.resolve(), unbind: () => { unbound = true; } };
  const result = receiveGithubCommit(connection, triggerId, "fixture", {
    triggers: realtimeSubscription({
      pusherService: { connection: { channel } },
      async subscribe(_callback, _filters, onError) { rejected = onError; },
      async unsubscribe() { closed = true; },
    }),
    async request() { assert.fail("GitHub was contacted before the realtime subscription was ready"); },
  });
  const settled = assert.rejects(result, /Composio rejected the realtime trigger subscription/);
  await Promise.race([binding.promise, settled]);
  assert.equal(typeof rejected, "function");
  rejected({ status: 403 });
  await settled;
  assert.equal(unbound, true);
  assert.equal(closed, true);
});

test("the live group trigger fails if GitHub accepts a commit but Composio sends no matching event", async () => {
  const controller = new AbortController();
  let unsubscribed = false;
  await assert.rejects(receiveGithubCommit(connection, triggerId, "fixture", {
    signal: controller.signal,
    triggers: { async subscribe() {}, async unsubscribe() { unsubscribed = true; } },
    async request(_url, { method }) {
      if (method === "GET") return new Response(null, { status: 404 });
      setImmediate(() => controller.abort());
      return Response.json({ commit: { sha: newSha } }, { status: 201 });
    },
  }), /Timed out waiting for the GitHub commit from Composio/);
  assert.equal(unsubscribed, true);
});

test("the live group trigger rejects a matching message with the wrong commit SHA", async () => {
  let deliver;
  await assert.rejects(receiveGithubCommit(connection, triggerId, "fixture", {
    triggers: { async subscribe(callback) { deliver = callback; }, async unsubscribe() {} },
    async request(_url, { method, body }) {
      if (method === "GET") return new Response(null, { status: 404 });
      deliver({ triggerSlug, userId: connection.userId, metadata: { id: triggerId, connectedAccount: {
        id: connection.remoteId, authConfigId: connection.authConfigId, userId: connection.userId, status: "ACTIVE",
      } }, payload: { commit_sha: priorSha, message: JSON.parse(body).message } });
      return Response.json({ commit: { sha: newSha } }, { status: 201 });
    },
  }), /did not identify the GitHub acceptance commit/);
});

test("official GAIA pins inference credentials independently from the search key", async () => {
  const { gaiaSettings } = await import("../support/live-dependencies.mjs");
  const env = { LLMBOTS_API_KEY: "gateway", DEEPSEEK_API_KEY: "search", HYPERBOT_GAIA_MODEL: "deepseek-flash" };
  const { model, searchKey } = gaiaSettings(env);
  assert.equal(model.url.href, "https://api-4-agent-ci-infra.llmbots.co/v1");
  assert.equal(model.key, "gateway");
  assert.equal(searchKey, "search");
  assert.equal(gaiaSettings({ ...env, HYPERBOT_GAIA_MODEL_URL: "https://api.deepseek.com/v1" }).model.key, "search");
  assert.equal(gaiaSettings({ ...env, LLMBOTS_API_KEY: "", HYPERBOT_GAIA_MODEL_KEY: "local" }).model.key, "local");
  assert.equal(gaiaSettings({ DEEPSEEK_API_KEY: "official" }).model.key, "official");
  assert.throws(() => gaiaSettings({ ...env, DEEPSEEK_API_KEY: " " }), /search/);
  assert.throws(() => gaiaSettings({ ...env, HYPERBOT_GAIA_MODEL_URL: "https://other.example" }), /endpoint/);
  assert.throws(() => gaiaSettings({ ...env, LLMBOTS_API_KEY: "", HYPERBOT_GAIA_MODEL_URL: model.url.href }), /LLMBOTS/);
});

test("the trusted desktop job leaves time for recorded GAIA after desktop checks and Bot fundamentals", async () => {
  const read = path => readFile(new URL(path, import.meta.url), "utf8");
  const workflow = await read("../../.github/workflows/desktops.yml");
  const suite = await read("../../apps/chat/test/gaia-100.browser.mjs");
  const [, live, ordinary] = workflow.match(/timeout-minutes:\s*\${{\s*inputs\.run_gaia100\s*&&\s*(\d+)\s*\|\|\s*(\d+)\s*}}/);
  const [, ms] = suite.match(/test\("GAIA-inspired Hyperbot browser workflows", \{ timeout: ([\d_]+)/);
  // Run 51242629416 spent 19m22s before GAIA. Allow 20 minutes plus five for evidence.
  const suiteMinutes = Math.ceil(Number(ms.replaceAll("_", "")) / 60000);
  assert.equal(Number(ordinary), 17);
  assert.ok(Number(live) >= 20 + suiteMinutes + 5, "job deadline can cut off GAIA or its uploads");
});

test("a one-case sample per browser interaction covers all functional kinds and rotates", async t => {
  const { gaiaCases } = await import("../../apps/chat/test/gaia-100-cases.mjs");
  const rows = gaiaCases.filter(row => row.category !== "Reasoning");
  const original = process.env.BENCH_MODE;
  t.after(() => {
    if (original === undefined) delete process.env.BENCH_MODE;
    else process.env.BENCH_MODE = original;
  });
  process.env.BENCH_MODE = "sample";
  const { sampleGroups, rotate } = await import("../support/rotation.mjs?browser");
  const selected = sampleGroups(rows, row => row.kind, () => 1);
  assert.equal(rows.length, 90);
  assert.equal(selected.length, 13);
  assert.deepEqual(new Set(selected.map(r => r.kind)), new Set(rows.map(r => r.kind)));
  for (const group of Object.values(Object.groupBy(rows, row => row.kind))) {
    const seen = group.map((_, i) => rotate(group, 1, 0, i)[0]);
    assert.equal(new Set(seen).size, group.length);
  }
});
