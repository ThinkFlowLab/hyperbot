import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { answer, nativeProduct } from "../apps/chat/test/advanced-product-native-fixture.mjs";
import { usageProfile } from "./support/usage.mjs";
import { HyperbotClient } from "../packages/sdk/dist/index.js";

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
    const { totals } = await api.usage();
    assert.equal(totals.calls, Number(run.state === "succeeded"));
    assert.equal(totals.deniedCalls, Number(run.error === "model_budget_exceeded"));
  }
  const restarted = await boot();
  assert.equal((await submit(restarted.client, one)).error, "model_budget_exceeded");
  const second = new HyperbotClient(restarted.address, otherCredential);
  const three = await second.createBot("Three", "Answer briefly.");
  assert.equal((await submit(second, three)).state, "succeeded");
  assert.equal(calls, 2);
});
