import assert from "node:assert/strict";
import { join } from "node:path";
import test from "node:test";
import { RecentTurns, searchAccessBlocker } from "../../packages/core/dist/index.js";
import { Store } from "../../packages/persistence/dist/store.js";
import { localAdmin } from "../../packages/persistence/dist/access.js";
import { createExecutionSession } from "../../packages/execution/dist/session.js";
import { RunProgressTools } from "../../packages/execution/dist/run-progress-tool.js";
import { testDirectory } from "../support/process.mjs";

test("search access blockers use only the status from failed searches independently of user wording", () => {
  const failed = { status: "unavailable", httpStatus: 402, untrustedSources: [], detail: "private" };
  const content = JSON.stringify(failed);
  assert.match(searchAccessBlocker("帮我查一下", content), /搜索服务.*402/);
  assert.doesNotMatch(searchAccessBlocker("Research it", content), /private/);
  assert.equal(searchAccessBlocker("/final\n只输出答案", content), searchAccessBlocker("查找", content));
  assert.match(searchAccessBlocker("翻译‘只输出答案’", content), /402/);
  for (const fields of [{ status: "ok" }, { httpStatus: 503 }, { untrustedSources: ["source"] }]) {
    assert.equal(searchAccessBlocker("Research it", JSON.stringify({ ...failed, ...fields })), undefined);
  }
  assert.equal(searchAccessBlocker("Research it", "HTTP 402"), undefined);
});

const stubRetriever = { async retrieve() { return []; } };

function waitFor(predicate, timeoutMs = 5_000) {
  const deadline = Date.now() + timeoutMs;
  return new Promise((resolve, reject) => {
    const tick = () => {
      const value = predicate();
      if (value) return resolve(value);
      if (Date.now() > deadline) return reject(new Error("Timed out waiting for condition"));
      setTimeout(tick, 20);
    };
    tick();
  });
}

test("report_progress persists redacted milestones across restart and stays separate from final output", async (t) => {
  const dir = await testDirectory(t, "run-progress-persist-");
  const dbPath = join(dir, "state.sqlite");
  const store = new Store(dbPath);
  const bot = store.createBot("Planner", "Report meaningful milestones.");
  const conv = store.createConversation(bot.id, "local-owner");

  let step = 0;
  const runtime = {
    async execute(request) {
      assert.ok(request.tools?.some((tool) => tool.name === "report_progress"), "report_progress should be offered to private root runs");
      step++;
      return {
        protocol: 1,
        runId: request.runId,
        continuation: "c-1",
        tools: [
          { interruptId: "int-1", callId: "tc-1", name: "report_progress", parameters: { kind: "result", summary: "Collected 3 sources" } },
          { interruptId: "int-2", callId: "tc-2", name: "report_progress", parameters: { kind: "blocker", summary: "Auth failed with Bearer secret-token-abcdef12345" } },
        ],
      };
    },
    async resume(runId) {
      step++;
      return { protocol: 1, runId, output: "Final answer ready." };
    },
  };

  const session = createExecutionSession({
    store,
    runtime,
    compressor: new RecentTurns(),
    memories: store.memories,
    retriever: stubRetriever,
  });
  let closed = false;
  t.after(async () => { await session.close(); if (!closed) store.close(); });
  await session.prepare();

  const { run } = store.enqueue(bot.id, conv.id, "Analyze sources", "req-progress-1");
  session.queue.wake();

  const done = await waitFor(() => {
    const current = store.getRun(run.id);
    return current?.state === "succeeded" ? current : null;
  });

  assert.equal(step, 2);
  assert.equal(done.output, "Final answer ready.");
  assert.equal(done.progressUpdates?.length, 2);
  assert.equal(done.progressUpdates[0].kind, "result");
  assert.equal(done.progressUpdates[0].text, "Collected 3 sources");
  assert.equal(done.progressUpdates[1].kind, "blocker");
  assert.match(done.progressUpdates[1].text, /Bearer \[REDACTED\]/);
  assert.doesNotMatch(done.progressUpdates[1].text, /secret-token-abcdef12345/);

  const { events } = store.visibleRunEvents(localAdmin, { runId: run.id }, 0);
  const progressEvents = events.filter((e) => e.type === "run.progress_updated");
  assert.equal(progressEvents.length, 2);
  assert.equal(progressEvents[0].update.sequence, 1);
  assert.equal(progressEvents[1].update.sequence, 2);

  assert.deepEqual(
    store.recordRunProgress(run.id, { kind: "result", text: "Late update" }),
    { recorded: false, reason: "terminal" },
  );

  await session.close();
  closed = true;
  store.close();
  const reopened = new Store(dbPath);
  t.after(() => reopened.close());
  const reloaded = reopened.getRun(run.id);
  assert.equal(reloaded?.output, "Final answer ready.");
  assert.deepEqual(reloaded?.progressUpdates, done.progressUpdates);
  const listed = reopened.listRuns(conv.id);
  assert.deepEqual(listed[0]?.progressUpdates, done.progressUpdates);
});

