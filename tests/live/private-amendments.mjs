import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import test from "node:test";
import { Store } from "../../packages/persistence/dist/store.js";
import { deepSeekSettings } from "../support/live-dependencies.mjs";
import { launchStack, testDirectory } from "../support/process.mjs";

// Opt-in. Use a fresh private workspace per vector. Never accept a correct
// standalone answer as evidence that the earlier assignment was amended.
for (const [days, start, step, price, old, cost, fixed] of [
  [30, 21, 2, 37, 19, 22, 57],
  [27, 38, 1, 21, 17, 24, 13],
  [35, 18, 3, 43, 28, 16, 61],
]) {
  test(`private amendment applied and verified over ${days} days`, {timeout: 210000}, async t => {
    const { model, url, key } = deepSeekSettings();
    const database = join(await testDirectory(t, "amended-live-"), "chat.sqlite");
    const store = new Store(database);
    const owner = store.createBot("Coordinator", "Coordinate the owner's assignments.");
    store.close();
    const { client } = await launchStack(t, {
      model: { name: model, url: url.href, key }, database, profile: "personal",
      env: {server: { HYPERBOT_PRIVATE_SPECIALISTS: "1" }},
    });
    const chat = await client.createConversation(owner.id);
    const send = text => client.sendMessage(chat.id, text, randomUUID());
    const db = new DatabaseSync(database, {readOnly: true});
    t.after(() => db.close());
    const first = await send(`Delegate to a new independent accountant. Have them detail each day's units,
      sales, costs, and net, then cross-check the total. ${days} days, ${start} units on day 1,
      increasing by ${step} daily. Unit price ${price}, unit cost ${old}, fixed cost ${fixed} per day.
      After their reply return just the total net as a signed or unsigned integer without separators.`);
    const active = db.prepare("SELECT id FROM runs WHERE parent_run_id=? AND state='running'");
    const deadline = Date.now() + 45000;
    while (!active.get(first.id) && Date.now() < deadline) await sleep(100);
    const child = active.get(first.id);
    assert.ok(child, "No active private recipient");
    const revision = `Amend that same running assignment now. Unit cost is ${cost} for every day.
      All else stays unchanged. After verification return only the corrected total as an integer.`;
    const update = await send(revision);
    const wait = r => client.waitForRun(r.id, undefined, AbortSignal.timeout(145000));
    const [result, ack] = await Promise.all([wait(first), wait(update)]);
    assert.equal(ack.state, "succeeded");
    const calls = db.prepare("SELECT content FROM tool_calls WHERE run_id=? AND binding='peer:send' AND status='complete'").all(first.id);
    assert.equal(calls.length, 1);
    const receipt = JSON.parse(calls[0].content);
    assert.equal(receipt.receipt, child.id);
    assert.equal(receipt.received_amendments?.length, 1);
    assert.equal(receipt.verification, "required");
    assert.deepEqual(receipt.owner_updates, [revision]);
    assert.equal(receipt.next, "deliver_reply");
    assert.equal(result.state, "succeeded");
    const count = db.prepare("SELECT count(*) AS n FROM tool_calls WHERE run_id=? AND status='complete'");
    t.diagnostic("completed recipient tool calls: " + count.get(child.id).n);
    let expected = 0;
    for (let day = 0; day < days; day++) expected += (start + day * step) * (price - cost) - fixed;
    assert.equal(result.output.trim(), String(expected));
    assert.equal(ack.output, "Change submitted.");
  });
}
