import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Sqlite } from "../../packages/persistence/dist/database.js";
import { Store } from "../../packages/persistence/dist/store.js";
import { seedEmptyRelease } from "../support/release-db.mjs";

function database(t) {
  const dir = mkdtempSync(join(tmpdir(), "hyperbot-demand-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return join(dir, "store.db");
}

function count(db) {
  return db.get("SELECT count(*) AS n FROM pragma_table_list WHERE schema='main' AND type='table' AND name NOT GLOB 'sqlite_*'").n;
}

test("idle recovery and polling leave the core alone, first use installs durable feature state", t => {
  const path = database(t);
  const s = new Store(path);
  const bot = s.createBot("Test", "Help.");
  try {
    s.interruptStaleRuns();
    assert.deepEqual(s.schedules.due(Date.now()), []);
    assert.equal(s.claimMemoryCapture(), undefined);
    assert.equal(s.hasMemories(bot.id), false);
    assert.deepEqual(s.recallCandidates(bot.id, "oranges", 5), []);
    assert.equal(count(s.db), 25);
    for (const name of ["schedules", "memories", "webhooks", "connector_triggers", "memory_capture_jobs"])
      assert.equal(s.db.hasTable(name), false);
    s.addMemory(bot.id, "Remember oranges");
    assert.equal(s.searchMemories(bot.id, "oranges").length, 1);
    assert.equal(s.hasMemories(bot.id), true);
    assert.equal(s.recallCandidates(bot.id, "oranges", 5).length, 1);
    assert.equal(s.db.hasTable("memory_fts"), true);
    assert.equal(count(s.db), 28);
  } finally { s.close(); }
  const reopened = new Store(path);
  try {
    assert.equal(count(reopened.db), 28);
    assert.equal(reopened.searchMemories(bot.id, "oranges").length, 1);
    assert.deepEqual(reopened.schedules.list("local-owner", true), []);
    assert.equal(reopened.db.hasTable("schedule_occurrences"), true);
    assert.equal(reopened.db.hasTable("webhooks"), false);
    assert.deepEqual(reopened.db.all("PRAGMA foreign_key_check"), []);
  } finally { reopened.close(); }
});

test("a single pending turn respects local filtering, held leases and request replay", t => {
  const store = new Store(database(t));
  try {
    const bot = store.createBot("Test", "Help.");
    const conversation = store.createConversation(bot.id, "local-owner");
    const enqueue = key => store.enqueue(bot.id, conversation.id, "Hello", key).run;
    const first = enqueue("first");
    assert.equal(store.claim(undefined, true), undefined);
    const lease = store.claim();
    assert.equal(lease.id, first.id);
    store.finish(first.id, "succeeded", "Done", null);
    assert.deepEqual(enqueue("first"), store.getRun(first.id));
    const second = enqueue("second");
    assert.equal(store.claim(), undefined);
    store.releaseRunLease(lease);
    assert.equal(store.claim().id, second.id);
    assert.equal(store.db.hasTable("artifact_uploads"), false);
  } finally { store.close(); }
});

test("failed compilation and rollback leave no partial feature, stale statements or replayed writes", t => {
  const path = database(t);
  const s = new Store(path);
  const db = s.db;
  try {
    assert.throws(() => db.prepare("SELECT * FROM webhooks, schedules, missing"), /no such table: missing/);
    assert.equal(count(db), 25);
    const query = "SELECT 1 FROM schedules, webhooks";
    assert.throws(() => db.transaction(() => {
      assert.deepEqual(db.all(query), []);
      assert.equal(count(db), 35);
      throw new Error("abort");
    }), /abort/);
    assert.equal(count(db), 25);
    assert.deepEqual(db.all(query), []);
    assert.throws(() => db.exec("INSERT INTO workspaces VALUES ('once','Once'); SELECT * FROM memories"), /no such table/);
    assert.equal(db.get("SELECT name FROM workspaces WHERE id='once'").name, "Once");
    assert.equal(count(db), 35);
  } finally { s.close(); }
  const snapshot = new Sqlite(path, { readOnly: true });
  try {
    assert.throws(() => snapshot.prepare("SELECT * FROM memories"), /no such table/);
    assert.equal(count(snapshot), 35);
  } finally { snapshot.close(); }
});

test("v101 receipt migration rolls back all four tables together and preserves first confirmation times", t => {
  const path = database(t);
  seedEmptyRelease(path);
  const old = new Sqlite(path);
  try {
    old.exec(`INSERT INTO bots(id,name,instructions) VALUES('b','Bot','Help.');
      INSERT INTO connector_accounts(id,owner_id,toolkit,auth_config_id,remote_account_id,status,connected_at)
        VALUES('ca','local-owner','t','auth','remote','revoked','2026');
      INSERT INTO connector_triggers(id,remote_id,connection_id,owner_id,trigger_slug,name,bot_id,instruction,payload_fields,enabled)
        VALUES ('tr','rem','ca','local-owner','t','Test','b','Help.','[]',0);
      INSERT INTO connector_revocation_receipts VALUES ('ca','first');
      INSERT INTO connector_trigger_disable_receipts VALUES ('tr','second');
      INSERT INTO connector_trigger_rebindings VALUES ('tr',123);
      CREATE TRIGGER abort_copy BEFORE UPDATE OF rebound_at ON connector_triggers BEGIN SELECT RAISE(ABORT,'stop copy'); END;`);
  } finally { old.close(); }
  assert.throws(() => new Store(path), /stop copy/);
  const failed = new Sqlite(path);
  try {
    assert.equal(failed.get("PRAGMA user_version").user_version, 101);
    assert.equal(count(failed), 90);
    assert.equal(failed.get("SELECT confirmed_at FROM connector_revocation_receipts").confirmed_at, "first");
    assert.equal(failed.get("SELECT 1 FROM pragma_table_info('artifacts') WHERE name='sha256'"), undefined);
    failed.exec("DROP TRIGGER abort_copy");
  } finally { failed.close(); }
  const s = new Store(path);
  try {
    assert.equal(count(s.db), 86);
    s.connections.confirmRemoteRevocation("ca");
    s.connectorTriggers.confirmRemoteDisable("tr");
    assert.equal(s.db.get("SELECT revocation_confirmed_at FROM connector_accounts").revocation_confirmed_at, "first");
    const rule = s.db.get("SELECT disable_confirmed_at, rebound_at FROM connector_triggers");
    assert.equal(rule.disable_confirmed_at, "second");
    assert.equal(rule.rebound_at, 123);
    assert.deepEqual(s.db.all("PRAGMA foreign_key_check"), []);
    assert.equal(s.db.get("PRAGMA integrity_check").integrity_check, "ok");
  } finally { s.close(); }
});
