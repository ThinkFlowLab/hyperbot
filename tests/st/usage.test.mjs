import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { Sqlite } from "../../packages/persistence/dist/database.js";
import { Store } from "../../packages/persistence/dist/store.js";
import { HyperbotClient } from "../../packages/sdk/dist/index.js";
import { serveFixture, startFakeModel, modelReply, startModelStream } from "../support/openai.mjs";
import { testDirectory, launchStack, spawnApi, spawnWorker, stop } from "../support/process.mjs";
import { usageProfile } from "../support/usage.mjs";
import { runFailure } from "../support/long-memory.mjs";
import { lastAgentCall } from "../support/gaia-run-evidence.mjs";

test("a rejected model call records a bounded reason without copying provider text", { timeout: 45_000 }, async t => {
  const database = join(await testDirectory(t, "model-rejection-"), "usage.sqlite");
  const upstream = await startFakeModel(t, (_body, response) => {
    response.writeHead(402, { "content-type": "application/json" });
    response.end(JSON.stringify({ error: { message: "private provider text", type: "billing" } }));
  });
  const { client, server } = await launchStack(t, { model: { name: "fixture", url: upstream.url }, database, profile: "application" });
  const bot = await client.createBot("Analyst", "Answer briefly.");
  const chat = await client.createConversation(bot.id);
  const run = await client.sendMessage(chat.id, "Confirm", randomUUID());
  const done = await client.waitForRun(run.id, undefined, t.signal);
  assert.deepEqual([done.state, done.error, done.lastModelFailure], ["failed", "execution_failed", "model_http_402"]);
  assert.deepEqual((await client.runSummary(run.id)).run, done);
  assert.deepEqual((await client.runs()).items[0].run, done);
  assert.deepEqual((await client.listRuns(chat.id))[0], done);
  assert.deepEqual((await client.conversationRunSnapshot(chat.id)).runs[0], done);
  assert(!JSON.stringify(done).includes("private provider text"));
  const db = new DatabaseSync(database);
  try {
    const row = db.prepare("SELECT usage FROM agent_model_calls WHERE run_id = ? AND purpose = 'agent'").get(run.id);
    const usage = JSON.parse(row.usage);
    assert.equal(usage.status, "unknown");
    assert.equal(usage.reason, "model_http_402");
    assert.equal(lastAgentCall(db, run.id), "model_http_402");
    assert(!row.usage.includes("private provider text"));
    const update = db.prepare("UPDATE agent_model_calls SET usage = ?, attempt = ?, purpose = ? WHERE run_id = ?");
    for (const [reason, attempt, purpose, expected] of [
      ["model_http_503", 0, "agent", "model_http_5xx"], ["model_http_429", 0, "agent", "model_http_429"],
      ["model_transport", 0, "agent", "model_transport"], ["model_timeout", 0, "agent", "model_timeout"],
      ["model_http_401 private", 0, "agent"], ["model_http_403", 1, "agent"], ["model_timeout", 0, "reply_opening"],
    ]) {
      update.run(JSON.stringify({ status: "unknown", reason }), attempt, purpose, run.id);
      assert.equal((await client.getRun(run.id)).lastModelFailure, expected);
    }
    update.run(row.usage, 0, "agent", run.id);
    db.prepare(`INSERT INTO agent_model_calls(run_id,execution_id,call_id,attempt,purpose,usage,started_at)
      VALUES (?, 'new', 'new', 0, 'agent', '{"status":"known"}', ?)`).run(run.id, Date.now());
    assert.equal((await client.getRun(run.id)).lastModelFailure, undefined);
    db.prepare("UPDATE agent_model_calls SET usage = 'invalid' WHERE run_id = ? AND call_id = 'new'").run(run.id);
    assert.equal((await client.getRun(run.id)).lastModelFailure, undefined);
  } finally { db.close(); }

  const app = await client.createApplication("Room reader", ["groups"]);
  const user = await client.createUser("Member");
  const room = await client.createGroup("Research");
  await client.addGroupMember(room.id, "bot", bot.id);
  await client.addGroupMember(room.id, "user", user.id);
  const { runs: [groupRun] } = await client.postMessage(room.id, { input: "Confirm", mentionedBotIds: [bot.id] }, randomUUID());
  assert.equal((await client.waitForRun(groupRun.id, undefined, t.signal)).lastModelFailure, "model_http_402");
  const member = new HyperbotClient(server.address, await client.issueAppCredential(app.id, user.id));
  const otherApp = new HyperbotClient(server.address, await client.issueAppCredential(app.id, "local-owner"));
  for (const reader of [member, otherApp]) {
    assert.equal((await reader.getRun(groupRun.id)).lastModelFailure, undefined);
    assert.equal((await reader.runSummary(groupRun.id)).run.lastModelFailure, undefined);
    await assert.rejects(reader.runUsage(groupRun.id), { status: 404 });
  }
  const { runs: [peer] } = await member.postMessage(room.id, { input: "Confirm", mentionedBotIds: [bot.id] }, randomUUID());
  assert.equal((await member.waitForRun(peer.id, undefined, t.signal)).lastModelFailure, "model_http_402");
  assert.equal((await otherApp.getRun(peer.id)).lastModelFailure, undefined);
});

