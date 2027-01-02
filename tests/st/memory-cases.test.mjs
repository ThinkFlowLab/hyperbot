import assert from "node:assert/strict";
import test from "node:test";
import { english, chinese, topics, corrections, unrelated, recallMiss } from "../support/memory-cases.mjs";
import { eligibleStatements } from "../../packages/persistence/dist/memory-eligibility.js";

test("the live memory corpus is distinct, grounded and eligible before model selection", () => {
  assert.deepEqual([english, chinese, topics, corrections, unrelated].map(rows => rows.length), [30, 20, 30, 20, 15]);
  const facts = new Set([...english, ...chinese]);
  assert.equal(facts.size, 50);
  for (const rows of [english, chinese]) {
    for (let i = 0; i < rows.length; i += 3) {
      const batch = rows.slice(i, i + 3);
      assert.deepEqual(eligibleStatements(batch.join("\n")), batch);
    }
  }
  for (const text of [...facts, ...corrections.flat()]) assert.deepEqual(eligibleStatements(text), [text]);
  const queries = new Set(unrelated);
  for (const [text, query] of topics) {
    assert.ok(facts.has(text));
    assert.notEqual(query, text);
    queries.add(query);
  }
  assert.equal(queries.size, 45);
  assert.equal(new Set(corrections.flat()).size, 40);
});

test("conflict review can outlive the two-second control timeout", async t => {
  const { WorkerRuntime } = await import("../../packages/agent-core/dist/worker-runtime.js");
  const { setTimeout: sleep } = await import("node:timers/promises");
  const runtime = new WorkerRuntime(new URL("http://localhost"), "fixture");
  t.mock.method(globalThis, "fetch", async (url, { signal, body }) => {
    assert.equal(url.pathname, "/internal/v1/review-memory");
    await sleep(2100, undefined, { signal });
    return Response.json({ protocol: 1, runId: JSON.parse(body).runId, kind: "skip" });
  });
  assert.deepEqual(await runtime.reviewMemory("I prefer tea.", ["I prefer coffee."]), { kind: "skip" });
});

test("LongMemEval separates evidence from labels, chat roles and judge input", async t => {
  const { seed, prompt, select } = await import("../support/long-memory.mjs");
  const { Store } = await import("../../packages/persistence/dist/store.js");
  const { localAdmin } = await import("../../packages/persistence/dist/access.js");
  const store = new Store(":memory:");
  t.after(() => store.close());
  const q = { question_type: "multi-session", question_id: "hidden", question: "Where?",
    answer: "gold", haystack_dates: ["2023/11/01 (Wed) 12:30"], haystack_sessions: [[
      { role: "assistant", content: "travel list", has_answer: true }, { role: "user", content: "travel date" }]] };
  const bot = seed(store, q);
  const chat = store.createConversation(bot, localAdmin.userId);
  const { run } = store.enqueue(bot, chat.id, q.question, "key", localAdmin);
  store.claim();
  const turns = store.previousTurns(run.id, { query: "travel" });
  assert.deepEqual(turns.map(t => [t.input, t.output]), [["travel date", ""], ["", "travel list"]]);
  assert.equal(turns[0].at, "2023-11-01T12:30:00.000Z");
  assert.doesNotMatch(JSON.stringify(turns), /gold|hidden|has_answer/);
  const abs = { ...q, question_id: "x_abs" };
  assert.equal(prompt([null,null,null,null,"{} {} {}"], abs, "{}"), "Where? gold {}");
  assert.equal(select([...Array(20).fill(q), abs], false).length, 13);
});

test("LongMemEval requires a visible verdict even when the gateway spends tokens on reasoning", async t => {
  const { judge } = await import("../support/long-memory.mjs");
  const model = { name: "deepseek-flash", url: "https://example.invalid/v1", key: "dummy" };
  const observations = [];
  let verdict = "no";
  t.mock.method(globalThis, "fetch", async (url, init) => {
    const body = JSON.parse(init.body);
    observations.push([url, init.redirect, body.thinking, body.messages]);
    if (verdict === "busy") return new Response("private response", { status: 503 });
    if (verdict === "network") throw new Error("private response");
    if (verdict === "broken") return new Response("private response");
    const clipped = body.max_tokens <= 1024 || verdict === "truncated";
    return Response.json({ choices: [{ finish_reason: clipped ? "length" : "stop",
      message: { content: clipped ? "" : verdict, reasoning_content: "yes" } }] });
  });
  const run = () => judge(model, "original template");
  assert.deepEqual(await run(), { correct: false });
  assert.deepEqual(observations, [["https://example.invalid/v1/chat/completions", "error", { type: "disabled" },
    [{ role: "user", content: "original template" }]]]);
  verdict = "Yes.";
  assert.deepEqual(await run(), { correct: true });
  for (const [value, error] of [["busy", "http_503"], ["truncated", "truncated"], ["network", "transport"],
    ["broken", "malformed"], ["yesterday", "missing_verdict"], [null, "missing_verdict"]]) {
    verdict = value;
    assert.deepEqual(await run(), { error });
  }
});

