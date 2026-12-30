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

test("fresh and v0.0.1 databases converge and reopening v100 leaves the schema unchanged", t => {
  const dir = directory(t);
  const path = join(dir, "upgrade.sqlite");
  seedReleaseDatabase(path);
  const old = new DatabaseSync(path);
  old.exec(`INSERT INTO tool_calls (id, run_id, continuation, interrupt_id, model_call_id, name, version, parameters, status, attempt)
    VALUES ('legacy', 'legacy-run', 'pause', 'approval', 'call', 'write_once', '1', '{}', 'complete', 0);
    INSERT INTO action_requests(id, kind, status, expires_at) VALUES ('legacy', 'approval', 'approved', 1);
    INSERT INTO tool_result_images VALUES ('legacy', 'hash', 'preview');
    INSERT INTO artifacts(rowid, id, run_id, name, media_type, size, created_at)
      VALUES (7, 'prior', 'legacy-run', 'prior.svg', 'application/octet-stream', 42, '2026-01-01');
    INSERT INTO artifact_digests VALUES ('prior', 'saved-digest');`);
  old.close();
  function open(filename) {
    new Store(filename).close();
    const db = new DatabaseSync(filename, { readOnly: true });
    try {
      assert.equal(db.prepare("PRAGMA user_version").get().user_version, 100);
      assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
      if (filename === path) assert.equal(db.prepare("SELECT rowid FROM chat_fts WHERE chat_fts MATCH 'hello'").get().rowid, 1);
      if (filename === path) assert.equal(db.prepare(`SELECT data FROM tool_result_images i
        JOIN action_requests a ON i.call_id = a.id WHERE a.status = 'approved'`).get().data, "preview");
      if (filename === path) assert.equal(db.prepare(`SELECT sha256 FROM artifacts a JOIN artifact_digests d
        ON a.id = d.artifact_id WHERE a.rowid = 7 AND a.media_type = 'application/octet-stream'`).get().sha256, "saved-digest");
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
  for (const version of [-1, ...Array.from({ length: 68 }, (_, i) => i + 1), 101]) {
    const db = new DatabaseSync(path);
    db.exec(`PRAGMA user_version = ${version}`);
    db.close();
    const suffix = version > 0 && version < 69 ? ` ${version}. Upgrades are supported from v0.0.1 onward.` : "";
    assert.throws(() => new Store(path), { message: "Unsupported Hyperbot database version" + suffix });
  }
});

test("v80 specialist upgrade links siblings, preserves live waits and attributes only same-attempt receipts", t => {
  const path = join(directory(t), "specialists.sqlite");
  seedReleaseDatabase(path);
  new Store(path).close();
  const prior = new DatabaseSync(path);
  try {
    prior.exec(`DROP INDEX runs_by_coordinator;
      DROP INDEX runs_by_parent;
      CREATE UNIQUE INDEX runs_by_parent ON runs(parent_run_id) WHERE parent_run_id IS NOT NULL;
      PRAGMA user_version = 80;
      INSERT INTO runs(id, bot_id, input, state, request_key) VALUES
        ('a', 'legacy-bot', 'first', 'succeeded', 'a'), ('b', 'legacy-bot', 'second', 'running', 'b');
      INSERT INTO subagent_tasks(child_id,root_id,attempt,name,mode,role,wait_call) VALUES
        ('a','legacy-run',0,'first','spawn','review',NULL), ('b','legacy-run',0,'second','fork','research','live');
      INSERT INTO tool_calls(id,run_id,continuation,interrupt_id,model_call_id,name,version,parameters,status,attempt,content) VALUES
        ('done','legacy-run','p','1','1','wait_agent','1','{}','complete',0,'{"id":"a"}'),
        ('live','legacy-run','p','2','2','wait_agent','1','{}','executing',0,NULL),
        ('wrong','legacy-run','p','3','3','wait_agent','1','{}','complete',1,'{"id":"a"}');`);
  } finally { prior.close(); }
  new Store(path).close();
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    const rows = db.prepare(`SELECT r.parent_run_id, s.wait_call FROM subagent_tasks s
      JOIN runs r ON r.id = s.child_id ORDER BY r.id`).all();
    assert.deepEqual(rows.map(row => Object.values(row)), [["legacy-run", "done"], ["legacy-run", "live"]]);
    assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
  } finally { db.close(); }
});

test("replaying the v80 status upgrade preserves newer connector receipts", t => {
  const path = join(directory(t), "connector-replay.sqlite");
  seedReleaseDatabase(path);
  new Store(path).close();
  const prior = new DatabaseSync(path);
  try {
    prior.exec(`INSERT INTO tool_calls (id, run_id, continuation, interrupt_id, model_call_id,
        name, version, parameters, status, attempt, connector_source)
      VALUES ('receipt','legacy-run','p','1','1','read_gmail_tool','1','{}','complete',0,'hyperbot');
      PRAGMA user_version = 79;`);
  } finally { prior.close(); }
  new Store(path).close();
  const upgraded = new DatabaseSync(path, { readOnly: true });
  try {
    assert.equal(upgraded.prepare("SELECT connector_source FROM tool_calls WHERE id = 'receipt'").get().connector_source, "hyperbot");
    assert.deepEqual(upgraded.prepare("PRAGMA foreign_key_check").all(), []);
  } finally { upgraded.close(); }
});
