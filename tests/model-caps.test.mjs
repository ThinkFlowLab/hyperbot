import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { answer, nativeProduct } from "../apps/chat/test/advanced-product-native-fixture.mjs";
import { usageProfile } from "./support/usage.mjs";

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