test("model caps reserve calls across concurrent runs and retain scoped usage after a restart", { timeout: 40_000 }, async (t) => {
  const folder = await testDirectory(t, "hyperbot-caps-");
  const database = join(folder, "usage.sqlite");
  const store = new Store(database);
  let limited, responseBudget, memoryBot, measuredMemoryBot, attemptBot, historic;
  try {
    limited = store.createBot("Call cap", "Answer briefly.");
    responseBudget = store.createBot("Token cap", "Answer briefly.");
    memoryBot = store.createBot("Memory cap", "Answer briefly.");
    store.setMemoryCapture(memoryBot.id, true);
    measuredMemoryBot = store.createBot("Measured memory", "Answer briefly.");
    store.setMemoryCapture(measuredMemoryBot.id, true);
    attemptBot = store.createBot("Attempt cap", "Ask a question before answering.", undefined, null, ["ask_user"]);
    historic = store.enqueue(limited.id, null, "Earlier run", randomUUID()).run;
    const execution = store.claim();
    store.finish(historic.id, "succeeded", "Earlier reply", null);
    store.releaseRunLease(execution);
  } finally { store.close(); }
  const legacy = new DatabaseSync(database);
  try {
    legacy.prepare("INSERT INTO agent_model_calls (run_id, execution_id, call_id, usage, attempt, started_at) VALUES (?, ?, ?, ?, 1, 0)")
      .run(historic.id, randomUUID(), "historical-call", JSON.stringify({ status: "known", input_tokens: 9, output_tokens: 3 }));
  } finally { legacy.close(); }
  const profile = await usageProfile(folder, { bots: {
    [limited.id]: [{ period: "day", calls: 1 }],
    [responseBudget.id]: [{ period: "month", tokens: 1 }],
    [memoryBot.id]: [{ period: "day", calls: 0, automatedOnly: true }],
    [attemptBot.id]: [{ period: "attempt", calls: 1 }],
  } });
  const messages = [];
  const upstream = await startFakeModel(t, (body, response) => {
    messages.push(body.messages);
    const fixture = { id: randomUUID(), model: "usage-fixture" };
    const usage = { prompt_tokens: 4, completion_tokens: 2, total_tokens: 6, prompt_tokens_details: { cached_tokens: 3 } };
    const limitPause = body.messages.some(({ content }) => content === "Pause before the attempt cap");
    if (body.stream) {
      const stream = startModelStream(response, fixture);
      if (limitPause) {
        stream.write({ tool_calls: [{ index: 0, id: "ask-before-cap", type: "function",
          function: { name: "ask_user", arguments: JSON.stringify({ question: "Continue?" }) } }] });
      } else stream.write({ content: "Done." });
      stream.finish(limitPause ? "tool_calls" : "stop", usage);
    } else {
      const content = JSON.stringify(body.messages).includes("[HX-1]")
        ? JSON.stringify({ user_profile: ["Use the title Pine for setup instructions. [HX-1]"] }) : "Done.";
      modelReply(response, body, { role: "assistant", content }, { ...fixture, usage });
    }
  });
  const token = "hyperbot-model-usage-owner-fixture";
  const workerToken = "hyperbot-model-usage-worker-fixture";
  async function launch() {
    const worker = await spawnWorker(t, workerToken, { name: "usage-fixture", url: upstream.url });
    const server = await spawnApi(t, worker, { api: token, worker: workerToken }, database, {
    HYPERBOT_PROFILE: profile, HYPERBOT_MAX_ACTIVE_RUNS: "4",
  });
    return { worker, server, client: new HyperbotClient(server.address, token) };
  }
  let { worker, server, client } = await launch();
  const complete = (run) => client.waitForRun(run.id, undefined, AbortSignal.timeout(9_000));
  const submit = (bot, text) => client.createRun(bot.id, text, randomUUID());
  assert((await client.capabilities()).features.includes("model-usage"));
  const historicalUsage = (await client.runUsage(historic.id)).totals;
  assert.deepEqual([historicalUsage.measuredCalls, historicalUsage.inputTokens, historicalUsage.outputTokens], [1, 9, 3]);
  assert.equal(historicalUsage.cachedInputTokens, null);
  assert.equal((await client.usage()).totals.calls, 0);
  const pair = await Promise.all(["First concurrent call", "Second concurrent call"].map((input) => submit(limited, input)));
  const completed = await Promise.all(pair.map(complete));
  const accepted = completed.find(({ state }) => state === "succeeded");
  assert(accepted, worker.diagnostics());
  assert.equal(completed.filter(({ error }) => error === "model_budget_exceeded").length, 1);
  assert.equal(messages.length, 1);
  const calls = await client.usage({ botId: limited.id, groupBy: "model" });
  assert.equal(calls.totals.calls, 1);
  assert.equal(calls.totals.cachedInputTokens, 3);
  assert.equal(calls.totals.deniedCalls, 1);
  assert.equal(calls.buckets[0].key, "usage-fixture");
  assert.equal((await client.runUsage(accepted.id, 0)).totals.measuredCalls, 1);
  assert(calls.totals.inputTokens > 0 && calls.totals.outputTokens > 0);
  const trace = await Array.fromAsync(client.executionEvents(accepted.id));
  const usageEvent = trace.find(({ type, usage }) => type === "model.usage_reported" && usage.status === "known");
  assert(usageEvent);
  assert(trace.some(({ type, callId }) => type === "model.call_started" && callId === usageEvent.callId));
  assert.deepEqual(usageEvent.usage, { status: "known", inputTokens: calls.totals.inputTokens, outputTokens: calls.totals.outputTokens });

  const memorySource = await client.createConversation(memoryBot.id);
  const note = await client.sendMessage(memorySource.id, "I always prefer the title Forest for my setup instructions.", randomUUID());
  assert.equal((await complete(note)).state, "succeeded");
  const deadline = AbortSignal.timeout(7_000);
  let receipt;
  while (!(receipt = (await client.runUsage(note.id)).buckets.find(({ key }) => key === "memory_capture")?.deniedCalls)) {
    await sleep(40, undefined, { signal: deadline });
  }
  assert.equal(receipt, 1);
  assert.equal((await client.listMemories(memoryBot.id)).length, 0);
  assert.equal(messages.length, 2, "a capped memory helper must not reach the provider");

  assert.equal((await complete(await submit(responseBudget, "Give one measured response"))).state, "succeeded");
  const blocked = await complete(await submit(responseBudget, "This input is beyond the reported token cap"));
  assert.equal(blocked.error, "model_budget_exceeded");
  assert((await Array.fromAsync(client.executionEvents(blocked.id))).some(({ type }) => type === "model.call_denied"));
  assert.equal(messages.length, 3);

  const measuredChat = await client.createConversation(measuredMemoryBot.id);
  const measuredNote = await client.sendMessage(measuredChat.id, "I always prefer the title Pine for my setup instructions.", randomUUID());
  assert.equal((await complete(measuredNote)).state, "succeeded");
  const captured = AbortSignal.timeout(7_000);
  while (!(await client.listMemories(measuredMemoryBot.id)).length) await sleep(40, undefined, { signal: captured });
  const memoryTotals = (await client.runUsage(measuredNote.id)).buckets.find(({ key }) => key === "memory_capture");
  assert.equal(memoryTotals.cachedInputTokens, 3);
  assert.deepEqual([memoryTotals.measuredCalls, memoryTotals.inputTokens, memoryTotals.outputTokens], [1, 4, 2]);
  assert.equal(messages.length, 5);

  const user = await client.createUser("Another owner");
  const app = await client.createApplication("Usage fixture app", ["bots"]);
  const foreign = new HyperbotClient(server.address, await client.issueAppCredential(app.id, user.id));
  assert.equal((await foreign.usage()).totals.calls, 0);
  await assert.rejects(foreign.runUsage(accepted.id), { status: 404 });
  await assert.rejects(client.usage({ from: "2026-02-31", to: "2026-03-04" }), { status: 400, code: "invalid_usage_query" });
  await assert.rejects(client.runUsage(accepted.id, -1), { status: 400, code: "invalid_run_attempt" });

  await stop(server.child);
  await stop(worker.child);
  ({ worker, server, client } = await launch());
  const again = await complete(await submit(limited, "The day cap survives restart"));
  assert.equal(again.error, "model_budget_exceeded");
  assert.equal(messages.length, 5);
  const summary = await client.usage({ botId: limited.id, groupBy: "purpose" });
  assert.equal(summary.totals.calls, 1);
  assert.equal(summary.totals.deniedCalls, 2);
  assert.equal(summary.buckets[0].key, "agent");

  const parked = await submit(attemptBot, "Pause before the attempt cap");
  let action;
  const parkedDeadline = AbortSignal.timeout(7_000);
  while (!(action = (await client.listActions(parked.id))[0])) await sleep(40, undefined, { signal: parkedDeadline });
  await client.resolveAction(action.id, { decision: "answer", text: "Continue." });
  assert.equal((await complete(parked)).error, "model_budget_exceeded");
  const attempt = (await client.runUsage(parked.id, 0)).totals;
  assert.deepEqual([attempt.calls, attempt.deniedCalls], [1, 1]);
  assert.equal(messages.length, 6);

});

