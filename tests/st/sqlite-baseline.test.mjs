import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { optional } from "../../packages/persistence/dist/sqlite-schema.js";
import { Store } from "../../packages/persistence/dist/store.js";
import { seedEmptyRelease, seedReleaseDatabase } from "../support/release-db.mjs";

function directory(t) {
  const dir = mkdtempSync(join(tmpdir(), "hyperbot-baseline-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("fresh and v0.0.1 databases converge and reopening v104 leaves the schema unchanged", t => {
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
    const store = new Store(filename);
    try {
      for (const table of optional.keys()) store.db.prepare(`SELECT 1 FROM ${table} LIMIT 0`);
    } finally { store.close(); }
    const db = new DatabaseSync(filename, { readOnly: true });
    try {
      assert.equal(db.prepare("PRAGMA user_version").get().user_version, 104);
      assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
      if (filename === path) assert.equal(db.prepare("SELECT rowid FROM chat_fts WHERE chat_fts MATCH 'hello'").get().rowid, 1);
      if (filename === path) assert.equal(db.prepare(`SELECT data FROM tool_result_images i
        JOIN action_requests a ON i.call_id = a.id WHERE a.status = 'approved'`).get().data, "preview");
      if (filename === path) assert.equal(db.prepare(`SELECT sha256 FROM artifacts WHERE rowid = 7 AND media_type = 'application/octet-stream'`).get().sha256, "saved-digest");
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
  for (const version of [-1, ...Array.from({ length: 68 }, (_, i) => i + 1), 105]) {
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

test("v100 capture overrides and renamed group settings survive consolidation and restart", t => {
  const path = join(directory(t), "settings.sqlite");
  seedEmptyRelease(path);
  const initial = new Store(path);
  assert.equal(initial.db.get("PRAGMA cache_size").cache_size, process.platform === "linux" ? -12288 : -16000);
  const optIn = initial.createBot("In", "").id;
  const optOut = initial.createBot("Out", "").id;
  const inherited = initial.createBot("Default", "").id;
  const owner = "local-owner";
  const room = initial.groups.create("Renamed", owner).id;
  const other = initial.groups.create("Default", owner).id;
  initial.close();

  const old = new DatabaseSync(path);
  try {
    old.exec(`
      ALTER TABLE bot_memory_policy DROP COLUMN capture_override;
      ALTER TABLE groups DROP COLUMN original_name;
      ALTER TABLE groups DROP COLUMN learning_enabled;
      ALTER TABLE groups DROP COLUMN resume_after;
      ALTER TABLE groups DROP COLUMN mentions_only;
      CREATE TABLE bot_memory_capture(bot_id TEXT PRIMARY KEY REFERENCES bots(id)) STRICT;
      CREATE TABLE bot_capture_exclusions(bot_id TEXT PRIMARY KEY REFERENCES bots(id)) STRICT;
      CREATE TABLE group_settings(group_id TEXT PRIMARY KEY REFERENCES groups(id), original_name TEXT,
        learning_enabled INTEGER, resume_after INTEGER, mentions_only INTEGER) STRICT;
      PRAGMA user_version = 100;
    `);
    old.prepare("INSERT INTO bot_memory_policy VALUES (?, 1, 1, 17, 29)").run(optIn);
    old.prepare("INSERT INTO bot_memory_capture VALUES (?), (?)").run(optIn, optOut);
    old.prepare("INSERT INTO bot_capture_exclusions VALUES (?)").run(optOut);
    old.prepare("INSERT INTO group_settings VALUES (?, 'Original', 0, 53, 1)").run(room);
    old.exec(`CREATE TRIGGER stop_upgrade BEFORE UPDATE ON groups BEGIN
      SELECT RAISE(ABORT, 'migration interrupted');
    END`);
  } finally { old.close(); }

  assert.throws(() => new Store(path), /migration interrupted/);
  const retry = new DatabaseSync(path);
  try {
    assert.equal(retry.prepare("PRAGMA user_version").get().user_version, 100);
    assert.equal(retry.prepare("SELECT count(*) AS n FROM bot_capture_exclusions").get().n, 1);
    assert.equal(retry.prepare("SELECT count(*) AS n FROM pragma_table_info('bot_memory_policy') WHERE name = 'capture_override'").get().n, 0);
    retry.exec("DROP TRIGGER stop_upgrade");
  } finally { retry.close(); }

  for (let i = 0; i < 2; i++) {
    const store = new Store(path);
    try {
      store.configureMemoryCapture({ id: "capture", version: "1" }, true);
      assert.deepEqual(store.db.all("PRAGMA foreign_key_check"), []);
      assert.equal(store.db.get("PRAGMA integrity_check").integrity_check, "ok");
      assert.equal(store.db.get(`SELECT count(*) AS n FROM sqlite_schema WHERE name IN
        ('bot_memory_capture', 'bot_capture_exclusions', 'group_settings')`).n, 0);
      assert.equal(store.memoryCaptureEnabled(optOut, null, true), false);
      assert.equal(store.memoryCaptureEnabled(inherited, null, true), false);
      assert.equal(store.memoryCaptureEnabled(optIn, null, true), false);
      assert.deepEqual(Object.values(store.db.get(`SELECT paused, personal, capture_after, capture_after_event,
        capture_override FROM bot_memory_policy WHERE bot_id = ?`, optIn)), [1, 1, 17, 29, 1]);
      assert.deepEqual(store.groupSettings(room), {
        id: room, name: "Renamed", ownerId: owner, learningEnabled: false, mentionsOnly: true,
      });
      assert.deepEqual(Object.values(store.db.get("SELECT original_name, resume_after FROM groups WHERE id = ?", room)), ["Original", 53]);
      assert.deepEqual(store.groupSettings(other), { id: other, name: "Default", ownerId: owner, learningEnabled: true });
      if (i) {
        store.setMemoryEnabled(optIn, true);
        assert.equal(store.memoryCaptureEnabled(optIn, null, true), true);
        store.setMemoryCapture(optOut, true);
        assert.equal(store.memoryCaptureEnabled(optOut, null, true), true);
      }
    } finally { store.close(); }
  }
});

test("v100 search projections, dispatch ownership and retry keys survive migration", t => {
  const path = join(directory(t), "derived.sqlite");
  seedReleaseDatabase(path);
  const prior = new Store(path);
  try {
    prior.db.exec(`
      CREATE INDEX runs_by_conversation_origin ON runs(conversation_id, origin_message_id) WHERE origin_message_id IS NOT NULL;
      ALTER TABLE run_leases DROP COLUMN undispatched;
      CREATE TABLE undispatched_run_leases(lease_id TEXT PRIMARY KEY REFERENCES run_leases(id) ON DELETE CASCADE);
      UPDATE runs SET state = 'running' WHERE id = 'legacy-run';
      INSERT INTO run_leases VALUES ('legacy-run','lease','2026-01-01',NULL);
      INSERT INTO undispatched_run_leases VALUES ('lease');
      DROP TABLE run_retries;
      CREATE TABLE handoff_retries(run_id TEXT, request_key TEXT, PRIMARY KEY(run_id,request_key));
      CREATE TABLE automation_retries(run_id TEXT, request_key TEXT, PRIMARY KEY(run_id,request_key));
      INSERT INTO handoff_retries VALUES ('legacy-run','same-key');
      INSERT INTO automation_retries VALUES ('legacy-run','same-key');
      DROP TABLE chat_fts;
      CREATE VIRTUAL TABLE chat_fts USING fts5(body,terms,tools);
      INSERT INTO chat_fts(rowid,body,terms,tools) VALUES(1,'hello','hello','publishedtool');
      DROP TABLE memory_fts;
      CREATE VIRTUAL TABLE memory_fts USING fts5(terms);
      INSERT INTO memory_fts(rowid,terms) VALUES(1,'old note');
      PRAGMA user_version = 100;
    `);
  } finally { prior.close(); }

  const store = new Store(path);
  const claim = { id: "legacy-run", leaseId: "lease" };
  const hits = (db, table, term) => db.all(`SELECT rowid FROM ${table} WHERE ${table} MATCH ?`, term).map(r => r.rowid);
  try {
    assert.equal(store.db.get("SELECT 1 FROM sqlite_schema WHERE name = 'runs_by_conversation_origin'"), undefined);
    assert.deepEqual(hits(store.db, "chat_fts", "publishedtool"), [1]);
    assert.deepEqual(hits(store.db, "memory_fts", "old"), [1]);
    assert.deepEqual(store.db.all("SELECT name FROM sqlite_schema WHERE name IN ('chat_fts_content','memory_fts_content')"), []);
    assert.deepEqual(store.db.all("SELECT kind FROM run_retries WHERE request_key = 'same-key' ORDER BY kind")
      .map(r => r.kind), ["automation", "handoff"]);
    assert.throws(() => store.db.run("INSERT INTO run_retries VALUES ('legacy-run','handoff','same-key')"), /UNIQUE/);
    assert.throws(() => store.beginRunDispatch({ ...claim, leaseId: "wrong" }), /unstarted lease/);
    store.beginRunDispatch(claim);
    store.db.exec(`UPDATE messages SET text = 'revised' WHERE sequence = 1;
      UPDATE memories SET text = 'changed' WHERE rowid = 1;`);
    assert.deepEqual(hits(store.db, "chat_fts", "publishedtool"), []);
    assert.deepEqual(hits(store.db, "memory_fts", "old"), []);
  } finally { store.close(); }

  const reopened = new Store(path);
  try {
    assert.throws(() => reopened.beginRunDispatch(claim), /unstarted lease/);
    assert.deepEqual(hits(reopened.db, "chat_fts", "revised"), [1]);
    assert.deepEqual(hits(reopened.db, "memory_fts", "changed"), [1]);
    reopened.db.exec("UPDATE memories SET deleted_at = '2026-01-01' WHERE rowid = 1");
    assert.deepEqual(hits(reopened.db, "memory_fts", "changed"), []);
    assert.deepEqual(reopened.db.all("PRAGMA foreign_key_check"), []);
  } finally { reopened.close(); }
});

test("revoking capture removes only the pending jobs in the affected scope", t => {
  const store = new Store(":memory:");
  t.after(() => store.close());
  store.configureMemoryCapture({ id: "capture", version: "1" }, true);
  const owner = "local-owner";
  const one = store.createBot("One", "").id;
  const two = store.createBot("Two", "").id;
  const room = store.groups.create("Team", owner).id;
  store.db.exec("INSERT INTO applications(id, name, scopes) VALUES ('app', 'App', '[]')");
  function queue(id, bot, group = null, app = null) {
    store.db.run(`INSERT INTO runs(id, bot_id, input, state, request_key, group_id, application_id)
      VALUES (?, ?, 'input', 'succeeded', ?, ?, ?)`, id, bot, id, group, app);
    store.db.run("INSERT INTO memory_capture_jobs(run_id, implementation, available_at) VALUES (?, 'capture', 1)", id);
  }
  const pending = () => store.db.all("SELECT run_id FROM memory_capture_jobs ORDER BY run_id").map(row => row.run_id);
  queue("a", one);
  queue("b", two, room);
  queue("c", two);
  queue("d", two, null, "app");
  store.setMemoryCapture(one, false);
  assert.deepEqual(pending(), ["b", "c", "d"]);
  store.updateGroupSettings(room, owner, { learningEnabled: false });
  assert.deepEqual(pending(), ["c", "d"]);
  store.updateOwnerMemory(owner, { capture: false });
  assert.deepEqual(pending(), ["d"]);
  store.updateOwnerMemory(owner, { capture: false }, "app");
  assert.deepEqual(pending(), []);
});
