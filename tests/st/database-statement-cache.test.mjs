import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Sqlite } from "../../packages/persistence/dist/database.js";
import { Store } from "../../packages/persistence/dist/store.js";
import { SqliteMemories } from "../../packages/memory-sqlite/dist/index.js";

test("statement cache reuses prepared statements and evicts the least recently used entry at 512", () => {
  const db = new Sqlite(":memory:");
  try {
    const first = db.cached("SELECT 1 AS one");
    assert.equal(db.cached("SELECT 1 AS one"), first);
    assert.equal(db.get("SELECT 1 AS one").one, 1);
    assert.equal(db.statements.size, 1);

    // Fill the cache to its 512-entry bound with distinct statements.
    for (let i = 0; db.statements.size < 512; i++) db.cached(`SELECT ${i} AS n`);
    assert.equal(db.statements.size, 512);
    const oldest = db.statements.keys().next().value;
    const oldestStatement = db.statements.get(oldest);

    // Touching an entry while full keeps it cached and moves it to the recent end.
    assert.equal(db.cached(oldest), oldestStatement);
    assert.equal(db.statements.size, 512);
    assert.notEqual(db.statements.keys().next().value, oldest);

    const evicted = db.statements.keys().next().value;
    db.cached("SELECT 'overflow' AS n");
    assert.equal(db.statements.size, 512);
    assert.equal(db.statements.has(evicted), false);
    assert.equal(db.statements.has(oldest), true);
    assert.equal(db.cached(oldest), oldestStatement);
  } finally {
    db.close();
  }
});

test("statement cache clears on exec and close, and stays correct across transactions", () => {
  const db = new Sqlite(":memory:");
  db.exec("CREATE TABLE items (id INTEGER PRIMARY KEY, value TEXT)");
  const insert = db.cached("INSERT INTO items (value) VALUES (?)");
  assert.ok(db.statements.size > 0);
  db.exec("CREATE INDEX items_value ON items (value)");
  assert.equal(db.statements.size, 0);
  assert.notEqual(db.cached("INSERT INTO items (value) VALUES (?)"), insert);

  db.transaction(() => {
    db.run("INSERT INTO items (value) VALUES (?)", "a");
    db.cached("INSERT INTO items (value) VALUES (?)").run("b");
  });
  assert.deepEqual(db.all("SELECT value FROM items ORDER BY id").map(row => row.value), ["a", "b"]);

  assert.throws(() => db.transaction(() => {
    db.run("INSERT INTO items (value) VALUES (?)", "c");
    // Schema changes inside a transaction clear the cache, including BEGIN/COMMIT/ROLLBACK statements.
    db.exec("CREATE TABLE other (id INTEGER)");
    throw new Error("rollback");
  }), /rollback/);
  assert.deepEqual(db.all("SELECT value FROM items ORDER BY id").map(row => row.value), ["a", "b"]);
  db.transaction(() => db.run("INSERT INTO items (value) VALUES (?)", "d"));
  assert.equal(db.get("SELECT count(*) AS n FROM items").n, 3);

  // A failed statement does not poison the cached statement for later calls.
  assert.throws(() => db.run("INSERT INTO missing (value) VALUES (?)", "x"));
  db.run("INSERT INTO items (value) VALUES (?)", "e");
  assert.equal(db.get("SELECT count(*) AS n FROM items").n, 4);

  db.close();
  assert.equal(db.statements.size, 0);
});

