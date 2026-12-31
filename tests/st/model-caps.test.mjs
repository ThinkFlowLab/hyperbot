import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { answer, modelTurn, nativeProduct } from "../../apps/chat/test/advanced-product-native-fixture.mjs";
import { oneCallReleaseTask, usageProfile } from "../support/usage.mjs";
import { HyperbotClient } from "../../packages/sdk/dist/index.js";

test("model limits span Bots and survive restart without consuming another model's allowance", { timeout: 60_000 }, async t => {
  const seen = [];
  const { client, boot } = await nativeProduct(t, body => {
    seen.push(body.model);
    return answer("OK");
  }, {
    models: ["hyperbot-product-e2e", "worker-small"],
    configure: async ({ directory }) => ({
      HYPERBOT_PROFILE: await usageProfile(directory, {
        models: { "worker-small": [{ period: "day", calls: 1 }] },
        server: [{ period: "month", calls: 2 }],
      }),
    }),
  });
  const a = await client.createBot("One", "Say OK.");
  const b = await client.createBot("Two", "Say OK.");
  const run = async (api, bot) => api.waitForRun((await api.createRun(bot.id, "Confirm", randomUUID())).id, undefined, t.signal);
  await client.updateBot(a.id, { modelId: "worker-small" });
  await client.updateBot(b.id, { modelId: "worker-small" });
  assert.equal((await run(client, a)).state, "succeeded");
  const { client: restarted } = await boot();
  assert.equal((await run(restarted, b)).error, "model_budget_exceeded");
  await restarted.updateBot(b.id, { modelId: null });
  assert.equal((await run(restarted, b)).state, "succeeded");
  assert.equal((await run(restarted, b)).error, "model_budget_exceeded");
  assert.deepEqual(seen, ["worker-small", "hyperbot-product-e2e"]);
  const usage = await restarted.usage({ groupBy: "model" });
  assert.deepEqual(usage.limits.map(l => [l.scope, l.modelId, l.usedCalls, l.calls]),
    [["server", undefined, 2, 2], ["model", "worker-small", 1, 1]]);
  assert.deepEqual(usage.buckets.map(b => [b.key, b.calls, b.deniedCalls]),
    [["hyperbot-product-e2e", 1, 1], ["worker-small", 1, 1]]);
});

test("owner budgets span Bots and applications while reports remain scoped", { timeout: 60_000 }, async t => {
  let calls = 0;
  const { client, address, boot } = await nativeProduct(t, () => {
    calls++;
    return answer("OK");
  }, {
    configure: async ({ directory }) => ({
      HYPERBOT_PROFILE: await usageProfile(directory, {
        users: { "local-owner": [{ period: "day", calls: 1 }, { period: "month", tokens: 500 }] },
      }),
    }),
  });
  const app = await client.createApplication("Owner app", ["bots"]);
  const owner = await client.currentUser();
  const credential = await client.issueAppCredential(app.id, owner.id);
  const other = await client.createUser("Second owner");
  const otherCredential = await client.issueAppCredential(app.id, other.id);
  const viaApp = new HyperbotClient(address, credential);
  const one = await client.createBot("One", "Answer briefly.");
  const two = await viaApp.createBot("Two", "Answer briefly.");
  const submit = async (api, bot) =>
    api.waitForRun((await api.createRun(bot.id, "Confirm", randomUUID())).id, undefined, t.signal);
  const pair = await Promise.all([submit(client, one), submit(viaApp, two)]);
  assert.equal(pair.filter(run => run.state === "succeeded").length, 1);
  assert.equal(pair.filter(run => run.error === "model_budget_exceeded").length, 1);
  assert.equal(calls, 1);
  for (const [api, run] of [[client, pair[0]], [viaApp, pair[1]]]) {
    const { totals, limits } = await api.usage();
    assert.deepEqual(limits.map(l => [l.scope, l.period, l.usedCalls]), [
      ["user", "day", totals.calls], ["user", "month", totals.calls],
    ]);
    assert.equal(totals.calls, Number(run.state === "succeeded"));
    assert.equal(totals.deniedCalls, Number(run.error === "model_budget_exceeded"));
  }
  const restarted = await boot();
  assert.equal((await submit(restarted.client, one)).error, "model_budget_exceeded");
  const second = new HyperbotClient(restarted.address, otherCredential);
  assert.deepEqual((await second.usage()).limits, []);
  const three = await second.createBot("Three", "Answer briefly.");
  assert.equal((await submit(second, three)).state, "succeeded");
  assert.equal(calls, 2);
});

