import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { answer, modelTurn, nativeProduct } from "../../apps/chat/test/advanced-product-native-fixture.mjs";
import { lookup } from "../support/github-follow-up.mjs";
import { writeProfile } from "../support/profiles.mjs";

test("Agent Core verifies the live GitHub issue, pull request and check receipts", { timeout: 65_000 }, async t => {
  const path = fileURLToPath(new URL("../support/github-follow-up.mjs", import.meta.url));
  let turns = 0;
  const { client, boot } = await nativeProduct(t, body => {
    turns++;
    const { context, results, call } = modelTurn(body);
    if (context.current_request === "Check access") {
      assert(!body.tools?.some(tool => tool.function.name === lookup));
      return answer("No lookup");
    }
    return results.length ? answer(results[0].content) : call("verify", lookup, {});
  }, { configure: async ({ directory }) => ({ HYPERBOT_PROFILE: await writeProfile(directory, [path]) }) });
  const ungranted = await client.createBot("Observer", "Check access.");
  const probe = await client.createRun(ungranted.id, "Check access", randomUUID());
  assert.equal((await client.waitForRun(probe.id, undefined, t.signal)).output, "No lookup");
  const bot = await client.createBot("Auditor", "Verify the GitHub delivery.", { enabledTools: [lookup] });
  const key = randomUUID();
  const run = await client.createRun(bot.id, "Check issue 255 and its CI", key);
  const done = await client.waitForRun(run.id, undefined, t.signal);
  assert.equal(done.output, "#255 closed by #256 with five passing checks on 2e3ba74f12a07c56fa04e69843ebdd31c04791bd before merge.");
  const { client: next } = await boot({ replaceWorker: true });
  assert.equal((await next.createRun(bot.id, run.input, key)).id, run.id);
  const { tools } = await next.runUsage(run.id);
  assert.deepEqual(tools.map(row => [row.name, row.requests, row.finished]), [[lookup, 1, 1]]);
  assert.equal(turns, 3);
});