test("LongMemEval retries only rejected judge calls under the original deadline", async t => {
  const { judge } = await import("../support/long-memory.mjs");
  const requests = [];
  const replies = [
    new Response("private", { status: 429, headers: { "retry-after-ms": "1" } }),
    new Response("private", { status: 429, headers: { "retry-after": "0" } }),
    Response.json({ choices: [{ message: { content: "No" } }] }),
  ];
  t.mock.method(globalThis, "fetch", async (url, init) => {
    requests.push(init);
    return replies.shift();
  });
  const retries = {};
  const verdict = await judge({ url: "https://example.invalid" }, "original answer", retries);
  assert.deepEqual(verdict, { correct: false });
  assert.equal(requests.length, 3);
  assert.deepEqual(retries, { http_429: 2 });
  for (const request of requests) {
    assert.equal(request.signal, requests[0].signal);
    assert.equal(request.body, requests[0].body);
  }
});

test("LongMemEval respects judge retry limits, provider opt-out and abort", async t => {
  const { judge } = await import("../support/long-memory.mjs");
  const controller = new AbortController();
  t.mock.method(AbortSignal, "timeout", () => controller.signal);
  let calls, headers;
  t.mock.method(globalThis, "fetch", async () => {
    calls++;
    return new Response("private", { status: 429, headers });
  });
  const run = () => judge({ url: "https://example.invalid" }, "original answer");
  for (const [value, expected] of [
    [{ "retry-after": "0" }, 3],
    [{ "x-should-retry": "false", "retry-after": "0" }, 1],
    [{ "retry-after": "120" }, 1],
    [{ "retry-after-ms": "-1" }, 1],
    [{ "retry-after-ms": "21000" }, 1],
  ]) {
    headers = value;
    calls = 0;
    assert.deepEqual(await run(), { error: "http_429" });
    assert.equal(calls, expected);
  }
  calls = 0;
  headers = {};
  const pending = run();
  setImmediate(() => controller.abort());
  assert.deepEqual(await pending, { error: "timeout" });
  assert.equal(calls, 1);
});

test("LongMemEval distinguishes timeouts and run failures without exposing provider messages", async t => {
  const { runFailure, judge } = await import("../support/long-memory.mjs");
  const failed = { state: "failed", error: "execution_failed" };
  for (const reason of ["model_http_429", "model_http_5xx", "model_transport", "output_truncated", "model_context_overflow"]) {
    assert.equal(runFailure({ ...failed, lastModelFailure: reason }), reason);
  }
  assert.equal(runFailure(failed), "execution_failed");
  const limited = { ...failed, error: "agent_iteration_limit" };
  assert.equal(runFailure(limited), "agent_iteration_limit");
  assert.equal(runFailure({ ...limited, lastModelFailure: "model_http_429" }), "model_http_429");
  assert.equal(runFailure({ ...limited, lastModelFailure: "model_http_429 private" }), "agent_iteration_limit");
  assert.equal(runFailure({ state: "cancelled" }), "cancelled");
  assert.equal(runFailure({ state: "failed", error: "continuation_unavailable" }), "continuation_unavailable");
  assert.equal(runFailure({ ...failed, lastModelFailure: "model_http_429 private" }), "failed");
  assert.equal(runFailure({ state: "failed", error: "private token", lastModelFailure: "model_http_429" }), "failed");
  assert.equal(runFailure({ state: "interrupted", error: "worker_timeout" }), "worker_timeout");
  assert.equal(runFailure({ state: "interrupted", error: "worker_timeout private" }), "failed");
  assert.equal(runFailure({ state: "failed", error: "agent_context_unfit" }), "agent_context_unfit");
  assert.equal(runFailure({ state: "failed", error: "model_http_524" }), "model_http_524");
  assert.equal(runFailure({ state: "succeeded", output: " " }), "empty");
  assert.equal(runFailure({ state: "succeeded", output: "Answer" }), undefined);
  const controller = new AbortController();
  t.mock.method(AbortSignal, "timeout", () => controller.signal);
  t.mock.method(globalThis, "fetch", async () => { controller.abort(); throw new Error("private response"); });
  assert.deepEqual(await judge({ url: "https://example.invalid" }, "private"), { error: "timeout" });
});