test("a monthly user token limit stops a second Bot after reported usage", { timeout: 40_000 }, async t => {
  const folder = await testDirectory(t, "user-tokens-");
  const profile = await usageProfile(folder, { users: { "local-owner": [{ period: "month", tokens: 6 }] } });
  const upstream = await startFakeModel(t, (body, response) => {
    const options = { id: randomUUID(), model: "user-tokens" };
    const usage = { prompt_tokens: 4, completion_tokens: 2, total_tokens: 6 };
    if (body.stream) {
      const stream = startModelStream(response, options);
      stream.write({ content: "Done." });
      stream.finish("stop", usage);
    } else {
      modelReply(response, body, { role: "assistant", content: "Done." }, { ...options, usage });
    }
  });
  const { client } = await launchStack(t, { model: { name: "user-tokens", url: upstream.url },
    database: join(folder, "usage.sqlite"), profile });
  async function submit(name) {
    const bot = await client.createBot(name, "Answer briefly.");
    const run = await client.createRun(bot.id, "Confirm", randomUUID());
    return client.waitForRun(run.id, undefined, t.signal);
  }
  assert.equal((await submit("Writer")).state, "succeeded");
  assert.equal((await submit("Analyst")).error, "model_budget_exceeded");
  const { totals } = await client.usage();
  assert.equal(totals.inputTokens + totals.outputTokens, 6);
  assert.equal(totals.deniedCalls, 1);
  assert.equal(upstream.requests.length, 1);
});

