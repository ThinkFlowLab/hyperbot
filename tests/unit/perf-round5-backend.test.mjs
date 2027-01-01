import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { createApi } from "../../packages/http/dist/api.js";
import { Store } from "../../packages/persistence/dist/store.js";
import { localAdmin, localOwnerId } from "../../packages/persistence/dist/access.js";
import { FeatureSwitches } from "../../packages/persistence/dist/features.js";
import { KeywordMemories, RecentTurns } from "../../packages/core/dist/index.js";

const token = "perf-r5-owner-token";

test("ModelUsageStore.summarize single-pass rollup matches exact totals, buckets, series and cachedInputTokens nullability", () => {
  const store = new Store(":memory:");
  const db = store.db;
  const now = Date.UTC(2026, 11, 20, 12, 0, 0);
  const from = now - 5 * 86_400_000;
  const to = now + 86_400_000;
  const vis = { where: "1 = 1", bindings: [] };

  // Empty range: totals should all be 0 including cachedInputTokens = 0.
  const empty = store.modelUsage.forOwner(localOwnerId, null, from, to, undefined, "bot", vis, undefined, "day");
  assert.deepEqual(empty.totals, {
    calls: 0, measuredCalls: 0, unknownCalls: 0, unreportedCalls: 0, deniedCalls: 0,
    cachedInputTokens: 0, inputTokens: 0, outputTokens: 0,
  });
  assert.deepEqual(empty.buckets, []);
  assert.deepEqual(empty.series, []);

  const botA = store.createBot("Alpha", "Help", localOwnerId);
  const botB = store.createBot("Beta", "Help", localOwnerId);
  const runA = randomUUID();
  const runB = randomUUID();
  db.cached(`INSERT INTO runs (id, bot_id, input, state, output, request_key, owner_id, execution_attempt)
    VALUES (?, ?, 'hi', 'succeeded', 'ok', ?, ?, 1)`).run(runA, botA.id, "r-a", localOwnerId);
  db.cached(`INSERT INTO runs (id, bot_id, input, state, output, request_key, owner_id, execution_attempt)
    VALUES (?, ?, 'hi', 'succeeded', 'ok', ?, ?, 1)`).run(runB, botB.id, "r-b", localOwnerId);

  const insCall = db.cached(`INSERT INTO agent_model_calls (run_id, execution_id, call_id, usage, attempt, purpose, model_id, started_at, denied)
    VALUES (?, ?, ?, ?, 1, 'agent', ?, ?, ?)`);
  // Day 1 & Day 2 for botA (all have cached_input_tokens) + one denied call (usage = null)
  insCall.run(runA, "e1", "c1", JSON.stringify({ status: "known", input_tokens: 100, output_tokens: 40, cached_input_tokens: 25 }), "m-b", now - 2 * 86_400_000, 0);
  insCall.run(runA, "e1", "c2", JSON.stringify({ status: "known", input_tokens: 200, output_tokens: 60, cached_input_tokens: 75 }), "m-a", now - 86_400_000, 0);
  insCall.run(runA, "e1", "c3", null, null, now - 86_400_000, 1);

  // All-cached report: totals.cachedInputTokens should equal 100.
  const allCached = store.modelUsage.forOwner(localOwnerId, null, from, to, undefined, "model", vis, undefined, "day");
  assert.equal(allCached.totals.calls, 2);
  assert.equal(allCached.totals.deniedCalls, 1);
  assert.equal(allCached.totals.cachedInputTokens, 100);
  assert.equal(allCached.totals.inputTokens, 300);
  assert.equal(allCached.totals.outputTokens, 100);
  // Keys sorted with NULL first, then lexicographical ("m-a", "m-b").
  assert.deepEqual(allCached.buckets.map((b) => b.key), [null, "m-a", "m-b"]);

  // Add a call for botB WITHOUT cached_input_tokens: botB and totals become null, botA stays 100.
  insCall.run(runB, "e2", "c1", JSON.stringify({ status: "known", input_tokens: 50, output_tokens: 10 }), "m-b", now - 86_400_000, 0);
  const mixedSeries = store.modelUsage.forOwner(localOwnerId, null, from, to, undefined, "bot", vis, undefined, "day");
  const mixedNoSeries = store.modelUsage.forOwner(localOwnerId, null, from, to, undefined, "bot", vis);
  const totalsOnly = store.modelUsage.forOwner(localOwnerId, null, from, to, undefined, undefined, vis);

  assert.deepEqual({ ...mixedSeries.totals }, { ...totalsOnly.totals });
  assert.deepEqual({ ...mixedNoSeries.totals }, { ...totalsOnly.totals });
  assert.deepEqual(mixedSeries.buckets.map((b) => ({ ...b })), mixedNoSeries.buckets.map((b) => ({ ...b })));
  assert.equal(mixedSeries.totals.cachedInputTokens, null);
  assert.equal(mixedSeries.buckets.find((b) => b.key === botA.id)?.cachedInputTokens, 100);
  assert.equal(mixedSeries.buckets.find((b) => b.key === botB.id)?.cachedInputTokens, null);
});