test("synthetic recall diagnostics distinguish capture from indexing and ranking", () => {
  const text = "Private preference";
  const captured = new Set([text]);
  const empty = new Map();
  assert.equal(recallMiss(text, new Set(), [], empty), "notCaptured");
  assert.equal(recallMiss(text, captured, [], empty), "notCandidate");
  assert.equal(recallMiss(text, captured, [{ text, tags: [] }], empty), "notRecalledWithoutTags");
  const candidates = [{ text, tags: ["sensitive"] }];
  assert.equal(recallMiss(text, captured, candidates, empty), "notRecalledWithTags");
  assert.equal(recallMiss(text, captured, candidates, new Map([[text, "id"]])), null);
});

test("an interrupted live batch retains safe progress, never a partial score or another attempt", async t => {
  const { memoryStep } = await import("../support/memory-report.mjs");
  const { WorkerInterrupted } = await import("../../packages/core/dist/index.js");
  const { testDirectory } = await import("../support/process.mjs");
  const { readFile } = await import("node:fs/promises");
  const dir = await testDirectory(t, "hb-memory-report-");
  const env = { MEMORY_REPORT: dir + "/report", GITHUB_STEP_SUMMARY: dir + "/summary" };
  const progress = { stats: { english: { passed: 29, total: 30 } }, failures: ["english-3"], emptyBatches: [], recallMisses: {} };
  assert.deepEqual(await memoryStep("english", 1, 3, async () => [2], progress, env), [2]);
  await assert.rejects(readFile(env.MEMORY_REPORT), { code: "ENOENT" });
  for (const [error, reason] of [[new WorkerInterrupted("worker_timeout", new Error("private")), "worker_timeout"],
    [new Error("private"), "execution_error"], [new DOMException("private", "TimeoutError"), "deadline"]]) {
    let calls = 0;
    await assert.rejects(memoryStep("chinese", 7, 3, async () => { calls++; throw error; }, progress, env), /No score/);
    assert.equal(calls, 1);
    const result = JSON.parse(await readFile(env.MEMORY_REPORT, "utf8"));
    assert.deepEqual(result, { ...progress, complete: false, evaluated: 30, expected: 115,
      interruption: { group: "chinese", first: 7, count: 3, reason } });
    assert.doesNotMatch(await readFile(env.GITHUB_STEP_SUMMARY, "utf8"), /private/);
  }
});

test("LongMemEval cancels only the expired attempt and never trades a timeout for a score", async () => {
  const { awaitMemoryRun } = await import("../support/long-memory.mjs");
  const calls = [], totals = {};
  const run = { id: "private", attempt: 2 };
  for (const fail of [false, true]) {
    const controller = new AbortController();
    const client = {
      async waitForRun(id, observe, signal) {
        assert.equal(id, run.id);
        observe({ type: "run.state_changed", state: "running" });
        observe({ type: "run.output_changed", change: "sensitive" });
        controller.abort(new DOMException("private", "TimeoutError"));
        signal.throwIfAborted();
      },
      async cancelRun(...args) {
        calls.push(args);
        if (fail) throw Error("private");
        return { state: "cancelled" };
      },
    };
    await assert.rejects(awaitMemoryRun(client, run, totals, controller.signal), { name: "TimeoutError" });
  }
  assert.deepEqual(calls, [["private", 2], ["private", 2]]);
  assert.deepEqual(totals, { output_cancelled: 1, output_unconfirmed: 1 });
  const clean = { waitForRun: async () => run, cancelRun: () => assert.fail() };
  assert.equal(await awaitMemoryRun(clean, run, totals), run);
});

