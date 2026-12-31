import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { redactSensitiveText, summarizeToolParameters } from "../../packages/persistence/dist/trajectory.js";
import { HyperbotClient, HyperbotHttpError } from "../../packages/sdk/dist/index.js";
import { modelReply, startFakeModel } from "../support/openai.mjs";
import { launchStack, testDirectory } from "../support/process.mjs";

test("trajectory redaction masks secrets and credentials while keeping safe summaries readable", () => {
  const rawSummary = summarizeToolParameters(JSON.stringify({
    command: "curl -H 'Authorization: Bearer super-secret-bearer-token' https://admin:topsecret@example.com/api",
    api_key: "sk-live-9876543210abcdef",
    githubToken: "ghp_1234567890abcdefghij",
    password: "my-db-password",
    path: "/workspace/README.md",
    limit: 25,
  }));
  assert(rawSummary, "Expected non-empty summary");
  assert(rawSummary.includes("/workspace/README.md"));
  assert(rawSummary.includes("limit=25"));
  assert(rawSummary.includes("[REDACTED]"));
  for (const secret of [
    "super-secret-bearer-token",
    "admin:topsecret",
    "sk-live-9876543210abcdef",
    "ghp_1234567890abcdefghij",
    "my-db-password",
  ]) {
    assert(!rawSummary.includes(secret), `Secret leaked into tool summary: ${secret}`);
  }

  const redactedText = redactSensitiveText(
    "Connect with password=hunter2 and sk-proj-1234567890abcdef -----BEGIN PRIVATE KEY-----\nMIIEvQIBADAN\n-----END PRIVATE KEY-----",
  );
  assert(!redactedText.includes("hunter2"));
  assert(!redactedText.includes("sk-proj-1234567890abcdef"));
  assert(!redactedText.includes("MIIEvQIBADAN"));
  assert(redactedText.includes("[REDACTED]"));
});

