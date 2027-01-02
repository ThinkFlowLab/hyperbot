import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { RecentTurns, WorkerUnavailable } from "../../packages/core/dist/index.js";
import { ToolResultPages } from "../../packages/execution/dist/tool-results.js";
import { Store } from "../../packages/persistence/dist/store.js";
import { createExecutionSession } from "../../packages/execution/dist/session.js";
import { HyperbotClient } from "../../packages/sdk/dist/index.js";
import { startFakeModel, modelReply } from "../support/openai.mjs";
import { writeProfile } from "../support/profiles.mjs";
import { testDirectory, spawnApi, spawnWorker } from "../support/process.mjs";

const stubRetriever = { async retrieve() { return []; } };

function pendingAction(store, runId) {
  const pause = store.tools.pause(runId);
  if (!pause) return undefined;
  for (const call of store.tools.calls(pause)) {
    const action = store.actions.get(call.id);
    if (action?.status === "pending") return action;
  }
  return undefined;
}

function waitFor(predicate, timeoutMs = 8_000) {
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

function createFixtureTools(state) {
  const defs = [
    {
      name: "write_note", version: "1", effect: "write", description: "Write a note once.",
      parameters: { type: "object", additionalProperties: false, required: ["text"], properties: { text: { type: "string" } } },
    },
    {
      name: "poll_job", version: "1", effect: "read", description: "Poll a job status.",
      parameters: { type: "object", additionalProperties: false, required: ["id"], properties: { id: { type: "string" } } },
    },
  ];
  return {
    definitions: () => defs,
    async execute(name, params) {
      if (name === "write_note") {
        state.writes.push(params.text);
        return { content: JSON.stringify({ saved: true, count: state.writes.length }) };
      }
      if (name === "poll_job") {
        state.polls++;
        return { content: state.pollReply(state.polls) };
      }
      throw new Error(`Unknown tool ${name}`);
    },
  };
}

test("multi-round continuation survives restart, keeps same runId, carries steering, and never repeats writes", async (t) => {
  const dir = await testDirectory(t, "run-continuation-restart-");
  const dbPath = join(dir, "state.sqlite");
  const longResult = "a".repeat(3500) + "final detail";
  const replies = new Map([
    [22, JSON.stringify({ stdout: '{"status":"error"}', exitCode: 0 })],
    [23, JSON.stringify({ status: "completed", exitCode: -9 })],
    [24, JSON.stringify({ message: "x".repeat(3500) + "diagnostic tail", status: "error" })],
    [25, longResult],
  ]);
  const toolState = { writes: [], polls: 0, pollReply: i => replies.get(i) ?? "ok" };
  const toolProvider = createFixtureTools(toolState);

  // Round 1: execute write_note, then hit iteration limit
  let store = new Store(dbPath);
  const bot = store.createBot("LongRunner", "Continue multi-step work safely.");
  store.tools.setEnabled(bot.id, "write_note", true);
  store.tools.setEnabled(bot.id, "poll_job", true);
  const conv = store.createConversation(bot.id, "local-owner");

  let r1Paused = false;
  const runtime1 = {
    async execute(request) {
      if (request.continuationCheckpoint) throw new WorkerUnavailable();
      r1Paused = true;
      return {
        protocol: 1, runId: request.runId, continuation: "c-r1",
        tools: [{ interruptId: "i-w1", callId: "tc-w1", name: "write_note", parameters: { text: "phase-1" } }],
      };
    },
    async resume(runId) {
      if (!toolState.polls) return {
        protocol: 1, runId, continuation: "c-reads",
        tools: Array.from({ length: 25 }, (_, i) => ({
          interruptId: "i-r" + i, callId: "tc-r" + i, name: "poll_job", parameters: { id: String(i) },
        })),
      };
      return { protocol: 1, runId, output: "Phase 1 summary: note saved.", finalizedAtLimit: true };
    },
  };
  let session = createExecutionSession({
    store, runtime: runtime1, compressor: new RecentTurns(), memories: store.memories,
    retriever: stubRetriever, toolProviders: [toolProvider], continuationPolicy: { maxRounds: 3 },
  });
  let closed = false;
  t.after(async () => { if (!closed) { await session.close(); store.close(); } });
  await session.prepare();

  const { run } = store.enqueue(bot.id, conv.id, "Complete multi-phase task", "req-cont-1");
  // Auto-approve write_note when it pauses
  const approveLoop = (async () => {
    const pending = await waitFor(() => pendingAction(store, run.id));
    store.resolveAction(pending, { decision: "approve" }, { id: "local-owner" });
    session.queue.wake();
  })();
  session.queue.wake();
  await approveLoop;

  // Wait for round 1 to checkpoint and requeue
  const checkpointed = await waitFor(() => store.latestContinuationCheckpoint(run.id));
  assert.equal(checkpointed.round, 1);
  assert.deepEqual(checkpointed.progressUpdates, [], "Automatic check-ins are not findings");
  assert.equal(r1Paused, true);
  assert.equal(toolState.polls, 25);
  const updates = store.progressUpdatesFor(run.id);
  assert.deepEqual(updates.map((u) => u.kind), ["checkin"]);
  assert.doesNotMatch(updates[0].text, /16|poll_job/, "A truncated window cannot give an exact count");
  assert.equal(toolState.writes.length, 1);
  // Stop before round 2 executes to simulate restart between rounds
  await session.close();
  // Verify public event stream hides internal continuation checkpoint events
  const publicEvents = store.conversationEventsAfter(conv.id, 0);
  assert.ok(publicEvents.every((e) => e.type !== "run.continuation_checkpoint"));
  assert.equal(store.progressUpdatesFor(run.id).some((u) => /round|continuation|续跑|第.*轮/i.test(u.text)), false, "Automatic continuation must remain silent to users");
  store.close();

  // Reopen store and run Round 2 under the same runId
  store = new Store(dbPath);
  const receipt = store.latestContinuationCheckpoint(run.id).completedTools.at(-1);
  assert.equal(receipt.name, "poll_job");
  assert.equal(receipt.summary.includes("final detail"), false);
  assert.ok(receipt.resultId);
  const [nested, exited, failed] = store.latestContinuationCheckpoint(run.id).completedTools.slice(-4);
  assert.equal(nested.reportedFailure, undefined);
  assert.equal(exited.reportedFailure, true);
  assert.equal(failed.ok, true, "The tool replied and the diagnostic remains available");
  assert.equal(failed.reportedFailure, true);
  assert.equal(failed.summary.includes("error"), false);
  assert.equal(checkpointed.completedTools.filter(t => t.resultId).length, 2);
  const diagnostic = async runId => JSON.parse((await new ToolResultPages(store).execute(undefined,
    { result_id: failed.resultId, offset: 0, find: "diagnostic tail" }, { runId, signal: t.signal })).content);
  assert.ok((await diagnostic(run.id)).text.includes("diagnostic tail"));
  assert.equal((await diagnostic(randomUUID())).error, "tool_result_unavailable");
  const read = async runId => JSON.parse((await new ToolResultPages(store).execute(undefined,
    { result_id: receipt.resultId, offset: 0, find: "final detail" }, { runId, signal: t.signal })).content);
  assert.ok((await read(run.id)).text.endsWith("final detail"));
  assert.equal((await read(randomUUID())).error, "tool_result_unavailable");
  assert.equal(toolState.polls, 25);
  let receivedCheckpoint;
  const runtime2 = {
    async execute(request) {
      receivedCheckpoint = request.continuationCheckpoint;
      return {
        protocol: 1, runId: request.runId, continuation: "c-r2",
        tools: [{ interruptId: "i-w2", callId: "tc-w2", name: "write_note", parameters: { text: "phase-1" } }],
      };
    },
    async resume(runId, _continuation, [receipt]) {
      assert.equal(receipt.ok, true);
      if (receipt.interruptId === "i-w2") {
        assert.deepEqual(JSON.parse(receipt.content), { saved: true, count: 1 });
        return {
          protocol: 1, runId, continuation: "c-r2-new",
          tools: [{ interruptId: "i-w3", callId: "tc-w3", name: "write_note", parameters: { text: "phase-2" } }],
        };
      }
      assert.deepEqual(JSON.parse(receipt.content), { saved: true, count: 2 });
      return { protocol: 1, runId, output: "All phases complete." };
    },
  };
  session = createExecutionSession({
    store, runtime: runtime2, compressor: new RecentTurns(), memories: store.memories,
    retriever: stubRetriever, toolProviders: [toolProvider], continuationPolicy: { maxRounds: 3 },
  });
  await session.prepare();
  session.queue.wake();
  const next = await waitFor(() => pendingAction(store, run.id));
  assert.deepEqual(next.parameters, { text: "phase-2" });
  store.resolveAction(next, { decision: "approve" }, { id: "local-owner" });
  session.queue.wake();

  const done = await waitFor(() => {
    const current = store.getRun(run.id);
    return current?.state === "succeeded" ? current : null;
  });
  assert.equal(done.id, run.id);
  assert.equal(done.output, "All phases complete.");
  assert.equal(receivedCheckpoint.round, 1);
  assert.equal(receivedCheckpoint.previousSummary, "Phase 1 summary: note saved.");
  assert.ok(receivedCheckpoint.completedTools.some((t) => t.name === "write_note" && t.effect === "write" && t.ok));
  assert.deepEqual(toolState.writes, ["phase-1", "phase-2"]);
  closed = true;
  await session.close();
  store.close();
});

test("a rejected progress payload cannot veto the next tool round", async (t) => {
  const dir = await testDirectory(t, "run-continuation-preflight-");
  const store = new Store(join(dir, "state.sqlite"));
  const bot = store.createBot("Recovery", "Finish the work.");
  const conv = store.createConversation(bot.id, "local-owner");
  let rounds = 0;
  const session = createExecutionSession({
    store,
    runtime: {
      async execute({ runId }) {
        if (++rounds === 2) return { protocol: 1, runId, output: "Verified." };
        return {
          protocol: 1, runId, continuation: "bad-progress",
          tools: [{ interruptId: "i-progress", callId: "tc-progress", name: "report_progress", parameters: {} }],
        };
      },
      async resume(runId) {
        return { protocol: 1, runId, output: "Still working.", finalizedAtLimit: true };
      },
    },
    compressor: new RecentTurns(),
    memories: store.memories,
    retriever: stubRetriever,
    continuationPolicy: { maxRounds: 1 },
  });
  t.after(async () => { await session.close(); store.close(); });
  await session.prepare();
  const { run } = store.enqueue(bot.id, conv.id, "Finish", "req-progress");
  session.queue.wake();
  const done = await waitFor(() => store.getRun(run.id)?.state === "succeeded" ? store.getRun(run.id) : null);
  const [rejected] = store.tools.calls({ runId: run.id, continuation: "bad-progress" });
  assert.equal(rejected.status, "denied");
  assert.equal(rejected.effect, null);
  assert.equal(done.output, "Verified.");
  assert.equal(done.continuationRound, 1);
});

test("denied approval and round cap stop automatic continuation", async (t) => {
  const dir = await testDirectory(t, "run-continuation-stops-");
  const store = new Store(join(dir, "state.sqlite"));
  const bot = store.createBot("StopRunner", "Respect stops.");
  store.tools.setEnabled(bot.id, "write_note", true);
  const conv = store.createConversation(bot.id, "local-owner");
  const toolProvider = createFixtureTools({ writes: [], polls: 0, pollReply: () => "ok" });

  // Subcase 1: denied approval prevents continuation even if finalizedAtLimit is true
  let deniedExecs = 0;
  const session = createExecutionSession({
    store,
    runtime: {
      async execute(request) {
        deniedExecs++;
        if (request.input === "denied-case") {
          return {
            protocol: 1, runId: request.runId, continuation: "c-deny",
            tools: [{ interruptId: "i-d1", callId: "tc-d1", name: "write_note", parameters: { text: "blocked" } }],
          };
        }
        return { protocol: 1, runId: request.runId, output: `Round ${deniedExecs}`, finalizedAtLimit: true };
      },
      async resume(runId) {
        return { protocol: 1, runId, output: "Stopped after denial.", finalizedAtLimit: true };
      },
    },
    compressor: new RecentTurns(),
    memories: store.memories,
    retriever: stubRetriever,
    toolProviders: [toolProvider],
    continuationPolicy: { maxRounds: 1 },
  });
  t.after(async () => { await session.close(); store.close(); });
  await session.prepare();

  const { run: deniedRun } = store.enqueue(bot.id, conv.id, "denied-case", "req-deny-1");
  session.queue.wake();
  const pending = await waitFor(() => pendingAction(store, deniedRun.id));
  store.resolveAction(pending, { decision: "deny", reason: "No write" }, { id: "local-owner" });
  session.queue.wake();
  const deniedDone = await waitFor(() => store.getRun(deniedRun.id)?.state === "succeeded" ? store.getRun(deniedRun.id) : null);
  assert.equal(deniedDone.output, "Stopped after denial.");
  assert.equal(deniedExecs, 1);

  // Subcase 2: maxRounds=1 allows exactly 1 continuation (2 total executions) then settles
  deniedExecs = 0;
  const { run: capRun } = store.enqueue(bot.id, conv.id, "cap-case", "req-cap-1");
  session.queue.wake();
  const capDone = await waitFor(() => store.getRun(capRun.id)?.state === "succeeded" ? store.getRun(capRun.id) : null);
  assert.equal(capDone.output, "Round 2");
  assert.equal(deniedExecs, 2);
});

test("cross-tool cycle detection allows changing polls and stops unchanged loops with a blocker", async (t) => {
  const dir = await testDirectory(t, "run-continuation-cycle-");
  const store = new Store(join(dir, "state.sqlite"));
  const bot = store.createBot("PollRunner", "Poll carefully.");
  store.tools.setEnabled(bot.id, "poll_job", true);
  const conv = store.createConversation(bot.id, "local-owner");

  let mode = "changing";
  const toolState = {
    writes: [], polls: 0,
    pollReply: (n) => (mode === "changing" ? `status-${n}` : "unchanged-status"),
  };
  const warningsSeen = [];
  let steps = 0;
  function batch() {
    const tools = [{ interruptId: "i-" + steps, callId: "tc-" + steps, name: "poll_job", parameters: { id: "job-1" } }];
    if (mode !== "stuck") tools.push({
      interruptId: "report-" + steps, callId: "rp-" + steps, name: "report_progress",
      parameters: { kind: "result", summary: "Checked observation " + steps },
    });
    return tools;
  }
  const session = createExecutionSession({
    store,
    runtime: {
      async execute(request) {
        steps = 1;
        return {
          protocol: 1, runId: request.runId, continuation: "c-poll-1",
          tools: batch(),
        };
      },
      async resume(runId, _cont, replies) {
        if (replies[1]) assert.equal(typeof JSON.parse(replies[1].content).recorded, "boolean");
        if (replies[0].content.includes("[Loop warning:")) warningsSeen.push(steps);
        if (steps > 5) return { protocol: 1, runId, output: "Polling succeeded." };
        steps++;
        return {
          protocol: 1, runId, continuation: `c-poll-${steps}`,
          tools: batch(),
        };
      },
    },
    compressor: new RecentTurns(),
    memories: store.memories,
    retriever: stubRetriever,
    toolProviders: [createFixtureTools(toolState)],
    continuationPolicy: { maxRounds: 3 },
  });
  t.after(async () => { await session.close(); store.close(); });
  await session.prepare();

  // Changing poll results succeed across 6 identical calls
  const { run: pollRun } = store.enqueue(bot.id, conv.id, "Poll until ready", "req-poll-ok");
  session.queue.wake();
  const pollDone = await waitFor(() => store.getRun(pollRun.id)?.state === "succeeded" ? store.getRun(pollRun.id) : null);
  assert.equal(pollDone.output, "Polling succeeded.");
  assert.equal(warningsSeen.length, 0);

  // Unchanged results warn at 3 and stop cleanly at 5 with a blocker progress update
  mode = "stuck";
  const { run: stuckRun } = store.enqueue(bot.id, conv.id, "Poll stuck job", "req-poll-stuck");
  session.queue.wake();
  const stuckDone = await waitFor(() => store.getRun(stuckRun.id)?.state === "succeeded" ? store.getRun(stuckRun.id) : null);
  assert.deepEqual(warningsSeen, [3]);
  assert.match(stuckDone.output, /Stopped repeated tool loop: poll_job/);
  const blockers = store.progressUpdatesFor(stuckRun.id).filter((u) => u.kind === "blocker");
  assert.equal(blockers.length, 1);
  assert.match(blockers[0].text, /poll_job/);

  // Varying progress acknowledgments must not mask a stalled operation.
  mode = "reporting";
  warningsSeen.length = 0;
  const { run } = store.enqueue(bot.id, conv.id, "Check job and report", "req-poll-report");
  session.queue.wake();
  const done = await waitFor(() => store.getRun(run.id)?.state === "succeeded" && store.getRun(run.id));
  assert.deepEqual(warningsSeen, [3]);
  assert.equal(steps, 5);
  assert.match(done.output, /Stopped repeated tool loop: poll_job/);
  const checkpoint = store.buildContinuationCheckpoint(done, 1, 3, done.output);
  assert.deepEqual(checkpoint.completedTools.map(t => t.name), Array(5).fill("poll_job"));
  assert.ok(checkpoint.progressUpdates.includes("Checked observation 1"));
});

test("native Worker multi-round continuation automatically continues under the same runId", { timeout: 60_000 }, async (t) => {
  const directory = await testDirectory(t, "run-continuation-native-");
  let modelCalls = 0;
  let sawCheckpoint = false, reminderCount = 0, summaryCalls = 0;
  let silentStart = false, batchedUpdate = false, useLastSlot = false;
  const model = await startFakeModel(t, (body, res) => {
    modelCalls++;
    const id = `cont-call-${modelCalls}`;
    const serialized = JSON.stringify(body.messages);
    if (useLastSlot) {
      if (body.tools?.length) {
        if (modelCalls < 11) assert.ok(!serialized.includes("Last round."));
        if (modelCalls === 14) {
          assert.ok(serialized.includes("One tool iteration remains."));
          assert.ok(!serialized.includes("Do not call any more tools"));
        }
        return modelReply(res, body, { role: "assistant", content: null, tool_calls: [
          { id, type: "function", function: { name: "lookup", arguments: JSON.stringify({ i: modelCalls }) } },
        ] }, { id, model: "cont-fixture" });
      }
      const completed = body.messages.some(m => m.role === "tool" && m.content.includes("Item 14"));
      return modelReply(res, body, { role: "assistant", content: completed ? "Verified last item." : "Continue checking." },
        { id, model: "cont-fixture" });
    }
    if (silentStart && serialized.includes("continuation_checkpoint")) {
      assert.ok(serialized.includes("No finding has been shared"));
      if (!batchedUpdate) {
        batchedUpdate = true;
        return modelReply(res, body, { role: "assistant", content: null, tool_calls: [
          { id: "update", type: "function", function: { name: "report_progress",
            arguments: JSON.stringify({ kind: "result", summary: "Four items checked. Verifying the last item." }) } },
          { id: "verify", type: "function", function: { name: "lookup", arguments: '{"i":5}' } },
        ] }, { id, model: "cont-fixture" });
      }
      assert.ok(body.messages.some(m => m.role === "tool" && m.tool_call_id === "verify"));
      return modelReply(res, body, { role: "assistant", content: "Five items verified." }, { id, model: "cont-fixture" });
    }
    if (serialized.includes("continuation_checkpoint")) {
      assert.ok(serialized.includes("Report only new findings"));
      assert.ok(!serialized.includes("No finding has been shared"));
      if (!sawCheckpoint) {
        sawCheckpoint = true;
        return modelReply(res, body, { role: "assistant", content: null,
          tool_calls: [1, 2, 3, 4].map(i => ({ id: "lookup-" + i, type: "function",
            function: { name: "lookup", arguments: JSON.stringify({ i }) } })) },
        { id, model: "cont-fixture" });
      }
      reminderCount = body.messages.filter(m => m.role === "user" &&
        String(m.content).includes("call report_progress before the next step")).length;
      return modelReply(res, body, { role: "assistant", content: "Finished in continuation round 2." },
        { id, model: "cont-fixture" });
    }
    if (!body.tools?.length || serialized.includes("Do not call any more tools")) {
      assert.ok(serialized.includes("verified outcomes and remaining work"));
      assert.equal(body.tools?.length ?? 0, 0);
      summaryCalls++;
      return modelReply(res, body, { role: "assistant", content: "Round 1 partial summary." },
        { id, model: "cont-fixture" });
    }
    if (silentStart) {
      return modelReply(res, body, { role: "assistant", content: null, tool_calls: [
        { id, type: "function", function: { name: "lookup", arguments: JSON.stringify({ i: modelCalls }) } },
      ] }, { id, model: "cont-fixture" });
    }
    // Distinct tool calls so cycle detector does not trigger
    return modelReply(res, body, {
      role: "assistant", content: null,
      tool_calls: [{ id, type: "function", function: { name: "report_progress", arguments: JSON.stringify({ kind: "result", summary: `Step ${modelCalls} done` }) } }],
    }, { id, model: "cont-fixture" });
  });

  const apiToken = randomUUID();
  const workerToken = randomUUID();
  const worker = await spawnWorker(t, workerToken, { name: "cont-fixture", url: model.url, key: "local-fixture" });
  const extension = join(directory, "cont-ext.mjs");
  const source = new URL("../../packages/agent-core/dist/index.js", import.meta.url).href;
  await writeFile(extension, `import { nativeFinalizationPlugin, nativeToolIterationsPlugin, nativeContinuationRoundsPlugin } from ${JSON.stringify(source)};
    const registered = { id: "registered-tools" };
    const lookup = { id: "lookup", version: "1", contributes: [registered], activate(host) {
      host.contribute(registered, {
        definitions: () => [{ name: "lookup", version: "1", effect: "read", description: "Read one item.",
          parameters: { type: "object", properties: { i: { type: "integer" } }, required: ["i"] } }],
        async execute(_, { i }) { return { content: "Item " + i }; },
      });
    } };
    export default { apiVersion: 1, id: "cont-fixture", version: "1",
      plugins: [lookup, nativeToolIterationsPlugin(4), nativeFinalizationPlugin, nativeContinuationRoundsPlugin(2)] };`);
  const profile = await writeProfile(directory, [extension], [], "personal");
  const host = await spawnApi(t, worker, { api: apiToken, worker: workerToken }, join(directory, "state.sqlite"), { HYPERBOT_PROFILE: profile });
  const client = new HyperbotClient(host.address, apiToken);
  const bot = await client.createBot("ContBot", "Work across continuation rounds.", { enabledTools: ["lookup"] });
  const chat = await client.createConversation(bot.id);
  const run = await client.sendMessage(chat.id, "Run a multi-round task", randomUUID());
  const result = await client.waitForRun(run.id, undefined, AbortSignal.timeout(45_000));
  assert.equal(result.id, run.id);
  assert.equal(result.state, "succeeded", `error=${result.error}\n${worker.diagnostics()}\n${host.diagnostics?.() ?? ""}`);
  assert.equal(result.output, "Finished in continuation round 2.", worker.diagnostics());
  assert.equal(sawCheckpoint, true, "Round 2 should receive continuation_checkpoint from host");
  assert.equal(summaryCalls, 1, "Reuse the native final call for the handoff");
  assert.equal(result.continuationRound, 1);
  assert.equal(result.progressUpdates.length, 4);
  assert.equal(reminderCount, 1, "Four parallel results in the new round should trigger one reminder");

  // A separate conversation crosses the same boundary with receipts but no visible finding.
  silentStart = true;
  modelCalls = 0;
  const second = await client.createConversation(bot.id);
  const next = await client.sendMessage(second.id, "Verify five items", randomUUID());
  const verified = await client.waitForRun(next.id, undefined, AbortSignal.timeout(45_000));
  assert.equal(verified.state, "succeeded", verified.error);
  assert.equal(verified.output, "Five items verified.");
  assert.equal(verified.continuationRound, 1);
  assert.equal(summaryCalls, 2);
  assert.equal(modelCalls, 7, "Four reads, native summary, update with final read, then answer");
  assert.deepEqual(verified.progressUpdates.filter(u => u.kind !== "checkin").map(u => u.text),
    ["Four items checked. Verifying the last item."]);

  // Exhaust both continuation rounds and use the last action for verification.
  useLastSlot = true;
  modelCalls = 0;
  const third = await client.createConversation(bot.id);
  const last = await client.sendMessage(third.id, "Check all items", randomUUID());
  const final = await client.waitForRun(last.id, undefined, AbortSignal.timeout(45_000));
  assert.equal(final.state, "succeeded", final.error);
  assert.equal(final.continuationRound, 2);
  assert.equal(final.output, "Verified last item.");
  assert.equal(modelCalls, 15, "Four tools and one native final call per round");
});

test("continuation exposes continuationRound, passes remaining rounds, and replaces prior preview cleanly", async (t) => {
  const dir = await testDirectory(t, "run-cont-ux-");
  const store = new Store(join(dir, "state.sqlite"));
  const bot = store.createBot("ContUX", "Continue cleanly.");
  const conv = store.createConversation(bot.id, "local-owner");

  const remainingSeen = [];
  const previewsDuringRounds = [];
  let roundCalls = 0;
  const runtime = {
    async execute(request, target) {
      roundCalls++;
      remainingSeen.push(request.continuationRemainingRounds);
      if (roundCalls === 1) {
        target?.onOutput?.("Scratch from round 1.");
        previewsDuringRounds.push(store.getRun(request.runId)?.outputPreview);
        return { protocol: 1, runId: request.runId, output: "Round 1 checkpoint.", finalizedAtLimit: true };
      }
      assert.equal(store.getRun(request.runId)?.continuationRound, 1);
      assert.equal(store.listRuns(conv.id)[0]?.continuationRound, 1);
      assert.equal(store.getRun(request.runId)?.outputPreview ?? null, null);
      target?.onOutput?.("Fresh round 2 reply.");
      previewsDuringRounds.push(store.getRun(request.runId)?.outputPreview);
      return { protocol: 1, runId: request.runId, output: "Fresh round 2 reply." };
    },
  };

  const session = createExecutionSession({
    store, runtime, compressor: new RecentTurns(), memories: store.memories, retriever: stubRetriever,
    continuationPolicy: { maxRounds: 2 },
  });
  t.after(async () => { await session.close(); store.close(); });
  await session.prepare();

  const { run } = store.enqueue(bot.id, conv.id, "Multi-round preview check", "req-cont-ux-1");
  session.queue.wake();
  const done = await waitFor(() => {
    const r = store.getRun(run.id);
    return r?.state === "succeeded" ? r : null;
  });
  assert.equal(done.output, "Fresh round 2 reply.");
  assert.equal(done.continuationRound, 1);
  assert.deepEqual(remainingSeen, [2, 1]);
  assert.deepEqual(previewsDuringRounds, ["Scratch from round 1.", "Fresh round 2 reply."]);
});