test("visibleRuns and listRuns batch model failure reasons and failure stages with parity and PK join plan", () => {
  const store = new Store(":memory:");
  const db = store.db;
  const bot = store.createBot("Bot", "Help", localOwnerId);
  const conv = store.createConversation(bot.id, localOwnerId);

  const cases = [
    { id: randomUUID(), state: "failed", error: "agent_iteration_limit", usage: { status: "unknown", reason: "model_http_429" }, expectedFailure: "model_http_429", stage: "execution" },
    { id: randomUUID(), state: "failed", error: "agent_iteration_limit", usage: { status: "known" }, expectedFailure: undefined, stage: "execution" },
    { id: randomUUID(), state: "failed", error: "execution_failed", usage: { status: "known", reason: "output_truncated" }, expectedFailure: "output_truncated", stage: "model" },
    { id: randomUUID(), state: "failed", error: "execution_failed", usage: { status: "unknown", reason: "model_http_429" }, expectedFailure: "model_http_429", stage: "model" },
    { id: randomUUID(), state: "failed", error: "execution_failed", usage: { status: "unknown", reason: "model_http_503" }, expectedFailure: "model_http_5xx", stage: "worker" },
    { id: randomUUID(), state: "failed", error: "execution_failed", usage: { status: "unknown", reason: "model_http_429" }, denied: 1, expectedFailure: undefined, stage: "context" },
    { id: randomUUID(), state: "succeeded", error: null, usage: { status: "known" }, expectedFailure: undefined, stage: undefined },
  ];

  const insRun = db.cached(`INSERT INTO runs (id, bot_id, conversation_id, input, state, error, request_key, owner_id, execution_attempt)
    VALUES (?, ?, ?, 'hi', ?, ?, ?, ?, 2)`);
  const insCall = db.cached(`INSERT INTO agent_model_calls (run_id, execution_id, call_id, usage, attempt, purpose, model_id, started_at, denied)
    VALUES (?, 'e1', 'c1', ?, 2, 'agent', 'gpt-5', ?, ?)`);
  const insEvt = db.cached("INSERT INTO events (run_id, state, at, kind, payload) VALUES (?, ?, ?, 'run.state_changed', ?)");

  for (let i = 0; i < cases.length; i++) {
    const c = cases[i];
    insRun.run(c.id, bot.id, conv.id, c.state, c.error, `k-${i}`, localOwnerId);
    insCall.run(c.id, JSON.stringify(c.usage), Date.now() + i, c.denied ?? 0);
    insEvt.run(c.id, c.state, new Date().toISOString(), c.stage ? JSON.stringify({ failureStage: c.stage }) : null);
  }

  const page = store.visibleRuns(localAdmin, { limit: 20 });
  assert.ok(page);
  assert.equal(page.items.length, cases.length);
  for (const c of cases) {
    const fromPage = page.items.find((item) => item.run.id === c.id);
    const fromSingle = store.visibleRunSummary(c.id, localAdmin);
    assert.ok(fromPage && fromSingle);
    assert.equal(fromPage.run.lastModelFailure, c.expectedFailure);
    assert.equal(fromPage.run.lastModelFailure, fromSingle.run.lastModelFailure);
    assert.equal(fromPage.failureStage, c.stage);
    assert.equal(fromPage.failureStage, fromSingle.failureStage);
  }

  const listed = store.listRuns(conv.id, localAdmin);
  for (const c of cases) {
    const item = listed.find((r) => r.id === c.id);
    assert.ok(item);
    assert.equal(item.lastModelFailure, c.expectedFailure);
  }

  // Verify the batched query plan drives from json_each and searches runs by PK (not runs_by_application).
  const plan = db.all(`EXPLAIN QUERY PLAN
    SELECT r.id AS runId,
      (SELECT json_object('denied', c.denied) FROM agent_model_calls c
        WHERE c.run_id = r.id AND c.attempt = r.execution_attempt AND c.purpose = 'agent'
        ORDER BY c.rowid DESC LIMIT 1) AS call
    FROM json_each(?) j
    CROSS JOIN runs r ON r.id = json_extract(j.value, '$.id')
      AND r.execution_attempt = json_extract(j.value, '$.attempt')
      AND r.owner_id = ? AND r.application_id IS ?`, "[]", localOwnerId, null);
  const details = plan.map((r) => r.detail).join(" | ");
  assert.match(details, /SCAN j VIRTUAL TABLE/);
  assert.match(details, /SEARCH r USING INDEX sqlite_autoindex_runs_1/);
  assert.doesNotMatch(details, /runs_by_application/);
});