test("trajectory API returns normalized spans, KPIs, active step metadata, and enforces owner/conversation scoping", { timeout: 45_000 }, async (t) => {
  const database = join(await testDirectory(t, "trajectory-api-"), "trajectory.sqlite");
  const upstream = await startFakeModel(t, (body, response) => {
    modelReply(response, body, { role: "assistant", content: "Diagnostics complete." }, {
      id: "traj-reply",
      model: body.model,
      usage: { prompt_tokens: 120, completion_tokens: 45, total_tokens: 165 },
    });
  });

  const { client: admin, server } = await launchStack(t, {
    model: { name: "traj-fixture", url: upstream.url },
    database,
    profile: "application",
  });

  const owner = await admin.createUser("Owner");
  const other = await admin.createUser("Other User");
  const app = await admin.createApplication("Trajectory App", ["bots", "groups"]);
  const ownerCred = await admin.issueAppCredential(app.id, owner.id);
  const otherCred = await admin.issueAppCredential(app.id, other.id);
  const client = new HyperbotClient(server.address, ownerCred);
  const otherClient = new HyperbotClient(server.address, otherCred);

  const caps = await client.capabilities();
  assert(caps.features.includes("run-trajectory"), "Expected run-trajectory capability");

  const bot = await client.createBot("DiagBot", "Respond concisely.");
  const convA = await client.createConversation(bot.id);
  const convB = await client.createConversation(bot.id);

  // Execute one real run in convA and one in convB
  const runA = await client.sendMessage(convA.id, "Analyze latency with api_key=sk-secret-input-12345678", randomUUID());
  const doneA = await client.waitForRun(runA.id, undefined, t.signal);
  assert.equal(doneA.state, "succeeded");

  const runB = await client.sendMessage(convB.id, "Quick check", randomUUID());
  const doneB = await client.waitForRun(runB.id, undefined, t.signal);
  assert.equal(doneB.state, "succeeded");

  // Seed rich SQLite telemetry on runA (compaction, 7 tool calls with secrets, reconnect, steering, child subagent, >10s duration)
  // plus an active running run in convA to verify activeStep metadata.
  const db = new DatabaseSync(database);
  const activeRunId = `run-active-${randomUUID().slice(0, 8)}`;
  const childRunId = `run-child-${randomUUID().slice(0, 8)}`;
  try {
    const baseMs = Date.now() - 15_000;
    // Normalize runA events to deterministic 12.5s window with TTFT at +1800ms
    db.prepare("DELETE FROM events WHERE run_id = ?").run(runA.id);
    db.prepare("INSERT INTO events(run_id, state, at, kind) VALUES (?, 'queued', ?, 'run.state_changed')").run(runA.id, new Date(baseMs - 100).toISOString());
    db.prepare("INSERT INTO events(run_id, state, at, kind) VALUES (?, 'running', ?, 'run.state_changed')").run(runA.id, new Date(baseMs).toISOString());
    db.prepare("INSERT INTO events(run_id, state, at, kind, payload) VALUES (?, '', ?, 'run.output_changed', ?)")
      .run(runA.id, new Date(baseMs + 1_800).toISOString(), JSON.stringify({ kind: "append", text: "Hi" }));
    db.prepare("INSERT INTO events(run_id, state, at, kind) VALUES (?, 'succeeded', ?, 'run.state_changed')").run(runA.id, new Date(baseMs + 12_500).toISOString());

    // Add context_compaction model call + step_timing
    db.prepare(`INSERT INTO agent_model_calls(run_id, execution_id, call_id, usage, attempt, purpose, model_id, started_at, denied)
      VALUES (?, 'exec-1', 'compact-1', ?, 0, 'context_compaction', 'traj-fixture', ?, 0)`)
      .run(runA.id, JSON.stringify({ status: "known", input_tokens: 800, output_tokens: 150 }), baseMs + 200);
    db.prepare("INSERT OR REPLACE INTO step_timing(run_id, kind, step_id, started_ms, finished_ms) VALUES (?, 'model', 'exec-1/compact-1', ?, ?)")
      .run(runA.id, baseMs + 200, baseMs + 3_200);

    // Add 7 tool calls (triggers Loops >6 tools) including secret credentials in parameters
    for (let i = 0; i < 7; i++) {
      const tcId = `tc-${i}-${randomUUID().slice(0, 6)}`;
      const start = baseMs + 3_400 + i * 700;
      db.prepare(`INSERT INTO tool_calls(id, run_id, continuation, interrupt_id, model_call_id, name, version, parameters, status, content, attempt, effect)
        VALUES (?, ?, 'cont', ?, ?, 'local_bash', '1', ?, 'complete', 'ok', 0, 'write')`)
        .run(
          tcId,
          runA.id,
          `int-${i}`,
          `mc-${i}`,
          JSON.stringify({ cmd: `echo step-${i}`, token: "ghp_superSecretToolToken9999", authorization: "Bearer raw-secret-xyz" }),
        );
      db.prepare("INSERT OR REPLACE INTO step_timing(run_id, kind, step_id, started_ms, finished_ms) VALUES (?, 'tool', ?, ?, ?)")
        .run(runA.id, tcId, start, start + 600);
    }

    // Add worker_reconnect span
    db.prepare("INSERT OR REPLACE INTO step_timing(run_id, kind, step_id, started_ms, finished_ms) VALUES (?, 'worker_reconnect', 'exec-1', ?, ?)")
      .run(runA.id, baseMs + 8_500, baseMs + 8_900);

    // Add run_steering marker
    db.prepare(`INSERT INTO run_steering(id, run_id, attempt, request_key, text, created_at, offered_at, received_at)
      VALUES (?, ?, 0, ?, ?, ?, ?, ?)`)
      .run(
        `steer-${randomUUID().slice(0, 6)}`,
        runA.id,
        randomUUID(),
        "Please focus on compaction; password=do-not-expose",
        new Date(baseMs + 5_000).toISOString(),
        new Date(baseMs + 5_100).toISOString(),
        new Date(baseMs + 5_250).toISOString(),
      );

    // Add child subagent run linked via parent_run_id
    db.prepare(`INSERT INTO runs(id, bot_id, conversation_id, input, state, request_key, owner_id, application_id, parent_run_id)
      VALUES (?, ?, ?, 'Subagent check', 'succeeded', ?, ?, ?, ?)`)
      .run(childRunId, bot.id, convA.id, randomUUID(), owner.id, app.id, runA.id);
    db.prepare("INSERT INTO events(run_id, state, at, kind) VALUES (?, 'running', ?, 'run.state_changed')").run(childRunId, new Date(baseMs + 9_000).toISOString());
    db.prepare("INSERT INTO events(run_id, state, at, kind) VALUES (?, 'succeeded', ?, 'run.state_changed')").run(childRunId, new Date(baseMs + 11_500).toISOString());

    // Add an in-flight running run with an active tool call to verify activeStep
    const activeStart = Date.now() - 2_000;
    db.prepare(`INSERT INTO runs(id, bot_id, conversation_id, input, state, request_key, owner_id, application_id)
      VALUES (?, ?, ?, 'Live diagnostic task', 'running', ?, ?, ?)`)
      .run(activeRunId, bot.id, convA.id, randomUUID(), owner.id, app.id);
    db.prepare("INSERT INTO events(run_id, state, at, kind) VALUES (?, 'running', ?, 'run.state_changed')").run(activeRunId, new Date(activeStart).toISOString());
    const activeToolId = `tc-live-${randomUUID().slice(0, 6)}`;
    db.prepare(`INSERT INTO tool_calls(id, run_id, continuation, interrupt_id, model_call_id, name, version, parameters, status, attempt, effect)
      VALUES (?, ?, 'cont', 'int-live', 'mc-live', 'local_bash', '1', ?, 'executing', 0, 'write')`)
      .run(activeToolId, activeRunId, JSON.stringify({ cmd: "pytest -q", api_key: "sk-live-hidden-secret-999" }));
    db.prepare("INSERT OR REPLACE INTO step_timing(run_id, kind, step_id, started_ms, finished_ms) VALUES (?, 'tool', ?, ?, NULL)")
      .run(activeRunId, activeToolId, activeStart + 400);
  } finally {
    db.close();
  }

  // 1. Single run trajectory verification
  const trajA = await client.runTrajectory(runA.id);
  const serializedA = JSON.stringify(trajA);
  assert.equal(trajA.runId, runA.id);
  assert.equal(trajA.state, "succeeded");
  assert.equal(trajA.activeStep, null);
  assert.equal(trajA.ttftMs, 1_800);
  assert(trajA.durationMs >= 12_500, `Expected durationMs >= 12500, got ${trajA.durationMs}`);
  assert.equal(trajA.toolCalls, 7);
  assert.equal(trajA.compactionCalls, 1);
  assert.equal(trajA.steeringCount, 1);
  assert.equal(trajA.subagentCount, 1);
  assert.deepEqual(trajA.childRunIds, [childRunId]);
  assert(trajA.spans.some((s) => s.kind === "model" && s.category === "context_compaction" && s.durationMs === 3_000));
  assert(trajA.spans.some((s) => s.kind === "tool" && s.category === "local_bash" && s.durationMs === 600));
  assert(trajA.spans.some((s) => s.kind === "worker_reconnect" && s.durationMs === 400));
  assert(trajA.spans.some((s) => s.kind === "steering" && s.status === "received"));
  assert(trajA.spans.some((s) => s.kind === "subagent" && s.childRunId === childRunId));
  // Ensure no secrets leaked anywhere in trajectory response
  for (const leaked of ["sk-secret-input-12345678", "ghp_superSecretToolToken9999", "raw-secret-xyz", "do-not-expose"]) {
    assert(!serializedA.includes(leaked), `Secret leaked in /v1/runs/:id/trajectory: ${leaked}`);
  }

  // 2. Live activeStep verification
  const liveTraj = await client.runTrajectory(activeRunId);
  assert(liveTraj.activeStep, "Expected activeStep for running run");
  assert.equal(liveTraj.activeStep.kind, "tool");
  assert.equal(liveTraj.activeStep.category, "local_bash");
  assert.equal(liveTraj.activeStep.toolCount, 1);
  assert(liveTraj.activeStep.elapsedMs >= 1_000);
  assert(!JSON.stringify(liveTraj).includes("sk-live-hidden-secret-999"));

  // 3. Conversation-scoped report + summary KPIs + categories
  const reportA = await client.trajectory({ conversationId: convA.id });
  assert(reportA.runs.every((r) => r.conversationId === convA.id));
  assert(!reportA.runs.some((r) => r.runId === runB.id));
  assert.equal(reportA.summary.slowRuns, 1);
  assert.equal(reportA.summary.loopRuns, 1);
  assert.equal(reportA.summary.totalCompactions, 1);
  assert.equal(reportA.summary.totalSteering, 1);
  assert(reportA.summary.categories.length >= 3);
  const shareSum = reportA.summary.categories.reduce((acc, c) => acc + c.share, 0);
  assert(Math.abs(shareSum - 1) < 0.01, `Expected category shares to sum to ~1, got ${shareSum}`);

  // 4. Owner isolation & validation
  await assert.rejects(
    () => otherClient.runTrajectory(runA.id),
    (err) => err instanceof HyperbotHttpError && err.status === 404 && err.code === "run_not_found",
  );
  const otherReport = await otherClient.trajectory();
  assert.equal(otherReport.runs.length, 0);

  const badQuery = await fetch(`${server.address}/v1/trajectory?limit=999`, {
    headers: { authorization: `Bearer ${ownerCred}` },
  });
  assert.equal(badQuery.status, 400);
  const badAttempt = await fetch(`${server.address}/v1/runs/${runA.id}/trajectory?attempt=abc`, {
    headers: { authorization: `Bearer ${ownerCred}` },
  });
  assert.equal(badAttempt.status, 400);
});

