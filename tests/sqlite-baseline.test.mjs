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

test("fresh and v0.0.1 databases converge and reopening v80 leaves the schema unchanged", t => {
  const dir = directory(t);
  const path = join(dir, "upgrade.sqlite");
  seedReleaseDatabase(path);
  const old = new DatabaseSync(path);
  old.exec(`INSERT INTO tool_calls (id, run_id, continuation, interrupt_id, model_call_id, name, version, parameters, status, attempt)
    VALUES ('legacy', 'legacy-run', 'pause', 'approval', 'call', 'write_once', '1', '{}', 'complete', 0);
    INSERT INTO action_requests(id, kind, status, expires_at) VALUES ('legacy', 'approval', 'approved', 1);
    INSERT INTO tool_result_images VALUES ('legacy', 'hash', 'preview');`);
  old.close();
  function open(filename) {
    new Store(filename).close();
    const db = new DatabaseSync(filename, { readOnly: true });
    try {
      assert.equal(db.prepare("PRAGMA user_version").get().user_version, 80);
      assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
      if (filename === path) assert.equal(db.prepare(`SELECT data FROM tool_result_images i
        JOIN action_requests a ON i.call_id = a.id WHERE a.status = 'approved'`).get().data, "preview");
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
  for (const version of [-1, ...Array.from({ length: 68 }, (_, i) => i + 1), 81]) {
    const db = new DatabaseSync(path);
    db.exec(`PRAGMA user_version = ${version}`);
    db.close();
    const suffix = version > 0 && version < 69 ? ` ${version}. Upgrades are supported from v0.0.1 onward.` : "";
    assert.throws(() => new Store(path), { message: "Unsupported Hyperbot database version" + suffix });
  }
});