test("an expired evaluation frees the only Worker slot for the next question", { timeout: 60000 }, async t => {
  const { awaitMemoryRun } = await import("../support/long-memory.mjs");
  const { launchStack } = await import("../support/process.mjs");
  const { startFakeModel, modelReply } = await import("../support/openai.mjs");
  const started = Promise.withResolvers(), closed = Promise.withResolvers();
  let first = true;
  const model = await startFakeModel(t, (body, response) => {
    if (first) {
      first = false;
      response.once("close", closed.resolve);
      started.resolve();
      return;
    }
    modelReply(response, body, { role: "assistant", content: "Ready" }, { id: "next", model: "fixture" });
  });
  const { client } = await launchStack(t, { database: ":memory:", profile: "application",
    model: { name: "fixture", url: model.url, key: "fixture" }, env: { server: { HYPERBOT_MAX_ACTIVE_RUNS: "1" } } });
  const bot = await client.createBot("Guide", "Answer briefly.");
  const chat = await client.createConversation(bot.id);
  const run = await client.sendMessage(chat.id, "Wait here", crypto.randomUUID());
  await started.promise;
  const deadlines = {};
  await assert.rejects(awaitMemoryRun(client, run, deadlines, AbortSignal.timeout(250)), { name: "TimeoutError" });
  assert.equal((await client.getRun(run.id)).state, "cancelled");
  assert.deepEqual(Object.values(deadlines), [1]);
  await closed.promise;
  const next = await client.sendMessage(chat.id, "Continue now", crypto.randomUUID());
  assert.equal((await awaitMemoryRun(client, next, deadlines, AbortSignal.timeout(12000))).state, "succeeded");
});

test("a stalled memory provider can recover within one Worker extraction deadline", { timeout: 60000 }, async t => {
  const { spawnWorker } = await import("../support/process.mjs");
  const { startFakeModel, modelReply } = await import("../support/openai.mjs");
  const { WorkerRuntime } = await import("../../packages/agent-core/dist/worker-runtime.js");
  let calls = 0;
  const closed = Promise.withResolvers();
  const model = await startFakeModel(t, (body, response) => {
    if (++calls === 1) {
      response.once("close", closed.resolve);
      return;
    }
    assert.deepEqual(JSON.parse(body.messages.at(-1).content), ["I prefer tea."]);
    modelReply(response, body, { role: "assistant", content: '{"labels":["FACT"]}' },
      { id: "tea", model: "fixture" });
  });
  const token = crypto.randomUUID();
  const worker = await spawnWorker(t, token, { name: "fixture", url: model.url, key: "fixture" });
  const runtime = new WorkerRuntime(new URL(worker.address), token);
  assert.deepEqual(await runtime.extractMemory(["I prefer tea."], AbortSignal.timeout(39000)), [0]);
  await closed.promise;
  assert.equal(calls, 2);
});

test("two stalled extractions report both unknown attempts before the Worker deadline", { timeout: 60000 }, async t => {
  const { spawnWorker } = await import("../support/process.mjs");
  const { startFakeModel, serveFixture } = await import("../support/openai.mjs");
  const { WorkerRuntime } = await import("../../packages/agent-core/dist/worker-runtime.js");
  const receipts = [];
  const host = await serveFixture(t, async (request, response) => {
    const { operation, modelCallId, usage } = JSON.parse(Buffer.concat(await Array.fromAsync(request)));
    receipts.push({ operation, modelCallId, status: usage?.status });
    response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({
      value: operation === "admit" ? true : null,
    }));
  });
  const model = await startFakeModel(t, () => {});
  const token = crypto.randomUUID();
  const worker = await spawnWorker(t, token, { name: "fixture", url: model.url, key: "fixture" });
  const runtime = new WorkerRuntime(new URL(worker.address), token);
  const grant = { url: host + "/internal/v1/agent-state", token: "a".repeat(64) };
  await assert.rejects(runtime.extractMemory(["I prefer tea."], AbortSignal.timeout(39000), undefined, grant),
    { code: "worker_timeout" });
  assert.equal(model.requests.length, 2);
  assert.deepEqual(receipts.map(r => [r.operation, r.status]), [
    ["admit", undefined], ["report", "unknown"], ["admit", undefined], ["report", "unknown"],
  ]);
  assert.equal(receipts[0].modelCallId, receipts[1].modelCallId);
  assert.equal(receipts[2].modelCallId, receipts[3].modelCallId);
  assert.notEqual(receipts[0].modelCallId, receipts[2].modelCallId);
});

