import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { localAdmin } from "../packages/persistence/dist/access.js";
import { Store } from "../packages/persistence/dist/store.js";

test("the Bot can recover a missing original after compaction within the current private chat", { timeout: 35000 }, async t => {
  const { answer, modelTurn, nativeProduct } = await import("../apps/chat/test/advanced-product-native-fixture.mjs");
  let chat, first, foreign, helpers = 0;
  const { client } = await nativeProduct(t, body => {
    if (body.messages.some(m => m.role === "system" && m.content.includes("Respond with TEXT ONLY"))) {
      helpers++;
      return answer("<summary>Discussed the migration.</summary>");
    }
    const { call, results } = modelTurn(body);
    if (!results.length) {
      assert.doesNotMatch(JSON.stringify(body.messages), /ZX-199/);
      return call("find", "search_sessions", { query: "Marlin", scope: "current" });
    }
    const turns = JSON.parse(results.at(-1).content).turns;
    if (results.length === 1) {
      assert.deepEqual(turns.map(turn => turn.id), [first]);
      return call("denied", "read_session_turn", { id: foreign, scope: "current" });
    }
    if (results.length === 2) {
      assert.deepEqual(turns, []);
      return call("open", "read_session_turn", { id: first, scope: "current" });
    }
    if (results.length === 3) {
      assert.equal(turns[0].next_offset, 4000);
      return call("page", "read_session_turn", { id: first, scope: "current", offset: turns[0].next_offset });
    }
    assert.match(turns[0].output, /🧭ZX-199$/);
    return answer("ZX-199");
  }, { configure({ database }) {
    const store = new Store(database);
    try {
      const bot = store.createBot("Guide", "Check prior messages.");
      chat = store.createConversation(bot.id, localAdmin.userId);
      function seed(id, input, output) {
        const { run } = store.enqueue(bot.id, id, input, randomUUID(), localAdmin);
        const lease = store.claim();
        store.finish(run.id, "succeeded", output, null);
        store.releaseRunLease(lease);
        return run.id;
      }
      foreign = seed(store.createConversation(bot.id, localAdmin.userId).id, "Marlin", "Unrelated");
      first = seed(chat.id, "Marlin", "x".repeat(4000) + "🧭ZX-199");
      for (let i = 0; i < 6; i++) seed(chat.id, "Update " + i, "y".repeat(4900));
    } finally { store.close(); }
  } });
  const run = await client.sendMessage(chat.id, "Recover the reference for Marlin from this chat", randomUUID());
  const final = await client.waitForRun(run.id, undefined, t.signal);
  assert.equal(final.output, "ZX-199", final.error);
  assert.equal(helpers, 1);
});