test("an interrupted usage report recovers once without repeating inference", { timeout: 45_000 }, async t => {
  const database = join(await testDirectory(t, "usage-interruption-"), "usage.sqlite");
  const model = await startFakeModel(t, (body, response) => {
    const stream = startModelStream(response, { id: randomUUID(), model: "fixture" });
    stream.write({ content: "Done." });
    stream.finish("stop", { prompt_tokens: 8, completion_tokens: 2, total_tokens: 10, prompt_cache_hit_tokens: 3 });
  });
  const tokens = { api: randomUUID(), worker: randomUUID() };
  const worker = await spawnWorker(t, tokens.worker, { name: "fixture", url: model.url });
  const reports = [];
  let host, fault;
  // Forward the original grant to the real host, cutting only the usage report.
  const callback = await serveFixture(t, async (request, response) => {
    const body = Buffer.concat(await Array.fromAsync(request));
    const { operation, afterCount } = JSON.parse(body);
    const reporting = operation === "report";
    if (reporting) {
      reports.push(body.toString());
      if (fault === "persistent" || (fault === "before" && reports.length === 1)) return response.destroy();
    }
    // Forward cancellation of the Worker's steering wait so the proxy never
    // leaves a long poll behind when the fixture shuts down the real host.
    const wait = operation === "steeringPull" && afterCount != null ? new AbortController() : undefined;
    if (wait) {
      if (response.destroyed) return;
      response.once("close", () => wait.abort());
    }
    try {
      const result = await fetch(host, { method: "POST", body, signal: wait?.signal,
        headers: { authorization: request.headers.authorization, "content-type": "application/json" } });
      const data = await result.text();
      if (reporting && fault === "after" && reports.length === 1) return response.destroy();
      response.writeHead(result.status, { "content-type": "application/json" }).end(data);
    } catch (error) {
      if (!wait?.signal.aborted || error.name !== "AbortError") throw error;
    }
  });
  const address = await serveFixture(t, async (request, response) => {
    const headers = new Headers();
    for (const key of ["authorization", "content-type", "accept", "x-hyperbot-execution-id", "x-hyperbot-worker-id"]) {
      if (request.headers[key]) headers.set(key, request.headers[key]);
    }
    let body = request.method === "POST" ? Buffer.concat(await Array.fromAsync(request)) : undefined;
    if (request.url === "/internal/v1/execute") {
      const payload = JSON.parse(body);
      host = payload.agentHost.url;
      payload.agentHost.url = callback + "/internal/v1/agent-state";
      body = JSON.stringify(payload);
    }
    const result = await fetch(new URL(request.url, worker.address), { method: request.method, headers, body });
    response.writeHead(result.status, { "content-type": result.headers.get("content-type") });
    for await (const chunk of result.body) response.write(chunk);
    response.end();
  });
  const server = await spawnApi(t, { address }, tokens, database);
  const client = new HyperbotClient(server.address, tokens.api);
  const bot = await client.createBot("Reporter", "Answer briefly.");
  for (fault of ["none", "before", "after", "persistent"]) {
    reports.length = 0;
    const calls = model.requests.length;
    const run = await client.createRun(bot.id, "Return only Done.", randomUUID());
    const done = await client.waitForRun(run.id, undefined, t.signal);
    assert.deepEqual([done.state, done.output], ["succeeded", "Done."], fault);
    assert.equal(model.requests.length - calls, 1, fault);
    assert.equal(reports.length, fault === "none" ? 1 : 2, fault);
    assert.equal(new Set(reports).size, 1, "the call ID and receipt must stay identical");
    const { calls: admitted, measuredCalls, unreportedCalls, inputTokens, cachedInputTokens, outputTokens }
      = (await client.runUsage(run.id)).totals;
    assert.equal(admitted, 1, fault);
    assert.deepEqual([measuredCalls, unreportedCalls, inputTokens, cachedInputTokens, outputTokens],
      fault === "persistent" ? [0, 1, 0, null, 0] : [1, 0, 8, 3, 2], fault);
    const db = new DatabaseSync(database, { readOnly: true });
    try {
      const timings = db.prepare("SELECT COUNT(*) AS n FROM step_timing WHERE kind = 'model' AND run_id = ?").get(run.id);
      assert.equal(timings.n, fault === "persistent" ? 0 : 1, fault);
    } finally { db.close(); }
  }
});

