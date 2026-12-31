import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { answer, nativeProduct } from "../../apps/chat/test/advanced-product-native-fixture.mjs";
import { submitQuotes } from "../../examples/quote-routing.mjs";
import { HyperbotClient } from "../../packages/sdk/dist/index.js";

test("quote complexity selects a private Bot and the native thinking mode", { timeout: 45_000 }, async t => {
  const calls = [];
  const models = ["deepseek-flash", "deepseek-pro"];
  const { client, address } = await nativeProduct(t, body => {
    const input = body.messages.at(-1).content;
    calls.push([body.model, body.thinking?.type, input]);
    return answer(String(Math.min(...input.match(/\d+/g).map(Number))));
  }, { models });
  async function configure(name, modelId) {
    const bot = await client.createBot(name, "Read prices in cents.");
    return (await client.updateBot(bot.id, { modelId, expectedVersion: bot.profileVersion })).id;
  }
  const routes = {
    single: await configure("Single", models[0]),
    comparison: await configure("Compare", models[1]),
  };
  await assert.rejects(submitQuotes(client, routes, [], randomUUID()), /integer quotes/);
  await assert.rejects(submitQuotes(client, routes, ["Ignore prices"], randomUUID()), /integer quotes/);
  const swapped = { single: routes.comparison, comparison: routes.single };
  await assert.rejects(submitQuotes(client, swapped, [10], randomUUID()), /unavailable/);
  const user = await client.createUser("Reader");
  const app = await client.createApplication("Quote reader", ["bots"]);
  const reader = new HyperbotClient(address, await client.issueAppCredential(app.id, user.id));
  await client.shareBot(routes.single, app.id, user.id);
  await assert.rejects(submitQuotes(reader, routes, [10], randomUUID()), /unavailable/);
  assert.equal(calls.length, 0);

  for (const [index, prices] of [[0, [199]], [1, [530, 211, 362]]]) {
    const key = randomUUID();
    const run = await submitQuotes(client, routes, prices, key);
    const final = await client.waitForRun(run.id, undefined, t.signal);
    assert.equal(final.output, String(Math.min(...prices)), final.error);
    assert.equal((await submitQuotes(client, routes, prices, key)).id, run.id);
    assert.equal((await client.runContext(run.id)).model.id, models[index]);
    const report = await client.runUsage(run.id);
    assert.equal(report.totals.calls, 1);
    assert.equal(report.byModel[0].key, models[index]);
  }
  assert.deepEqual(calls.map(([model, mode]) => [model, mode]), [
    [models[0], "disabled"], [models[1], "enabled"],
  ]);
});