test("per-turn progress uses the configured interval and honors both off switches", async t => {
  const store = new Store(":memory:");
  const bot = store.createBot("Worker", "Work steadily.");
  let now = Date.now();
  const session = createExecutionSession({
    store, runtime: {}, compressor: new RecentTurns(), memories: store.memories,
    retriever: stubRetriever, clock: () => now, progressPolicy: { checkinIntervalMs: 90000 },
  });
  t.after(async () => { await session.close(); store.close(); });
  const turn = progress => {
    const chat = store.createConversation(bot.id, localAdmin.userId);
    const { run } = store.enqueue(bot.id, chat.id, "/final", chat.id, localAdmin, { replyOptions: { progress } });
    assert.equal(store.claim().id, run.id);
    return run.id;
  };
  const ids = [turn({ mode: "auto" }), turn({ mode: "detailed" }), turn({ checkinIntervalMs: 5000 }),
    turn({ checkinIntervalMs: 0 }), turn({ mode: "off", checkinIntervalMs: 5000 })];
  const start = Math.max(...store.activeProgressCandidates().map(c => Date.parse(c.startedAt)));
  const visibleAt = elapsed => {
    now = start + elapsed;
    session.queue.emitProgressCheckins();
    return ids.map(id => !!store.getRun(id).progressUpdates?.length);
  };
  assert.deepEqual(visibleAt(1000), [false, false, false, false, false]);
  assert.deepEqual(visibleAt(5000), [false, false, true, false, false]);
  assert.deepEqual(visibleAt(30000), [false, true, true, false, false]);
  assert.deepEqual(visibleAt(90000), [true, true, true, false, false]);
});

test("a short check-in wakes on its own deadline between idle queue polls", async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.now() });
  const store = new Store(":memory:");
  const bot = store.createBot("Worker", "Work steadily.");
  const chat = store.createConversation(bot.id, localAdmin.userId);
  const session = createExecutionSession({
    store, runtime: {}, compressor: new RecentTurns(), memories: store.memories, retriever: stubRetriever,
    clock: () => Date.now(), progressPolicy: { checkinIntervalMs: 90000 },
  });
  t.after(async () => { await session.close(); store.close(); });
  const { run } = store.enqueue(bot.id, chat.id, "Calculate", chat.id, localAdmin,
    { replyOptions: { progress: { checkinIntervalMs: 5000 } } });
  assert.equal(store.claim().id, run.id);
  t.mock.timers.tick(4800);
  session.queue.emitProgressCheckins();
  t.mock.timers.tick(199);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(store.getRun(run.id).progressUpdates, undefined);
  t.mock.timers.tick(1);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(store.getRun(run.id).progressUpdates?.map(item => item.kind), ["checkin"]);
});