test("context overflow is distinct from throttling and later turns recover", { timeout: 60000 }, async t => {
  let failure;
  const upstream = await startFakeModel(t, (body, response) => {
    if (!failure) return modelReply(response, body, { role: "assistant", content: "Recovered" },
      { id: randomUUID(), model: "fixture" });
    response.writeHead(failure.status, { "content-type": "application/json", "retry-after": "0" });
    response.end(JSON.stringify({ error: { code: failure.code, message: failure.message + " private diagnostic" } }));
  });
  const { client } = await launchStack(t, {
    model: { name: "fixture", url: upstream.url }, database: ":memory:", profile: "application",
  });
  const bot = await client.createBot("Analyst", "Answer briefly.");
  const chat = await client.createConversation(bot.id);
  async function send(input) {
    const run = await client.sendMessage(chat.id, input, randomUUID());
    return client.waitForRun(run.id, undefined, t.signal);
  }
  for (const [status, code, message, expected] of [
    [400, "context_length_exceeded", "input exceeds limit", "model_context_overflow"],
    [429, "bad_request", "Too many tokens in this context", "model_context_overflow"],
    [429, "rate_limit_exceeded", "Too many tokens per minute", "model_http_429"],
  ]) {
    failure = { status, code, message };
    const failed = await send("Test " + status);
    assert.deepEqual([failed.state, failed.lastModelFailure], ["failed", expected]);
    assert.equal(runFailure(failed), expected);
    assert.ok(!JSON.stringify(failed).includes("private diagnostic"));
    failure = null;
    assert.equal((await send("Try a short question.")).output, "Recovered");
  }
  assert.ok(!JSON.stringify(upstream.requests).includes("private diagnostic"));
});

