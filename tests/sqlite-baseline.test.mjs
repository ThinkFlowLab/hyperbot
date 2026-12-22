import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { Store } from "../packages/persistence/dist/store.js";
import { seedReleaseDatabase } from "./support/release-db.mjs";

function directory(t) {
  const dir = mkdtempSync(join(tmpdir(), "hyperbot-baseline-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("fresh and v0.0.1 databases converge and reopening v79 leaves the schema unchanged", t => {
  const dir = directory(t);
  const path = join(dir, "upgrade.sqlite");
  seedReleaseDatabase(path);
  function open(filename) {
    new Store(filename).close();
    const db = new DatabaseSync(filename, { readOnly: true });
    try {
      assert.equal(db.prepare("PRAGMA user_version").get().user_version, 79);
      assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
      return { schema: db.prepare("SELECT type, name, tbl_name, sql FROM sqlite_schema ORDER BY type, name").all(),
        revision: db.prepare("PRAGMA schema_version").get().schema_version };
    } finally { db.close(); }
  }
  const upgraded = open(path);
  assert.deepEqual(upgraded.schema, open(join(dir, "fresh.sqlite")).schema);
  assert.deepEqual(open(path), upgraded);
});

test("unsupported SQLite versions fail before migration", t => {
  const path = join(directory(t), "unsupported.sqlite");
  for (const version of [-1, ...Array.from({ length: 68 }, (_, i) => i + 1), 80]) {
    const db = new DatabaseSync(path);
    db.exec(`PRAGMA user_version = ${version}`);
    db.close();
    const suffix = version > 0 && version < 69 ? ` ${version}. Upgrades are supported from v0.0.1 onward.` : "";
    assert.throws(() => new Store(path), { message: "Unsupported Hyperbot database version" + suffix });
  }
});

test("history opt-out survives restart without turning off saved notes", t => {
  const path = join(directory(t), "history.sqlite");
  const store = new Store(path);
  const bot = store.createBot("Guide", "Assist.");
  store.setHistorySearch(bot.id, false);
  store.close();
  const reopened = new Store(path);
  t.after(() => reopened.close());
  assert.equal(reopened.historySearchEnabled(bot.id), false);
  assert.equal(reopened.memoryEnabled(bot.id), true);
});