test("periodic check-ins fire during running and waiting_child, and stop on cancel", async (t) => {
  const dir = await testDirectory(t, "run-progress-checkin-");
  const store = new Store(join(dir, "state.sqlite"));
  const bot = store.createBot("Worker", "Work steadily.");
  const conv = store.createConversation(bot.id, "local-owner");

  let now = Date.now();
  const hold = Promise.withResolvers();
  let modelCalls = 0;
  const runtime = {
    async execute(request, target) {
      modelCalls++;
      await new Promise((resolve) => {
        target.signal.addEventListener("abort", resolve, { once: true });
        hold.promise.then(resolve);
      });
      return { protocol: 1, runId: request.runId, output: "done" };
    },
    async resume(runId) { return { protocol: 1, runId, output: "done" }; },
  };

  const session = createExecutionSession({
    store,
    runtime,
    compressor: new RecentTurns(),
    memories: store.memories,
    retriever: stubRetriever,
    clock: () => now,
    progressPolicy: { checkinIntervalMs: 1_000, minIntervalMs: 0 },
  });
  t.after(async () => { hold.resolve(); await session.close(); store.close(); });
  await session.prepare();

  const { run } = store.enqueue(bot.id, conv.id, "Long task", "req-checkin-1");
  session.queue.wake();

  await waitFor(() => store.getRun(run.id)?.state === "running");
  assert.equal(store.getRun(run.id)?.progressUpdates, undefined);
  const step = store.db.prepare(
    "INSERT INTO tool_calls (id, run_id, continuation, interrupt_id, model_call_id, name, version, parameters, status, attempt, effect) VALUES (?, ?, 'c', ?, ?, ?, '1', '{}', ?, ?, 'read')");
  const attempt = store.getRun(run.id).attempt ?? 0;
  for (const [id, name, status, offset] of [["a", "lookup", "complete", 0], ["b", "lookup", "failed", 0],
    ["c", "report_progress", "complete", 0], ["d", "lookup", "complete", 1]]) {
    step.run(id, run.id, id, id, name, status, attempt + offset);
  }
  assert.equal(store.activeProgressCandidates().find(r => r.id === run.id).returnedSteps, 1);

  const milestone = store.recordRunProgress(run.id, { kind: "result", text: "Phase 1 complete", nowMs: now });
  assert.equal(milestone.recorded, true);

  now += 2_000;
  session.queue.wake();
  const afterRunningCheckin = await waitFor(() => {
    const r = store.getRun(run.id);
    return (r?.progressUpdates?.length ?? 0) >= 2 ? r : null;
  });
  assert.equal(afterRunningCheckin.progressUpdates[1].kind, "checkin");
  assert.match(afterRunningCheckin.progressUpdates[1].text, /Still working/);
  assert.match(afterRunningCheckin.progressUpdates[1].text, /Phase 1 complete/);
  assert.equal(modelCalls, 1, "check-in must not invoke the model");

  // Transition parent run to waiting_child via subagent_tasks + executing wait_call
  const { run: child } = store.enqueue(bot.id, null, "Child research", "req-child-1");
  const currentAttempt = store.getRun(run.id)?.attempt ?? 0;
  store.db.prepare(
    "INSERT INTO tool_calls (id, run_id, continuation, interrupt_id, model_call_id, name, version, parameters, status, attempt, effect) VALUES ('wait-tc-1', ?, 'c-wait', 'int-wait', 'm-wait', 'wait_agent', '1', '{}', 'executing', ?, 'read')",
  ).run(run.id, currentAttempt);
  store.db.prepare(
    "INSERT INTO subagent_tasks (child_id, root_id, attempt, name, mode, role, wait_call) VALUES (?, ?, ?, 'researcher', 'spawn', 'research', 'wait-tc-1')",
  ).run(child.id, run.id, currentAttempt);
  assert.equal(store.getRun(run.id)?.state, "waiting_child");

  now += 2_000;
  session.queue.wake();
  const afterChildCheckin = await waitFor(() => {
    const r = store.getRun(run.id);
    return (r?.progressUpdates?.length ?? 0) >= 3 ? r : null;
  });
  assert.equal(afterChildCheckin.progressUpdates[2].kind, "checkin");
  assert.match(afterChildCheckin.progressUpdates[2].text, /finishing a helper step/i);

  // Cancel run -> no further check-ins
  store.cancelRun(store.getRun(run.id));
  session.queue.cancel(run.id);
  await waitFor(() => store.getRun(run.id)?.state === "cancelled");
  const countAtCancel = store.getRun(run.id)?.progressUpdates?.length ?? 0;
  now += 10_000;
  session.queue.wake();
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(store.getRun(run.id)?.progressUpdates?.length ?? 0, countAtCancel);

  const toolProvider = new RunProgressTools(store);
  assert.equal(toolProvider.definitions({ runId: run.id, botId: bot.id, userId: "local-owner", conversationId: conv.id, groupId: "g1" }).length, 0);
  assert.equal(toolProvider.definitions({ runId: run.id, botId: bot.id, userId: "local-owner", conversationId: conv.id, hostExecution: true }).length, 0);
});