test("queued tool calls in a live run do not get a fabricated +0ms to now duration", { timeout: 45_000 }, async (t) => {
  const database = join(await testDirectory(t, "trajectory-queued-"), "trajectory.sqlite");
  const upstream = await startFakeModel(t, (body, response) => {
    modelReply(response, body, { role: "assistant", content: "Queued check." }, { id: "traj-queued", model: body.model });
  });
  const { client: admin, server } = await launchStack(t, {
    model: { name: "traj-fixture", url: upstream.url },
    database,
    profile: "application",
  });
  const owner = await admin.createUser("Owner");
  const app = await admin.createApplication("Trajectory App", ["bots"]);
  const client = new HyperbotClient(server.address, await admin.issueAppCredential(app.id, owner.id));
  const bot = await client.createBot("QueueBot", "Respond concisely.");
  const conv = await client.createConversation(bot.id);

  const runId = "run-queued-" + randomUUID().slice(0, 8);
  const executingId = "tc-exec-" + randomUUID().slice(0, 6);
  const readyId = "tc-ready-" + randomUUID().slice(0, 6);
  const skippedId = "tc-skip-" + randomUUID().slice(0, 6);
  const db = new DatabaseSync(database);
  try {
    const start = Date.now() - 20_000;
    const insertRun = (id, state) => db.prepare("INSERT INTO runs(id, bot_id, conversation_id, input, state, request_key, owner_id, application_id) VALUES (?, ?, ?, 'Queued tool task', ?, ?, ?, ?)")
      .run(id, bot.id, conv.id, state, randomUUID(), owner.id, app.id);
    const insertTool = (id, run, name, status) => db.prepare("INSERT INTO tool_calls(id, run_id, continuation, interrupt_id, model_call_id, name, version, parameters, status, attempt, effect) VALUES (?, ?, 'cont', ?, ?, ?, '1', '{}', ?, 0, 'read')")
      .run(id, run, "int-" + id, "mc-" + id, name, status);
    insertRun(runId, "running");
    db.prepare("INSERT INTO events(run_id, state, at, kind) VALUES (?, 'running', ?, 'run.state_changed')").run(runId, new Date(start).toISOString());
    // One tool is executing; a second tool from the same model turn is still queued behind it.
    insertTool(executingId, runId, "read_github_tool", "executing");
    db.prepare("INSERT OR REPLACE INTO step_timing(run_id, kind, step_id, started_ms, finished_ms) VALUES (?, 'tool', ?, ?, NULL)")
      .run(runId, executingId, start + 14_000);
    insertTool(readyId, runId, "GITHUB_LIST_REPOSITORIES_FOR_THE_AUTHENTICATED_USER", "ready");

    // A finished run whose tool went pending -> complete without ever executing.
    const doneRunId = runId + "-done";
    insertRun(doneRunId, "succeeded");
    db.prepare("INSERT INTO events(run_id, state, at, kind) VALUES (?, 'running', ?, 'run.state_changed')").run(doneRunId, new Date(start).toISOString());
    db.prepare("INSERT INTO events(run_id, state, at, kind) VALUES (?, 'succeeded', ?, 'run.state_changed')").run(doneRunId, new Date(start + 10_000).toISOString());
    insertTool(skippedId, doneRunId, "computer_request_takeover", "complete");

    const live = await client.runTrajectory(runId);
    const executing = live.spans.find((s) => s.id === "tool:" + executingId);
    const ready = live.spans.find((s) => s.id === "tool:" + readyId);
    assert(executing && ready, "Expected both tool spans");
    assert.equal(executing.status, "executing");
    assert(executing.durationMs >= 5_000, "Expected executing tool to span until now, got " + executing.durationMs);
    assert.equal(ready.status, "ready");
    assert.equal(ready.durationMs, 0, "A queued tool must not report a duration before it starts executing");
    assert(ready.startOffsetMs >= 19_000, "Expected queued tool placed at the current frontier, got +" + ready.startOffsetMs);
    assert.equal(live.activeStep?.category, "read_github_tool");

    const report = await client.trajectory({ conversationId: conv.id });
    const listed = report.summary.categories.find((c) => c.category === "GITHUB_LIST_REPOSITORIES_FOR_THE_AUTHENTICATED_USER");
    assert(listed, "Expected queued tool category");
    assert.equal(listed.durationMs, 0, "Queued tools must not inflate Time by category");
    const running = report.summary.categories.find((c) => c.category === "read_github_tool");
    assert(running && Math.abs(report.summary.measuredSpanMs - running.durationMs) < 1,
      "Expected measured span time to come only from the executing tool, got " + report.summary.measuredSpanMs);

    const done = await client.runTrajectory(doneRunId);
    const skipped = done.spans.find((s) => s.id === "tool:" + skippedId);
    assert(skipped, "Expected completed-without-executing tool span");
    assert.equal(skipped.durationMs, 0);
  } finally {
    db.close();
  }
});