async function sharedCooldown(t, rejections, headers, minimumDelay) {
  const busy = Promise.withResolvers();
  const received = [];
  const upstream = await startFakeModel(t, (body, response) => {
    received.push(performance.now());
    if (received.length <= rejections) {
      response.writeHead(429, { "content-type": "application/json", ...headers });
      response.end(JSON.stringify({ error: { code: "rate_limit_exceeded", message: "Rate limit exceeded." } }));
      if (received.length === rejections) busy.resolve();
      return;
    }
    modelReply(response, body, { role: "assistant", content: "Ready." }, { id: randomUUID(), model: "fixture" });
  });
  const { client } = await launchStack(t, {
    model: { name: "fixture", url: upstream.url }, database: ":memory:", profile: "application",
    env: { server: { HYPERBOT_MAX_ACTIVE_RUNS: "2" } },
  });
  const chats = await Promise.all(["First", "Second"].map(async name =>
    client.createConversation((await client.createBot(name, "Reply briefly.")).id)));
  const send = async chat => {
    const run = await client.sendMessage(chat.id, "Confirm.", randomUUID());
    return client.waitForRun(run.id, undefined, t.signal);
  };
  const first = send(chats[0]);
  await busy.promise;
  // Allow the first response to reach the Worker, then overlap the native retry.
  await sleep(200);
  const runs = await Promise.all([first, send(chats[1])]);
  assert.deepEqual(runs.map(run => run.output), ["Ready.", "Ready."]);
  assert.equal(received.length, rejections + 2);
  assert.ok(received[rejections] - received[rejections - 1] >= minimumDelay, "a second request arrived during the provider cooldown");
}

test("shared Worker model respects a provider cooldown before admitting a second Bot", { timeout: 45_000 }, t =>
  sharedCooldown(t, 1, { "retry-after-ms": "1500" }, 1450));

test("repeated 429s without a hint defer sibling admission and recover on the native retry", { timeout: 60_000 }, t =>
  sharedCooldown(t, 2, {}, 7900));

