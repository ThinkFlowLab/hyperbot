import { seedEmptyRelease } from "../support/release-db.mjs";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { createApi } from "../../packages/http/dist/api.js";
import { Store } from "../../packages/persistence/dist/store.js";
import { localAdmin, localOwnerId } from "../../packages/persistence/dist/access.js";
import { KeywordMemories, RecentTurns } from "../../packages/core/dist/index.js";
import { HyperbotClient } from "../../packages/sdk/dist/index.js";
import { EventUpdates } from "../../packages/events/dist/index.js";

const adminToken = "perf-r4-owner-token";

function directory(t) {
  const dir = mkdtempSync(join(tmpdir(), "hyperbot-perf-r4-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function openStream(base, path, token, origin) {
  const response = await fetch(new URL(path, base), { headers: {
    authorization: `Bearer ${token}`, origin, "last-event-id": String(Number.MAX_SAFE_INTEGER),
  }, signal: AbortSignal.timeout(5_000) });
  assert.equal(response.status, 200);
  const reader = response.body.getReader();
  const initial = await reader.read();
  assert.match(Buffer.from(initial.value).toString(), /^: connected/);
  return reader;
}

async function closesWithin(reader, limitMs) {
  const started = performance.now();
  for (;;) {
    const { done } = await reader.read();
    if (done) return performance.now() - started;
    if (performance.now() - started > limitMs) return Infinity;
  }
}

test("access changes wake idle SSE streams well before the 1s idle poll", { timeout: 15_000 }, async (t) => {
  const store = new Store(":memory:");
  const app = createApi({ store, runtime: { execute: async () => assert.fail("Unexpected execution") }, token: adminToken,
    memories: store, retriever: new KeywordMemories(), compressor: new RecentTurns() });
  t.after(() => app.close());
  const base = await app.listen({ port: 0, host: "127.0.0.1" });
  const admin = new HyperbotClient(base, adminToken);
  const user = await admin.createUser("Reader");
  const origin = "https://app.example.test";
  const registered = await admin.createApplication("Origin-bound", ["bots", "groups"], { allowedOrigins: [origin] });
  const credential = await admin.createAppCredential(registered.id, user.id, "reader");
  const client = new HyperbotClient(base, credential.token, { origin });
  const bot = await client.createBot("Bot", "Help.");
  const conversation = await client.createConversation(bot.id);

  // Origin change revokes the old origin's stream.
  let stream = await openStream(base, `/v1/conversations/${conversation.id}/events`, credential.token, origin);
  await admin.setApplicationOrigins(registered.id, ["https://next.example.test"]);
  const originMs = await closesWithin(stream, 900);
  assert.ok(originMs < 600, `origin change closed stream after ${originMs.toFixed(0)} ms`);

  await admin.setApplicationOrigins(registered.id, [origin]);
  // Credential revocation closes /v1/events and conversation streams.
  const feed = await openStream(base, "/v1/events", credential.token, origin);
  stream = await openStream(base, `/v1/conversations/${conversation.id}/events`, credential.token, origin);
  await admin.revokeAppCredential(registered.id, credential.credential.id);
  const feedMs = await closesWithin(feed, 900);
  const convMs = await closesWithin(stream, 900);
  assert.ok(feedMs < 600, `credential revocation closed /v1/events after ${feedMs.toFixed(0)} ms`);
  assert.ok(convMs < 600, `credential revocation closed conversation stream after ${convMs.toFixed(0)} ms`);

  // Disabling the application closes streams of its remaining credentials.
  const second = await admin.createAppCredential(registered.id, user.id, "second");
  const secondClient = new HyperbotClient(base, second.token, { origin });
  assert.equal((await secondClient.getBot(bot.id)).id, bot.id);
  const disabledStream = await openStream(base, "/v1/events", second.token, origin);
  await admin.disableApplication(registered.id);
  const disabledMs = await closesWithin(disabledStream, 900);
  assert.ok(disabledMs < 600, `application disable closed stream after ${disabledMs.toFixed(0)} ms`);
});

test("EventUpdates.wait on any topic resolves when the access topic is notified", async () => {
  const updates = new EventUpdates();
  const controller = new AbortController();
  for (const topic of ["runs", "actions", "conversation:abc", "run:xyz"]) {
    const started = performance.now();
    const waiting = updates.wait(topic, controller.signal, 5_000);
    setTimeout(() => updates.notify("access"), 10);
    await waiting;
    assert.ok(performance.now() - started < 1_000, `${topic} waiter was not woken by access`);
  }
  // Access waiters themselves still wake, and unrelated topics do not wake others.
  const started = performance.now();
  const waiting = updates.wait("runs", controller.signal, 150);
  updates.notify("actions");
  await waiting;
  assert.ok(performance.now() - started >= 100);
});

function seedEvents(store, runIds, count) {
  const insert = store.db.prepare("INSERT INTO events (run_id, state, at, kind, payload) VALUES (?, 'running', ?, ?, NULL)");
  for (let i = 0; i < count; i++) {
    const kind = i % 7 === 3 ? "run.delivery_changed" : i % 5 === 2 ? "run.output_changed" : "run.state_changed";
    if (kind === "run.output_changed") {
      store.db.prepare("INSERT INTO events (run_id, state, at, kind, payload) VALUES (?, 'running', ?, ?, ?)")
        .run(runIds[i % runIds.length], new Date().toISOString(), kind, JSON.stringify({ text: "x" }));
    } else insert.run(runIds[i % runIds.length], new Date().toISOString(), kind);
  }
}

// Reference semantics of the pre-optimization queries.
function referenceConversationEvents(store, conversationId, cursor) {
  return store.db.prepare(`SELECT events.id FROM events WHERE run_id IN (SELECT id FROM runs WHERE conversation_id = ?)
    AND events.id > ? AND kind <> 'run.delivery_changed' ORDER BY events.id LIMIT 100`).all(conversationId, cursor).map(r => r.id);
}

test("conversationEventsAfter and visibleRunEvents tail and live-delta paths match the full scan", (t) => {
  const store = new Store(":memory:");
  t.after(() => store.close());
  const bot = store.createBot("Events", "Help.");
  const hot = store.createConversation(bot.id, localOwnerId);
  const cold = store.createConversation(bot.id, localOwnerId);
  const hotRuns = Array.from({ length: 3 }, (_, i) => store.enqueue(bot.id, hot.id, `hot ${i}`, randomUUID()).run.id);
  const coldRun = store.enqueue(bot.id, cold.id, "cold", randomUUID()).run.id;
  const loose = store.enqueue(bot.id, null, "no conversation", randomUUID()).run.id;
  seedEvents(store, [...hotRuns, coldRun, loose], 420);
  const latest = store.db.prepare("SELECT MAX(id) AS id FROM events").get().id;
  assert.ok(latest > 400);

  for (const conversationId of [hot.id, cold.id, "missing"]) {
    assert.deepEqual(store.conversationEventsAfter(conversationId, latest), []);
    assert.deepEqual(store.conversationEventsAfter(conversationId, latest + 10), []);
    for (let cursor = 0; cursor <= latest; cursor += 1) {
      const expected = referenceConversationEvents(store, conversationId, cursor);
      assert.deepEqual(store.conversationEventsAfter(conversationId, cursor).map(e => e.id), expected, `conversation ${conversationId} cursor ${cursor}`);
    }
  }
  // Payload decoding stays identical on the live-delta path.
  const delta = store.conversationEventsAfter(hot.id, latest - 20);
  assert.ok(delta.some(e => e.type === "run.output_changed" && e.change.text === "x"));
  assert.ok(delta.every(e => e.type !== "run.delivery_changed"));

  const referenceVisible = (filter, cursor) => {
    const scope = [];
    const keys = [];
    if (filter.runId) { scope.push("events.run_id = ?"); keys.push(filter.runId); }
    if (filter.conversationId) { scope.push("runs.conversation_id = ?"); keys.push(filter.conversationId); }
    const rows = store.db.prepare(`SELECT events.id FROM events JOIN runs ON runs.id = events.run_id
      WHERE events.id > ? AND events.id <= ? ${scope.length ? "AND " + scope.join(" AND ") : ""}
      ORDER BY events.id LIMIT 100`).all(cursor, latest, ...keys);
    return { ids: rows.map(r => r.id), scanned: rows.length === 100 ? rows.at(-1).id : latest };
  };
  const filters = [{}, { conversationId: hot.id }, { conversationId: cold.id }, { runId: hotRuns[0] },
    { runId: hotRuns[1], conversationId: hot.id }, { conversationId: "missing" }];
  for (const filter of filters) {
    for (const cursor of [latest, latest + 5]) {
      assert.deepEqual(store.visibleRunEvents(localAdmin, filter, cursor), { events: [], scanned: latest });
    }
    for (let cursor = 0; cursor <= latest; cursor += 3) {
      const page = store.visibleRunEvents(localAdmin, filter, cursor);
      const expected = referenceVisible(filter, cursor);
      assert.deepEqual({ ids: page.events.map(e => e.id), scanned: page.scanned }, expected, `${JSON.stringify(filter)} cursor ${cursor}`);
    }
  }
});

test("visibleRuns state filters return the projected states and use runs_by_state", (t) => {
  const store = new Store(":memory:");
  t.after(() => store.close());
  const bot = store.createBot("States", "Help.");
  const runs = Array.from({ length: 12 }, (_, i) => store.enqueue(bot.id, null, `task ${i}`, randomUUID()).run.id);
  const set = store.db.prepare("UPDATE runs SET state = ?, error = ? WHERE id = ?");
  const stored = [["succeeded", null], ["failed", "boom"], ["interrupted", "cancelled"], ["interrupted", "stopped"],
    ["running", null], ["queued", null], ["succeeded", null], ["failed", null], ["interrupted", "cancelled"],
    ["running", null], ["queued", null], ["succeeded", null]];
  runs.forEach((id, i) => set.run(stored[i][0], stored[i][1], id));

  const all = store.visibleRuns(localAdmin, { limit: 50 }).items;
  assert.equal(all.length, 12);
  for (const state of ["queued", "running", "succeeded", "failed", "cancelled", "interrupted", "waiting_user", "waiting_child", "waiting_computer"]) {
    const expected = all.filter(item => item.run.state === state).map(item => item.run.id);
    const actual = store.visibleRuns(localAdmin, { state, limit: 50 }).items;
    assert.deepEqual(actual.map(item => item.run.id), expected, state);
    assert.ok(actual.every(item => item.run.state === state), state);
  }
  assert.equal(store.visibleRuns(localAdmin, { state: "cancelled", limit: 50 }).items.length, 2);
  assert.equal(store.visibleRuns(localAdmin, { state: "interrupted", limit: 50 }).items.length, 1);
  // Cursor pagination combined with a state filter.
  const succeeded = all.filter(item => item.run.state === "succeeded").map(item => item.run.id);
  const first = store.visibleRuns(localAdmin, { state: "succeeded", limit: 2 });
  assert.deepEqual(first.items.map(item => item.run.id), succeeded.slice(0, 2));
  assert.equal(first.before, succeeded[1]);
  const rest = store.visibleRuns(localAdmin, { state: "succeeded", limit: 2, before: first.before });
  assert.deepEqual(rest.items.map(item => item.run.id), succeeded.slice(2));

  const captured = [];
  const original = store.db.all;
  store.db.all = function (sql, ...args) { captured.push({ sql, args }); return original.call(this, sql, ...args); };
  store.visibleRuns(localAdmin, { state: "queued", limit: 10 });
  store.visibleRuns(localAdmin, { state: "succeeded", limit: 10 });
  store.db.all = original;
  const filtered = captured.filter(({ sql }) => sql.includes("runs.state"));
  assert.equal(filtered.length, 2);
  for (const { sql, args } of filtered) {
    const plan = store.db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...args).map(row => row.detail).join("\n");
    assert.match(plan, /runs_by_state/, plan);
  }
});

test("v87 upgrades reuse the origin index for scoped message run lookups", (t) => {
  const path = join(directory(t), "v87.sqlite");
  seedEmptyRelease(path);
  new Store(path).close();
  const downgrade = new DatabaseSync(path);
  downgrade.exec("DROP INDEX runs_by_origin_message; PRAGMA user_version = 87;");
  downgrade.close();
  const store = new Store(path);
  t.after(() => store.close());
  assert.equal(store.db.prepare("PRAGMA user_version").get().user_version, 104);
  assert.equal(store.db.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'runs_by_conversation_origin'").get(), undefined);

  const bot = store.createBot("Chat", "Help.");
  const conversation = store.createConversation(bot.id, localOwnerId);
  const other = store.createConversation(bot.id, localOwnerId);
  const sent = Array.from({ length: 4 }, (_, i) => store.enqueue(bot.id, conversation.id, `msg ${i}`, randomUUID()).run);
  store.enqueue(bot.id, other.id, "elsewhere", randomUUID());
  store.enqueue(bot.id, null, "direct", randomUUID());
  store.db.run(`UPDATE runs SET state = 'succeeded', output = 'answer', output_preview = 'preview',
    output_revision = 3, execution_attempt = 2, trigger_source = 'webhook', trigger_name = 'hook' WHERE id = ?`, sent[1].id);
  store.db.run("UPDATE runs SET state = 'failed', error = 'test failure' WHERE id = ?", sent[2].id);
  const page = store.conversationChatPage(conversation.id);
  assert.equal(page.runs.length, 4);
  assert.deepEqual(new Set(page.runs.map(({ run }) => run.id)), new Set(sent.map(run => run.id)));
  const messageIds = page.messages.map(m => m.id);
  for (const { sourceMessageId, run } of page.runs) {
    assert.deepEqual(run, { ...store.getRun(run.id) });
    assert.ok(messageIds.includes(sourceMessageId));
    assert.equal(store.db.prepare("SELECT origin_message_id AS id FROM runs WHERE id = ?").get(run.id).id, sourceMessageId);
  }
  // Duplicate message ids must not duplicate linked runs.
  const ids = page.runs.map(({ run }) => run.id);
  const queries = t.mock.method(store.db, "tuples").mock;
  const duplicated = store.messageRuns(conversation.id, [...messageIds, ...messageIds]);
  assert.deepEqual(duplicated.map(({ run }) => run.id), ids);
  assert.deepEqual(store.messageRuns(conversation.id, []), []);

  assert.deepEqual(store.messageRuns(other.id, messageIds), []);
  const [sql] = queries.calls[0].arguments;
  const plan = store.db.prepare("EXPLAIN QUERY PLAN " + sql).all(JSON.stringify(messageIds), conversation.id)
    .map(row => row.detail).join("\n");
  assert.match(plan, /SEARCH runs USING INDEX runs_by_origin_message/, plan);
  const groupPlan = store.db.prepare("EXPLAIN QUERY PLAN SELECT id FROM runs WHERE group_id = ?").get("group");
  assert.match(groupPlan.detail, /SEARCH runs USING INDEX runs_by_group/);
  const turn = store.db.prepare(`EXPLAIN QUERY PLAN SELECT bot_id FROM runs
    WHERE group_id = ? AND origin_message_id = ? ORDER BY rowid`);
  for (const analyze of [false, true]) {
    if (analyze) store.db.exec("ANALYZE runs");
    const steps = turn.all("group", messageIds[0]).map(row => row.detail).join("\n");
    assert.match(steps, /SEARCH runs USING INDEX runs_by_(group|origin_message) .*origin_message_id=\?/, steps);
    assert.doesNotMatch(steps, /TEMP B-TREE/);
  }
});

test("searchMemories and recallCandidates keep decoded results, audiences and fact states", (t) => {
  const store = new Store(":memory:");
  t.after(() => store.close());
  const bot = store.createBot("Memory", "Help.");
  const src = (extra = {}) => ({ kind: "agent", userId: null, runId: null, actionId: null, ...extra });
  const alpha = store.addMemory(bot.id, "alpha tea", { tags: ["drink", "hot"] }, src());
  store.addMemory(bot.id, "beta coffee", {}, src({ fact: { key: "b", state: "ended" } }));
  const gamma = store.addMemory(bot.id, "gamma tea", {}, src());
  store.updateMemory(bot.id, gamma.id, { text: "gamma green tea" }, src({ fact: { key: "g", state: "ended" } }));
  const epsilon = store.addMemory(bot.id, "epsilon tea", {}, src());
  const updated = store.updateMemory(bot.id, epsilon.id, { text: "epsilon black tea", tags: ["leaf"] }, src());
  const room = store.addMemory(bot.id, "delta tea room", { visibility: "shared" }, src({ groupId: "room1" }));
  for (let i = 0; i < 5; i++) store.addMemory(bot.id, `filler ${i}`, {}, src());

  const found = store.searchMemories(bot.id, "tea");
  assert.deepEqual(found.map(m => m.text).sort(), ["alpha tea", "epsilon black tea"]);
  const alphaHit = found.find(m => m.id === alpha.id);
  assert.deepEqual(alphaHit.tags, ["drink", "hot"]);
  assert.equal(alphaHit.version, 1);
  assert.equal(alphaHit.updatedAt, alphaHit.createdAt);
  assert.deepEqual(alphaHit.updatedFrom, alphaHit.createdFrom);
  const epsilonHit = found.find(m => m.id === epsilon.id);
  assert.equal(epsilonHit.version, 2);
  assert.deepEqual(epsilonHit.tags, ["leaf"]);
  assert.equal(epsilonHit.updatedAt, updated.updatedAt);
  assert.deepEqual(epsilonHit.updatedFrom, updated.updatedFrom);

  // Empty queries fall back to the audience-filtered listing.
  assert.deepEqual(store.searchMemories(bot.id, "").map(m => m.text).sort(),
    ["alpha tea", "epsilon black tea", "filler 0", "filler 1", "filler 2", "filler 3", "filler 4"]);
  assert.deepEqual(store.searchMemories(bot.id, "tea", "shared", "room1").map(m => m.id), [room.id]);
  assert.deepEqual(store.searchMemories(bot.id, "tea", undefined, "room2"), []);
  assert.deepEqual(store.searchMemories(bot.id, "coffee"), []);

  const recalled = store.recallCandidates(bot.id, "tea", 2);
  assert.deepEqual(recalled.map(m => m.text), ["filler 4", "filler 3", "epsilon black tea", "alpha tea"]);
  assert.deepEqual(recalled.find(m => m.id === alpha.id).tags, ["drink", "hot"]);
  assert.deepEqual(recalled.find(m => m.id === epsilon.id), epsilonHit);
  assert.deepEqual(store.recallCandidates(bot.id, "leaf", 2).map(m => m.text), ["filler 4", "filler 3", "epsilon black tea"]);
  // Below the recent limit, recall returns only the recent audience without searching.
  const recent = store.recallCandidates(bot.id, "tea", 50);
  assert.equal(recent.length, 7);
  assert.ok(recent.every(m => Array.isArray(m.tags)));
});