test("one remaining daily call admits the release answer and blocks the next submission", { timeout: 45_000 }, async t => {
  const requests = [];
  const { client } = await nativeProduct(t, body => {
    requests.push(body);
    return answer("The approved change is Q36.");
  }, {
    configure: async ({ directory }) => ({
      HYPERBOT_PROFILE: await usageProfile(directory, { server: [{ period: "day", calls: 1 }] }),
    }),
  });
  const bot = await client.createBot("Acceptance", "Follow the current user request and use only the authorized sources.");
  const chat = await client.createConversation(bot.id);
  async function send(input) {
    const { runs: [run] } = await client.postMessage(chat.id, { input, artifactIds: [] }, randomUUID());
    return client.waitForRun(run.id, undefined, t.signal);
  }
  const first = await send(oneCallReleaseTask);
  assert.equal(first.output, "The approved change is Q36.");
  assert.equal((await client.runUsage(first.id)).totals.calls, 1);
  const denied = await send("核对本次发布记录并给出结论。");
  assert.equal(denied.error, "model_budget_exceeded");
  assert.equal(denied.output, null);
  assert.equal(requests.length, 1);
  assert.equal(modelTurn(requests[0]).context.current_request, oneCallReleaseTask);
  assert(requests[0].tools.some(tool => tool.function.name === "search_sessions"));
  assert(!requests[0].messages.some(m => m.role === "system" && m.content.startsWith("Write a brief opening line")));
});

test("weekly status is independent of report dates and hides other users' Bot caps", { timeout: 45_000 }, async t => {
  const { Store } = await import("../../packages/persistence/dist/store.js");
  let bot;
  const { client, address } = await nativeProduct(t, () => ({
    ...answer("OK"), usage: { prompt_tokens: 7, completion_tokens: 3, total_tokens: 10 },
  }), {
    async configure({ directory, database }) {
      const store = new Store(database);
      bot = store.createBot("Analyst", "Read.");
      store.close();
      return { HYPERBOT_PROFILE: await usageProfile(directory, {
        bots: { [bot.id]: [{ period: "week", tokens: 80 }, { period: "attempt", calls: 2 }] },
      }) };
    },
  });
  const task = await client.createRun(bot.id, "Confirm", randomUUID());
  assert.equal((await client.waitForRun(task.id, undefined, t.signal)).state, "succeeded");
  const report = await client.usage({ botId: bot.id, from: "2020-01-01", to: "2020-01-01" });
  assert.equal(report.totals.calls, 0);
  assert.equal(report.limits.length, 1);
  const [cap] = report.limits;
  assert.deepEqual([cap.scope, cap.botId, cap.period, cap.tokens, cap.usedCalls, cap.usedTokens],
    ["bot", bot.id, "week", 80, 1, 10]);
  assert.equal(new Date(cap.windowStart).getUTCDay(), 1);
  assert.ok(cap.windowStart.endsWith("T00:00:00.000Z"));
  assert.equal(Date.parse(cap.resetsAt) - Date.parse(cap.windowStart), 604800000);
  const app = await client.createApplication("Limited", ["bots"]);
  const other = await client.createUser("Other");
  const reader = new HyperbotClient(address, await client.issueAppCredential(app.id, other.id));
  assert.deepEqual((await reader.usage({ botId: bot.id })).limits, []);
});