test("clearing outputPreview does not reset quiet check-in timer and opening survives steering", async (t) => {
  const dir = await testDirectory(t, "run-progress-opening-");
  const store = new Store(join(dir, "state.sqlite"));
  t.after(() => store.close());
  const bot = store.createBot("Helper", "Help.");
  const conv = store.createConversation(bot.id, "local-owner");
  const { run } = store.enqueue(bot.id, conv.id, "请分析这份数据", "req-open-1");
  const claim = store.claim();
  assert.ok(claim);

  // Opening acknowledgement persists across steering
  store.appendRunOutput(claim, "我先检查一下数据格式。", "opening");
  assert.equal(store.getRun(run.id)?.outputPreview, "我先检查一下数据格式。");
  const submitted = store.submitSteering(run.id, localAdmin, 0, "steer-1", "顺便看下异常值", () => true);
  assert.ok(submitted && typeof submitted !== "string");
  store.agentStateOperation(claim, { operation: "steeringOffer", ids: [submitted.receipt.id] }, () => [], true);
  assert.equal(store.getRun(run.id)?.outputPreview, "我先检查一下数据格式。");

  // Coalescing rapid non-critical updates and preserving critical notices at cap
  const t0 = Date.now();
  const first = store.recordRunProgress(run.id, { kind: "result", text: "第一步完成", nowMs: t0 }, { minIntervalMs: 15_000, maxUpdates: 2 });
  assert.equal(first.recorded, true);
  const coalesced = store.recordRunProgress(run.id, { kind: "result", text: "第一步和第二步完成", nowMs: t0 + 2_000 }, { minIntervalMs: 15_000, maxUpdates: 2 });
  assert.equal(coalesced.recorded, true);
  assert.equal(coalesced.update.sequence, 1);
  assert.equal(store.getRun(run.id)?.progressUpdates?.length, 1);

  // Fill cap with a checkin, then ensure critical blocker evicts checkin instead of dropping
  store.recordRunProgress(run.id, { kind: "checkin", text: "仍在处理中", nowMs: t0 + 20_000 }, { minIntervalMs: 15_000, maxUpdates: 2 });
  const critical = store.recordRunProgress(run.id, { kind: "blocker", text: "遇到权限限制", nowMs: t0 + 21_000 }, { minIntervalMs: 15_000, maxUpdates: 2 });
  assert.equal(critical.recorded, true);
  assert.equal(store.getRun(run.id)?.progressUpdates?.length, 2);
  assert.ok(store.getRun(run.id)?.progressUpdates?.some((u) => u.kind === "blocker" && u.text === "遇到权限限制"));

  // Clearing outputPreview (delta: null) must not advance lastVisibleAt
  const beforeClear = store.activeProgressCandidates().find((c) => c.id === run.id);
  assert.ok(beforeClear);
  assert.equal(beforeClear.input, "请分析这份数据");
  await new Promise((r) => setTimeout(r, 25));
  store.appendRunOutput(claim, "临时草稿", "replace");
  const afterDraft = store.activeProgressCandidates().find((c) => c.id === run.id);
  await new Promise((r) => setTimeout(r, 25));
  const submitted2 = store.submitSteering(run.id, localAdmin, 0, "steer-2", "换个角度", () => true);
  assert.ok(submitted2 && typeof submitted2 !== "string");
  store.agentStateOperation(claim, { operation: "steeringOffer", ids: [submitted2.receipt.id] }, () => [], true);
  assert.equal(store.getRun(run.id)?.outputPreview ?? null, null);
  const afterClear = store.activeProgressCandidates().find((c) => c.id === run.id);
  assert.equal(afterClear?.lastVisibleAt, afterDraft?.lastVisibleAt);
});

test("two hours of check-ins leave room for fresh findings and preserve blockers", t => {
  const store = new Store(":memory:");
  t.after(() => store.close());
  const bot = store.createBot("Monitor", "Keep working");
  const chat = store.createConversation(bot.id, "local-owner");
  const { run } = store.enqueue(bot.id, chat.id, "Analyze records", "quiet");
  store.claim();
  const start = Date.now();
  store.recordRunProgress(run.id, { kind: "blocker", text: "Source missing" });
  for (let i = 1; i <= 80; i++) {
    assert.equal(store.recordRunProgress(run.id, { kind: "checkin", text: "Checking records",
      dedupeKey: "quiet-" + i, nowMs: start + i * 90_000 }).recorded, true);
  }
  assert.equal(store.recordRunProgress(run.id, { kind: "result", text: "Recovered 37 records",
    nowMs: start + 7_201_000 }).recorded, true);
  const updates = store.getRun(run.id).progressUpdates;
  assert.deepEqual(updates.map(u => u.kind), ["blocker", "checkin", "checkin", "result"]);
  assert.equal(updates.at(-1).sequence, 82);
});