test("owner usage attributes child calls to their source and returns daily routine totals", { timeout: 45_000 }, async t => {
  const database = join(await testDirectory(t, "usage-sources-"), "usage.sqlite");
  const upstream = await startFakeModel(t, () => assert.fail("reporting must not invoke a model"));
  const { client } = await launchStack(t, { model: { name: "fixture", url: upstream.url }, database, profile: "application" });
  const bot = await client.createBot("Analyst", "Read.");
  const chat = await client.createConversation(bot.id);
  const group = await client.createGroup("Operations");
  const db = new Sqlite(database);
  t.after(() => db.close());
  const owner = db.prepare("SELECT owner_id FROM bots WHERE id=?").get(bot.id).owner_id;
  db.prepare(`INSERT INTO messages(id, conversation_id, author_kind, author_id, author_name, text, mentions, at)
    VALUES ('question', ?, 'user', ?, 'Owner', 'Test', '[]', '2026-03-01')`).run(chat.id, owner);
  const add = (id, { parent = null, room = null, message = null, trigger = null, day = 1, user = owner } = {}) => {
    db.prepare(`INSERT INTO runs(id,bot_id,input,state,request_key,owner_id,conversation_id,origin_message_id,
      parent_run_id,group_id,trigger_source,trigger_name) VALUES(?,?,'test','succeeded',?,?,?,?,?,?,?,'Morning')`)
      .run(id, bot.id, id, user, message ? chat.id : null, message, parent, room, trigger);
    db.prepare(`INSERT INTO agent_model_calls(run_id,execution_id,call_id,attempt,started_at,usage)
      VALUES(?,'e','c',0,?,?)`).run(id, Date.UTC(2026, 2, day), JSON.stringify({ status: "known", input_tokens: 7, output_tokens: 2 }));
  };
  add("private", { message: "question" });
  add("specialist", { day: 2 });
  db.run("INSERT INTO subagent_tasks(child_id,root_id,attempt,name,mode,role) VALUES('specialist','private',0,'r','spawn','review')");
  add("shared", { room: group.id });
  add("handoff", { parent: "shared" });
  add("scheduled", { trigger: "schedule", room: group.id });
  add("delivery", { parent: "scheduled", room: group.id, day: 2 });
  add("hook", { trigger: "webhook" });
  add("connector", { trigger: "composio" });
  add("task");
  add("outside", { day: 3 });
  add("hidden", { user: "other" });
  db.prepare(`INSERT INTO schedules(id,owner_id,name,bot_id,instruction,start_at_local,time_zone,cadence)
    VALUES('s',?,'Morning',?,'read','2026-03-01T00:00','UTC','daily')`).run(owner, bot.id);
  db.exec("INSERT INTO schedule_occurrences VALUES('o','s','once','2026-03-01','automatic','enqueued','scheduled')");
  db.prepare(`INSERT INTO webhooks(id,owner_id,name,bot_id,instruction,payload_fields,secret)
    VALUES('w',?,'Morning',?,'read','[]','fixture')`).run(owner, bot.id);
  db.exec("INSERT INTO webhook_deliveries VALUES('w','e','h','hook','2026-03-01')");
  db.prepare(`INSERT INTO connector_accounts(id,owner_id,toolkit,auth_config_id,remote_account_id,status,connected_at)
    VALUES('a',?,'test','auth','remote','active','2026-03-01')`).run(owner);
  db.prepare(`INSERT INTO connector_triggers(id,remote_id,connection_id,owner_id,trigger_slug,name,bot_id,instruction,payload_fields)
    VALUES('t','remote','a',?,'trigger','Morning',?,'read','[]')`).run(owner, bot.id);
  db.exec("INSERT INTO connector_trigger_deliveries VALUES('t','e','h','connector','2026-03-01')");
  const range = { from: "2026-03-01", to: "2026-03-02" };
  const counts = report => Object.fromEntries(report.buckets.map(b => [b.key, b.calls]));
  const source = await client.usage({ ...range, groupBy: "source", series: "day" });
  assert.deepEqual(counts(source), { user: 2, group: 2, routine: 4, task: 1 });
  assert.equal(source.totals.calls, 9);
  assert.equal(source.series.reduce((sum, b) => sum + b.inputTokens, 0), source.totals.inputTokens);
  assert.deepEqual(source.series.filter(b => b.day === range.to).map(b => b.key), ["routine", "user"]);
  assert.deepEqual(counts(await client.usage({ ...range, conversationId: chat.id, groupBy: "source" })), { user: 2 });
  for (const groupBy of ["bot", "model", "day", "purpose"]) {
    const daily = await client.usage({ ...range, groupBy, series: "day" });
    assert.equal(daily.series.reduce((sum, row) => sum + row.calls, 0), source.totals.calls);
    assert.deepEqual(daily.buckets, (await client.usage({ ...range, groupBy })).buckets);
  }
  const routine = () => client.usage({ ...range, groupBy: "routine", series: "day" });
  assert.deepEqual(counts(await routine()), { "schedule:s": 2, "composio:t": 1, "webhook:w": 1 });
  db.exec("DELETE FROM schedule_occurrences; DELETE FROM schedules");
  const after = await routine();
  assert.equal(after.totals.calls, 4);
  assert.equal(counts(after)["schedule:deleted:Morning"], 2);
  assert.equal((await client.usage(range)).series, undefined);
  assert.equal((await client.usage(range)).limits, undefined);
  assert.deepEqual((await client.usage({ ...range, series: "day" })).series.map(b => [b.key, b.calls]), [[null, 7], [null, 2]]);
  await assert.rejects(client.usage({ series: "week" }), { status: 400, code: "invalid_usage_query" });
});