test("early-exit memory iteration leaves later queries and nested iteration usable, with independent sources", async t => {
  const folder = await mkdtemp(join(tmpdir(), "hyperbot-statement-cache-"));
  const store = new Store(join(folder, "store.sqlite"));
  t.after(async () => {
    store.close?.();
    await rm(folder, { recursive: true, force: true });
  });
  const bot = store.createBot("Memory", "Remember.");
  const source = { kind: "conversation", userId: "user-1", runId: "run-1", actionId: null, evidenceIds: ["m1", "m2"],
    fact: { key: "diet", state: "current", effectiveAt: "2026-01-01" } };
  for (let i = 0; i < 6; i++) store.addMemory(bot.id, `Preference number ${i} about tea`, {}, source);

  const memories = new SqliteMemories(store.db);
  const outer = memories.iterateMemories(bot.id)[Symbol.iterator]();
  const first = outer.next().value;
  assert.ok(first);
  // Re-enter the same query while the outer generator is paused, then stop both early.
  const inner = memories.iterateMemories(bot.id)[Symbol.iterator]();
  assert.equal(inner.next().value.id, first.id);
  inner.return();
  // recallCandidates stops iterating once it has enough recent notes, then runs more queries.
  const recalled = store.recallCandidates(bot.id, "tea", 2);
  assert.equal(recalled.length >= 2, true);
  assert.equal(memories.listMemories(bot.id).length, 6);
  // The paused outer iterator must not have been invalidated by the re-entrant iteration or later queries.
  const resumed = outer.next();
  assert.equal(resumed.done, false);
  assert.notEqual(resumed.value.id, first.id);
  outer.return();
  assert.equal([...memories.iterateMemories(bot.id)].length, 6);

  for (const note of memories.listMemories(bot.id)) {
    assert.deepEqual(note.createdFrom, source);
    assert.deepEqual(note.updatedFrom, source);
    assert.notEqual(note.createdFrom, note.updatedFrom);
    assert.notEqual(note.createdFrom.evidenceIds, note.updatedFrom.evidenceIds);
    assert.notEqual(note.createdFrom.fact, note.updatedFrom.fact);
    note.createdFrom.evidenceIds.push("mutated");
    note.createdFrom.fact.state = "ended";
    assert.deepEqual(note.updatedFrom.evidenceIds, ["m1", "m2"]);
    assert.equal(note.updatedFrom.fact.state, "current");
  }
  for (const note of memories.iterateMemories(bot.id)) {
    assert.notEqual(note.createdFrom.evidenceIds, note.updatedFrom.evidenceIds);
  }
  const stored = memories.listMemories(bot.id)[0];
  assert.deepEqual(stored.createdFrom.evidenceIds, ["m1", "m2"]);
});

test("compact rows and keyed rows share a bounded cache without changing each other's result shape", () => {
  const db = new Sqlite(":memory:");
  try {
    const sql = "SELECT ? AS id, 'ok' AS text";
    const keyed = db.cached(sql);
    const compact = db.tuples(sql);
    assert.notEqual(compact, keyed);
    assert.deepEqual(compact.get(1), [1, "ok"]);
    assert.equal(keyed.get(2).id, 2);
    assert.equal(db.tuples(sql), compact);
    assert.equal(db.cached(sql), keyed);
    for (let i = 0; i < 600; i++) db.tuples("SELECT " + i);
    assert.equal(db.statements.size, 512);
    assert.deepEqual(db.tuples(sql).all(3), [[3, "ok"]]);
    assert.equal(db.get(sql, 4).text, "ok");
  } finally { db.close(); }
});

test("chat pages seek to a scoped cursor and agree with the message event stream", () => {
  const store = new Store(":memory:");
  try {
    const owner = "local-owner";
    const bot = store.createBot("Archive", "Help.");
    const chat = store.createConversation(bot.id, owner).id;
    const other = store.createConversation(bot.id, owner).id;
    const messages = store.conversations;
    const post = (conversationId, i) => messages.insert({
      conversationId, text: "Message " + i, authorKind: "user", authorId: owner, authorName: "Owner",
    });
    const foreign = post(other, "foreign");
    const all = Array.from({ length: 121 }, (_, i) => post(chat, i));
    const newest = messages.page(chat);
    const middle = messages.page(chat, newest.before);
    const first = messages.page(chat, middle.before);
    assert.equal(first.before, null);
    assert.equal(first.eventCursor, newest.eventCursor);
    assert.deepEqual([...first.messages, ...middle.messages, ...newest.messages], all);
    assert.equal(messages.page(chat, foreign.id), undefined);
    assert.deepEqual(messages.eventsAfter(chat, 0).map(event => event.message), all.slice(0, 100));
    assert.ok(!Object.hasOwn(first.messages[0], "sequence"));
    const sql = [...store.db.statements.values()].find(stmt => stmt.sourceSQL.includes("sequence < ? ORDER BY sequence DESC LIMIT 61")).sourceSQL;
    const plan = store.db.prepare("EXPLAIN QUERY PLAN " + sql).all(chat, 20);
    assert.ok(plan.some(row => row.detail.includes("messages_by_conversation") && row.detail.includes("sequence<?")));
  } finally { store.close(); }
});
