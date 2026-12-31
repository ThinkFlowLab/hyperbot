import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { answer, nativeProduct } from "../../apps/chat/test/advanced-product-native-fixture.mjs";
import { submitQuotes } from "../../examples/quote-routing.mjs";
import { reviewQuotes } from "../../examples/quote-review.mjs";

test("a separate Bot checks the original prices without seeing the author's answer", { timeout: 55_000 }, async t => {
  const models = ["deepseek-pro", "review-model"];
  const calls = [];
  let authorReply = "author-only-marker", reviewReply = "310";
  const { client, boot } = await nativeProduct(t, body => {
    calls.push(body.model);
    if (body.model === models[1]) {
      assert.doesNotMatch(JSON.stringify(body.messages), /author-only-marker/);
      assert.match(body.messages.at(-1).content, /\[590, 310\]/);
      return answer(reviewReply);
    }
    return answer(authorReply);
  }, { models });
  async function configure(name, modelId) {
    const bot = await client.createBot(name, "Return cents.", { enabledTools: [] });
    return (await client.updateBot(bot.id, { modelId, expectedVersion: bot.profileVersion })).id;
  }
  const routes = { comparison: await configure("Writer", models[0]), reviewer: await configure("Reviewer", models[1]) };
  const prices = [590, 310];
  async function draft() {
    const run = await submitQuotes(client, routes, prices, randomUUID());
    return (await client.waitForRun(run.id, undefined, t.signal)).id;
  }
  const first = await draft();
  await assert.rejects(reviewQuotes(client, { ...routes, reviewer: routes.comparison }, prices, first, t.signal), /separate/);
  await assert.rejects(reviewQuotes(client, routes, [590, 315], first, t.signal), /standalone/);
  const user = await client.createUser("Viewer");
  const app = await client.createApplication("View", ["bots"]);
  const share = await client.shareBot(routes.reviewer, app.id, user.id);
  await assert.rejects(reviewQuotes(client, routes, prices, first, t.signal), /private/);
  await client.revokeBotShare(routes.reviewer, share.id);
  assert.deepEqual(calls, [models[0]]);
  assert.equal((await reviewQuotes(client, routes, prices, first, t.signal)).accepted, false);
  for (const [writer, checker] of [["590", "590"], ["310", "310 or 590"]]) {
    authorReply = writer;
    reviewReply = checker;
    const result = await reviewQuotes(client, routes, prices, await draft(), t.signal);
    assert.equal(result.accepted, false);
    assert.equal(result.cents, null);
  }
  authorReply = reviewReply = "310";
  const id = await draft();
  const accepted = await reviewQuotes(client, routes, prices, id, t.signal);
  assert.deepEqual([accepted.authorId, accepted.accepted, accepted.cents], [id, true, 310]);
  const { client: next } = await boot({ replaceWorker: true });
  assert.deepEqual(await reviewQuotes(next, routes, prices, id, t.signal), accepted);
  assert.deepEqual(calls, [...models, ...models, ...models, ...models]);
  for (const [run, model] of [[id, models[0]], [accepted.reviewId, models[1]]]) {
    const usage = await next.runUsage(run);
    assert.equal(usage.totals.calls, 1);
    assert.equal(usage.byModel[0].key, model);
  }
});
