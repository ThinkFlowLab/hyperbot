import assert from "node:assert/strict";
import test from "node:test";
import { KeywordMemories, RecentTurns } from "../../packages/core/dist/index.js";
import { createApi } from "../../packages/http/dist/api.js";
import { FeatureSwitches } from "../../packages/persistence/dist/features.js";
import { Store } from "../../packages/persistence/dist/store.js";
import { HyperbotClient } from "../../packages/sdk/dist/index.js";

async function setup(t, disabled = "") {
  const store = new Store(":memory:", new FeatureSwitches(disabled));
  const token = "memory-import-private-owner";
  const app = createApi({ store, token, runtime: {}, logger: false, memories: store,
    compressor: new RecentTurns(), retriever: new KeywordMemories() });
  t.after(() => app.close());
  const base = await app.listen({ host: "127.0.0.1", port: 0 });
  const owner = new HyperbotClient(base, token);
  const { id } = await owner.createBot("Archive", "Read notes.");
  return { owner, id, store, base };
}

test("owner imports exports once, with new provenance and complete local revisions", async t => {
  const { owner, id, store } = await setup(t);
  const other = await owner.createBot("Notes", "Keep notes.");
  const settings = { tags: ["travel", "交通"], visibility: "shared", pinned: true };
  const old = await owner.addMemory(other.id, "Use Ｔrains", settings);
  const rows = await owner.exportMemories(other.id);
  const { imported, duplicates } = await owner.importMemories(id, [...rows, { text: "use  trains" }]);
  assert.deepEqual(duplicates, [1]);
  const [note] = imported;
  assert.notEqual(note.id, old.id);
  assert.deepEqual([note.text, note.tags, note.visibility, note.pinned], [old.text, settings.tags, "shared", true]);
  assert.equal(note.createdFrom.kind, "manual");
  assert.ok(note.createdFrom.userId);
  assert.deepEqual(await owner.importMemories(id, rows), { imported: [], duplicates: [0] });
  for (let i = 0; i < 501; i++) store.addMemory(id, "note " + i);
  assert.deepEqual((await owner.importMemories(id, rows)).duplicates, [0]);
  await owner.updateMemory(id, note.id, { pinned: false });
  await owner.deleteMemory(id, note.id, 2);
  assert.deepEqual((await owner.memoryHistory(id, note.id)).map(r => r.operation), ["created", "updated", "deleted"]);
  assert.equal((await owner.importMemories(id, rows)).imported.length, 1);
});

test("reject invalid batches before writing and roll back a mid-batch storage failure", async t => {
  const { owner, id, store, base } = await setup(t);
  const reader = await owner.createUser("Reader");
  const app = await owner.createApplication("Reader app", ["bots"]);
  const peer = new HyperbotClient(base, await owner.issueAppCredential(app.id, reader.id));
  const valid = { text: "Draft" };
  await assert.rejects(peer.importMemories(id, [valid]), { status: 404, code: "bot_not_found" });
  for (const bad of [null, [], [null], Array(101).fill(valid), [valid, { text: "x".repeat(1001) }],
    [valid, { text: " " }], [{ ...valid, tags: [42] }], [{ ...valid, groupId: "foreign" }],
    [{ ...valid, visibility: "public" }], [{ ...valid, expiresAt: "2099-01-01" }], [{ ...valid, sourceRunId: "fake" }]]) {
    await assert.rejects(owner.importMemories(id, bad), { status: 400, code: "invalid_memory" });
  }
  assert.deepEqual(await owner.listMemories(id), []);
  store.db.exec("CREATE TRIGGER stop_import BEFORE INSERT ON memories WHEN NEW.text='stop' BEGIN SELECT RAISE(ABORT,'stop'); END");
  await assert.rejects(owner.importMemories(id, [valid, { text: "stop" }]), { status: 500 });
  assert.deepEqual(await owner.listMemories(id), []);
  const result = await owner.importMemories(id, Array.from({ length: 100 }, (_, i) => ({ text: String(i) })));
  assert.equal(result.imported.length, 100);
  assert.equal(result.imported[0].visibility, "private");
  store.importMemories = undefined;
  await assert.rejects(owner.importMemories(id, [valid]), { status: 501, code: "memory_import_unavailable" });
});

test("a host without Bot memory cannot import", async t => {
  const { owner, id } = await setup(t, "bot-memory");
  await assert.rejects(owner.importMemories(id, [{ text: "note" }]), { status: 503, code: "capability_unavailable" });
});