test("automationDestinationGroups matches canConfigureAutomation with handoff policy, avatars and removed members", async (t) => {
  const deniedPair = { from: "", to: "" };
  const store = new Store(":memory:", new FeatureSwitches(), undefined, {
    handoffPolicy: {
      allows: ({ fromBotId, toBotId }) => !(fromBotId === deniedPair.from && toBotId === deniedPair.to),
    },
  });
  const app = createApi({
    store,
    runtime: { execute: async () => assert.fail("Unexpected execution") },
    token,
    memories: store,
    retriever: new KeywordMemories(),
    compressor: new RecentTurns(),
  });
  t.after(() => app.close());

  const bot1 = store.createBot("Primary", "Help", localOwnerId);
  const bot2 = store.createBot("Allowed", "Help", localOwnerId);
  const bot3 = store.createBot("Denied", "Help", localOwnerId);
  const bot4 = store.createBot("Removed", "Help", localOwnerId);
  deniedPair.from = bot1.id;
  deniedPair.to = bot3.id;

  const g1 = store.groups.create("Team A", localOwnerId);
  const g2 = store.groups.create("Team B (no bot1)", localOwnerId);
  store.groups.addMember(g1.id, "user", localOwnerId);
  store.groups.addMember(g1.id, "bot", bot1.id);
  store.groups.addMember(g1.id, "bot", bot2.id);
  store.groups.addMember(g1.id, "bot", bot3.id);
  store.groups.addMember(g1.id, "bot", bot4.id);
  store.groups.removeMember(g1.id, "bot", bot4.id);

  store.groups.addMember(g2.id, "user", localOwnerId);
  store.groups.addMember(g2.id, "bot", bot2.id);

  const res = await app.inject({
    method: "GET",
    url: `/v1/bots/${bot1.id}/automation-destinations`,
    headers: { authorization: `Bearer ${token}` },
  });
  assert.equal(res.statusCode, 200);
  const body = res.json();
  assert.equal(body.groups.length, 1);
  assert.equal(body.groups[0].id, g1.id);
  assert.deepEqual(body.groups[0].handoffBots.map((b) => b.id), [bot2.id]);
});

test("ActionInbox cached queries and lightweight run visibility/execution checks preserve inbox semantics", async (t) => {
  const store = new Store(":memory:");
  const db = store.db;
  const app = createApi({
    store,
    runtime: { execute: async () => assert.fail("Unexpected execution") },
    token,
    memories: store,
    retriever: new KeywordMemories(),
    compressor: new RecentTurns(),
  });
  t.after(() => app.close());
  await app.ready();

  const bot = store.createBot("Bot", "Help", localOwnerId);
  const conv = store.createConversation(bot.id, localOwnerId);
  const activeRunId = randomUUID();
  const terminalRunId = randomUUID();
  db.cached(`INSERT INTO runs (id, bot_id, conversation_id, input, state, request_key, owner_id, execution_attempt)
    VALUES (?, ?, ?, 'active', 'running', 'k-active', ?, 1)`).run(activeRunId, bot.id, conv.id, localOwnerId);
  db.cached(`INSERT INTO runs (id, bot_id, conversation_id, input, state, request_key, owner_id, execution_attempt)
    VALUES (?, ?, ?, 'done', 'succeeded', 'k-done', ?, 1)`).run(terminalRunId, bot.id, conv.id, localOwnerId);

  const tc1 = randomUUID(), tc2 = randomUUID(), tc3 = randomUUID();
  const insTc = db.cached(`INSERT INTO tool_calls (id, run_id, continuation, interrupt_id, model_call_id, name, version, parameters, status, binding, attempt)
    VALUES (?, ?, 'c', ?, ?, 'bash', '1', '{}', 'pending', 'builtin', 1)`);
  insTc.run(tc1, activeRunId, "i1", "m1");
  insTc.run(tc2, activeRunId, "i2", "m2");
  insTc.run(tc3, terminalRunId, "i3", "m3");

  const future = Date.now() + 3_600_000;
  store.actions.open({ id: tc1, kind: "approval" }, future);
  store.actions.open({ id: tc2, kind: "approval" }, future);
  store.actions.open({ id: tc3, kind: "approval" }, future);

  const res = await app.inject({
    method: "GET",
    url: "/v1/actions/inbox",
    headers: { authorization: `Bearer ${token}` },
  });
  assert.equal(res.statusCode, 200);
  const body = res.json();
  // Both pending actions on the active run are returned; the terminal run's action is excluded.
  assert.deepEqual(body.items.map((a) => a.id), [tc1, tc2]);
  assert.equal(store.actions.resolve(tc1, { decision: "approve" }, localOwnerId), true);
  assert.equal(store.actions.resolve(tc1, { decision: "approve" }, localOwnerId), false);
});
