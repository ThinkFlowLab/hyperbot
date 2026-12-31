import assert from "node:assert/strict";
import test from "node:test";
import { KeywordMemories, RecentTurns } from "../../packages/core/dist/index.js";
import { createApi } from "../../packages/http/dist/api.js";
import { Store } from "../../packages/persistence/dist/store.js";
import { HyperbotClient } from "../../packages/sdk/dist/index.js";

test("only the owner can create temporary notes and deadlines cannot be silently dropped", async t => {
  const store = new Store(":memory:");
  const token = "temporary-private-note-owner";
  const app = createApi({ store, token, runtime: {}, memories: store, compressor: new RecentTurns(), retriever: new KeywordMemories() });
  t.after(() => app.close());
  const base = await app.listen({ host: "127.0.0.1", port: 0 });
  const owner = new HyperbotClient(base, token);
  const { id } = await owner.createBot("Review", "Review drafts");
  const user = await owner.createUser("Reader");
  const application = await owner.createApplication("Reader app", ["bots"]);
  const reader = new HyperbotClient(base, await owner.issueAppCredential(application.id, user.id));
  const expiresAt = "2030-01-01T00:00:00.000Z";
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse(expiresAt) - 1 });
  await assert.rejects(reader.addExpiringMemory(id, "Other", expiresAt), { status: 404, code: "bot_not_found" });
  const invalid = { status: 400, code: "invalid_memory" };
  for (const bad of [null, undefined, 12, "2030-01-01", "2030-02-30T00:00:00.000Z", new Date().toISOString()]) {
    await assert.rejects(owner.addExpiringMemory(id, "Invalid", bad), invalid);
  }
  await assert.rejects(owner.addExpiringMemory(id, " ", expiresAt), invalid);
  await assert.rejects(owner.addMemory(id, "No downgrade", { expiresAt }), invalid);
  assert.deepEqual(await owner.listMemories(id), []);

  const note = await owner.addExpiringMemory(id, "Kestrel", expiresAt);
  assert.equal(note.expiresAt, expiresAt);
  assert.equal(note.visibility, "private");
  assert.equal(note.createdFrom.kind, "manual");
  assert.ok(note.createdFrom.userId);
  await assert.rejects(owner.updateMemory(id, note.id, { text: "Override", expiresAt: null }), invalid);
  const edit = await owner.updateMemory(id, note.id, { pinned: true, expectedVersion: 1 });
  assert.equal(edit.expiresAt, expiresAt);
  assert.deepEqual(await owner.exportMemories(id), [edit]);
  t.mock.timers.tick(1);
  assert.deepEqual(await owner.exportMemories(id), []);
  await assert.rejects(owner.updateMemory(id, note.id, { text: "Revive" }), { status: 404 });
  assert.equal(store.addExpiringMemory(id, "Expired", expiresAt), "invalid");
  await owner.deleteMemory(id, note.id, edit.version);
  assert.equal((await owner.memoryHistory(id, note.id)).at(-1).operation, "deleted");

  store.addExpiringMemory = undefined;
  await assert.rejects(owner.addExpiringMemory(id, "Unsupported", "2031-01-01T00:00:00.000Z"),
    { status: 501, code: "memory_expiry_unavailable" });
  assert.deepEqual(await owner.listMemories(id), []);
});
