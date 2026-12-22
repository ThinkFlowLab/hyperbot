import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { answer, nativeProduct } from "../apps/chat/test/advanced-product-native-fixture.mjs";
import { localAdmin } from "../packages/persistence/dist/access.js";
import { Store } from "../packages/persistence/dist/store.js";

function history(store) {
  const bot = store.createBot("Guide", "Assist.");
  const chat = (owner = bot) => store.createConversation(owner.id, localAdmin.userId);
  function seed(conversation, input, at) {
    const { run } = store.enqueue(conversation.botId, conversation.id, input, randomUUID(), localAdmin);
    const lease = store.claim();
    store.finish(run.id, "succeeded", "An assistant guessed the workshop moved to Mars.", null);
    store.releaseRunLease(lease);
    store.db.prepare("UPDATE messages SET at=? WHERE id=(SELECT origin_message_id FROM runs WHERE id=?)").run(at, run.id);
    return run.id;
  }
  const recent = chat();
  const current = seed(recent, "The workshop moved to Lyon.", "2025-02-01T10:00:00.000Z");
  seed(recent, "The workshop has a kiln.", "2025-03-01T10:00:00.000Z");
  const old = seed(chat(), "The studio is in Nice.", "2025-01-01T10:00:00.000Z");
  seed(chat(), "My workshop password is private.", "2025-05-01T10:00:00.000Z");
  seed(chat(store.createBot("Other", "Assist.")), "My studio is in Oslo.", "2025-05-02T10:00:00.000Z");
  return { bot, conversation: chat(), old, current };
}
test("default private chat keeps session search without a separate synthesis tool", { timeout: 45_000 }, async t => {
  let data, tools;
  const { client } = await nativeProduct(t, body => {
    tools = body.tools.map(tool => tool.function.name);
    return answer("Done");
  }, { configure({ database }) {
    const store = new Store(database);
    try { data = history(store); } finally { store.close(); }
  } });
  const run = await client.sendMessage(data.conversation.id, "Where did the workshop move?", randomUUID());
  const done = await client.waitForRun(run.id, undefined, t.signal);
  assert.equal(done.output, "Done");
  assert.ok(tools.includes("search_sessions"));
  assert.ok(tools.includes("read_session_turn"));
  assert.ok(!tools.includes("consolidate_sessions"));
  assert.ok(!tools.includes("search_bot_memory"));
  assert.ok(!tools.includes("read_bot_memory"));
});