test("failed stop receipt rolls back cancellation and a replay never targets the next run", async t => {
  const path = join(await testDirectory(t, "stop-rollback-"), "state.sqlite");
  let store = new Store(path);
  t.after(() => store.close());
  const bot = store.createBot("Planner", "Help.");
  const chat = store.createConversation(bot.id, localAdmin.userId);
  const first = store.enqueue(bot.id, chat.id, "First", "first").run;
  const lease = store.claim();
  assert.equal(lease.id, first.id);
  const next = store.enqueue(bot.id, chat.id, "Next", "next").run;
  const cancel = () => store.handleActiveFollowUp(chat.id, bot.id, localAdmin, "same-key", "cancel");
  const insert = t.mock.method(store.conversations, "insert", () => { throw new Error("receipt unavailable"); });
  assert.throws(cancel, /receipt unavailable/);
  insert.mock.restore();
  assert.equal(store.getRun(first.id).state, "running");
  const receipt = cancel();
  assert.equal(receipt.dispatch.runs[0].id, first.id);
  assert.equal(store.getRun(first.id).state, "cancelled");
  store.releaseRunLease(lease);
  store.close();
  store = new Store(path);
  assert.equal(cancel().dispatch.reply.id, receipt.dispatch.reply.id);
  assert.equal(store.handleActiveFollowUp(chat.id, bot.id, localAdmin, "late", "cancel"), undefined);
  assert.equal(store.handleActiveFollowUp(chat.id, bot.id, localAdmin, "same-key", "status"),
    "idempotency_conflict");
  assert.equal(store.getRun(next.id).state, "queued");
  assert.equal(store.claim().id, next.id);
  store.db.prepare(`INSERT INTO tool_calls
    (id, run_id, continuation, interrupt_id, model_call_id, name, version, parameters, status, attempt, effect)
    VALUES ('write', ?, 'step', 'pause', 'call', 'save_text_artifact', '1', '{}', 'executing', ?, 'write')`
  ).run(next.id, store.getRun(next.id).attempt ?? 0);
  const uncertain = store.handleActiveFollowUp(chat.id, bot.id, localAdmin, "another-key", "cancel");
  assert.equal(uncertain.dispatch.runs[0].error, "tool_outcome_unknown");
  assert.match(uncertain.dispatch.reply.text, /outcome is unknown/);
});

test("throttling check-ins describe only the latest primary call of this attempt", async t => {
  const store = new Store(":memory:");
  const bot = store.createBot("Guide", "Assist.");
  const chat = store.createConversation(bot.id, localAdmin.userId);
  let now = Date.now();
  const session = createExecutionSession({
    store, runtime: {}, compressor: new RecentTurns(), memories: store.memories, retriever: stubRetriever,
    clock: () => now, progressPolicy: { checkinIntervalMs: 5000, minIntervalMs: 0 },
  });
  t.after(async () => { await session.close(); store.close(); });
  const { run } = store.enqueue(bot.id, chat.id, "请检查进展", chat.id, localAdmin);
  assert.equal(store.claim().id, run.id);
  const call = (usage, purpose = "agent", attempt = 0) => store.db.prepare(
    "INSERT INTO agent_model_calls(run_id,execution_id,call_id,attempt,purpose,usage,started_at) VALUES (?,?,?,?,?,?,?)"
  ).run(run.id, "execution", crypto.randomUUID(), attempt, purpose, JSON.stringify(usage), now);
  const limited = { status: "unknown", reason: "model_http_429", detail: "private" };
  const current = () => store.activeProgressCandidates().find(r => r.id === run.id);
  call(limited, "agent", 1);
  call(limited, "reply_opening");
  assert.equal(current().throttled, false);
  call(limited);
  now = Date.parse(current().startedAt) + 6000;
  session.queue.emitProgressCheckins();
  const [notice] = store.getRun(run.id).progressUpdates;
  assert.equal(notice.kind, "checkin");
  assert.ok(notice.text.includes("限流"));
  assert.ok(!notice.text.includes("private"));
  call({ status: "known" });
  assert.equal(current().throttled, false);
});