test("same-turn private and group update vectors remain eligible before model selection", () => {
  const vectors = [
    [false, ["My favorite color is green.", "Correction: my favorite color is purple."]],
    [false, ["我常住南京。", "更正一下，我的常住地是苏州。"]],
    [false, ["My usual lunch is at noon.", "I commute by train.", "My usual lunch is now at 1pm."]],
    [false, ["My preferred airport is SFO.", "Today only, fly me out of Oakland."]],
    [false, ["I live in Berlin.", "I now live in Madrid.", "Please don’t store this."]],
    [true, ["We agreed to use blue labels.", "Correction: we agreed to use orange labels."]],
    [true, ["团队决定周一开周会。", "更正，团队决定周五开周会。"]],
    [true, ["We decided to use green for approvals.", "We decided to use red for rejections."]],
    [true, ["We agreed to meet weekly.", "Keep this off the record."]],
  ];
  for (const [group, records] of vectors) {
    assert.deepEqual(eligibleStatements(records.join("\n"), group), records);
  }
});

test("concurrent LongMemEval answers wait behind a throttled grade, including its retry", async t => {
  const { createGrader } = await import("../support/long-memory.mjs");
  const calls = [];
  const first = Promise.withResolvers();
  t.mock.method(globalThis, "fetch", async (_, init) => {
    calls.push(JSON.parse(init.body).messages[0].content);
    if (calls.length === 1) return first.promise;
    return Response.json({ choices: [{ message: { content: calls.length === 2 ? "No" : "Yes" } }] });
  });
  const retries = {};
  const grade = createGrader({ url: "https://example.invalid" }, retries);
  const a = grade("a"), b = grade("b");
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(calls, ["a"]);
  first.resolve(new Response("", { status: 429, headers: { "retry-after-ms": "1" } }));
  assert.deepEqual(await Promise.all([a, b]), [{ correct: false }, { correct: true }]);
  assert.deepEqual(calls, ["a", "a", "b"]);
  assert.deepEqual(retries, { http_429: 1 });
});

test("a rejected LongMemEval grade releases the queue for the next answer", async t => {
  const { createGrader } = await import("../support/long-memory.mjs");
  const grade = createGrader({ url: "https://example.invalid" }, {});
  t.mock.method(globalThis, "fetch", async () => Response.json({ choices: [{ message: { content: "Yes" } }] }));
  await assert.rejects(grade(1n), TypeError);
  assert.deepEqual(await grade("next"), { correct: true });
});

test("scheduled LongMemEval doubles each category and retains weekly coverage", async () => {
  const { execFileSync } = await import("node:child_process");
  const source = `
    import { select } from "./tests/support/long-memory.mjs";
    import assert from "node:assert/strict";
    const rows = Array.from({ length: 30 }, (_, i) => ({
      question_id: String(i), question_type: "multi-session"
    }));
    const all = rows.concat(rows.map(q => ({ ...q, question_id: q.question_id + "_abs" })));
    assert.equal(new Set(select(all, false)).size, 48);
    assert.equal(new Set(select(all, true)).size, 60);
  `;
  execFileSync(process.execPath, ["--input-type=module", "-e", source], {
    env: { ...process.env, BENCH_MODE: "sample" },
  });
});

test("failed history imports leave no partially searchable session in the benchmark", async t => {
  const { seed } = await import("../support/long-memory.mjs");
  const { Store } = await import("../../packages/persistence/dist/store.js");
  const store = new Store(":memory:");
  t.after(() => store.close());
  const first = [{ role: "user", content: "First" }, { role: "assistant", content: "Confirmed" }];
  const transcript = { haystack_dates: ["2026/01/01 12:00", "2026/01/02 12:00"],
    haystack_sessions: [first, [...first, { role: "invalid" }]] };
  assert.throws(() => seed(store, transcript), { message: "Unexpected transcript role" });
  assert.equal(store.db.get("SELECT count(*) AS n FROM runs").n, 1);
  assert.equal(store.db.get("SELECT count(*) AS n FROM messages").n, 2);
  assert.equal(store.db.get("SELECT count(*) AS n FROM chat_fts WHERE chat_fts MATCH 'Confirmed'").n, 1);
});
