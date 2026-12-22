import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { createApi } from "../packages/http/dist/api.js";
import { Store } from "../packages/persistence/dist/store.js";
import { KeywordMemories, RecentTurns } from "../packages/core/dist/index.js";
import { HyperbotClient } from "../packages/sdk/dist/index.js";

test("owner memory is explicit, revocable and restricted to private Bots", async t => {
  const token = randomUUID();
  const store = new Store(":memory:");
  const inputs = [];
  const app = createApi({ store, token, compressor: new RecentTurns(), memories: store, logger: false,
    retriever: new KeywordMemories(),
    memoryCapture: { id: "capture", version: "1", async extract() { return []; } },
    runtime: { async execute(request) {
      inputs.push(request.memories);
      return { protocol: 1, runId: request.runId, output: "OK" };
    } },
  });
  t.after(() => app.close());
  const client = new HyperbotClient(await app.listen({ host: "127.0.0.1", port: 0 }), token);
  const a = await client.createBot("A", "Assist.");
  const b = await client.createBot("B", "Assist.");
  async function ask(bot) {
    const chat = await client.createConversation(bot.id);
    const run = await client.sendMessage(chat.id, "Check my preferences", randomUUID());
    assert.equal((await client.waitForRun(run.id, undefined, AbortSignal.timeout(5000))).state, "succeeded");
    return inputs.pop();
  }
  assert.deepEqual(await client.ownerMemory(), { capture: null, preference: "" });
  assert.deepEqual(await ask(b), []);
  await assert.rejects(client.updateOwnerMemory({ preference: "x".repeat(1001) }), { status: 400 });
  const options = { personalCapture: true, idempotencyKey: randomUUID() };
  const initial = await client.createBot("Private", "Assist.", options);
  assert.deepEqual(await client.memoryCapture(initial.id), { enabled: true });
  assert.equal(store.memoryCaptureEnabled(initial.id, null, true), false);
  await client.setMemoryCapture(initial.id, false);
  assert.equal((await client.createBot("Private", "Assist.", options)).id, initial.id);
  assert.deepEqual(await client.memoryCapture(initial.id), { enabled: false });
  await assert.rejects(client.createBot("Private", "Assist.", { ...options, personalCapture: false }), { status: 409 });
  const fresh = await client.createBot("New", "Assist.", { personalCapture: true });
  const excluded = await client.createBot("Excluded", "Assist.", { personalCapture: false });
  assert.deepEqual(await client.memoryCapture(fresh.id), { enabled: true });
  await client.setHistorySearch(a.id, false);
  assert.deepEqual(await client.historySearch(a.id), { enabled: false, available: true });
  assert.equal((await client.historySearch(b.id)).enabled, true);
  assert.equal((await client.memoryUse(a.id)).enabled, true);
  await assert.rejects(client.setHistorySearch(a.id, "false"), { status: 400 });
  await assert.rejects(client.setHistorySearch(randomUUID(), true), { status: 404 });
  await client.updateOwnerMemory({ capture: true });
  await client.updateOwnerMemory({ capture: null });
  assert.equal((await client.ownerMemory()).capture, null);
  assert.equal((await client.memoryCapture(b.id)).enabled, false);
  assert.equal((await client.memoryCapture(fresh.id)).enabled, true);
  await client.updateOwnerMemory({ capture: false });
  assert.deepEqual(await client.memoryCapture(fresh.id), { enabled: false });
  const preference = "Use metric units.";
  await client.updateOwnerMemory({ preference, capture: true });
  for (const bot of [a, b]) {
    assert.deepEqual(await ask(bot), [preference]);
    assert.deepEqual(await client.memoryCapture(bot.id), { enabled: true });
  }
  await client.updateOwnerMemory({ preferenceBotIds: [a.id] });
  assert.deepEqual(await ask(a), [preference]);
  assert.deepEqual(await ask(b), []);
  await assert.rejects(client.updateOwnerMemory({ preferenceBotIds: [randomUUID()] }), { status: 400 });
  await client.updateOwnerMemory({ preferenceBotIds: [] });
  assert.deepEqual(await ask(a), []);
  await client.updateOwnerMemory({ preferenceBotIds: null });
  assert.deepEqual(await ask(b), [preference]);
  await client.setMemoryUse(a.id, false);
  assert.deepEqual(await client.memoryUse(a.id), { enabled: false });
  assert.deepEqual(await ask(a), []);
  assert.deepEqual(await ask(b), [preference]);
  assert.deepEqual(await client.memoryCapture(a.id), { enabled: false });
  await client.setMemoryUse(a.id, true);
  assert.deepEqual(await ask(a), [preference]);
  await client.setMemoryCapture(a.id, false);
  await client.updateOwnerMemory({ capture: false });
  assert.deepEqual(await client.memoryCapture(b.id), { enabled: false });
  await client.updateOwnerMemory({ capture: true });
  assert.deepEqual(await client.memoryCapture(a.id), { enabled: false });
  const room = await client.createGroup("Group");
  await client.addGroupMember(room.id, "bot", fresh.id);
  assert.deepEqual(await client.memoryCapture(fresh.id), { enabled: false });
  assert.deepEqual(await client.memoryCapture(excluded.id), { enabled: false });
  await client.addGroupMember(room.id, "bot", b.id);
  assert.deepEqual(await ask(b), []);
  assert.deepEqual(await client.memoryCapture(b.id), { enabled: false });
  await client.updateOwnerMemory({ preference: "" });
  assert.deepEqual(await ask(a), []);
});
