import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { SqliteMemories } from "../../packages/memory-sqlite/dist/index.js";
import { createBackup, restoreBackup } from "../../packages/persistence/dist/backup.js";
import { Sqlite } from "../../packages/persistence/dist/database.js";
import { Store } from "../../packages/persistence/dist/store.js";
import { testDirectory } from "../support/process.mjs";

test("backup preserves memory deadlines and refuses a downgrade before import", async t => {
  const root = await testDirectory(t, "memory-backup-");
  await mkdir(join(root, "original"));
  const path = join(root, "original", "state.db");
  const deadline = "2030-01-01T00:00:00.000Z";
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse(deadline) - 1 });
  const source = new Store(path);
  const { id } = source.createBot("Temporary", "Review the draft");
  const note = source.addMemory(id, "Kestrel");
  const keep = source.addMemory(id, "Keep");
  source.close();
  const db = new Sqlite(path);
  db.prepare("UPDATE memories SET expires_at = ? WHERE id = ?").run(deadline, note.id);
  const records = new SqliteMemories(db).exportState();
  db.close();
  assert.equal(records[0].expiresAt, deadline);
  assert(!("expiresAt" in records[1]));

  const bundle = join(root, "backup");
  await createBackup(path, bundle);
  const restored = join(root, "restored", "state.db");
  await restoreBackup(bundle, restored);
  const store = new Store(restored);
  t.after(() => store.close());
  assert.equal(store.findMemories(id, note.id)[0].expiresAt, deadline);
  t.mock.timers.tick(1);
  assert.deepEqual(store.listMemories(id), [keep]);

  const legacy = Object.create(SqliteMemories.prototype);
  legacy.addExpiringMemory = undefined;
  legacy.exportState = () => [];
  legacy.importState = () => assert.fail("import must not run");
  const selection = { memoryStore: { id: "legacy", version: "1", open: () => legacy } };
  await assert.rejects(restoreBackup(bundle, join(root, "legacy", "state.db"), undefined, selection),
    /Target memory storage does not support expiry/);

  const target = new Sqlite(restored);
  t.after(() => target.close());
  target.exec("DELETE FROM memory_revisions; DELETE FROM memories");
  const adapter = new SqliteMemories(target);
  for (const expiresAt of ["2030-02-30T00:00:00.000Z", "2030-01-01", null]) {
    assert.throws(() => adapter.importState([records[1], { ...records[0], expiresAt }]), /Invalid portable/);
    assert.deepEqual(adapter.exportState(), []);
  }
  adapter.importState(records);
  assert.deepEqual(adapter.exportState(), records);
  assert.deepEqual(adapter.listMemories(id), [keep]);
  assert(adapter.deleteMemory(id, note.id));
  assert(!("expiresAt" in adapter.exportState()[0]));
});
