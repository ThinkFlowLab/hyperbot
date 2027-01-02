import { DatabaseSync } from "node:sqlite";
import assert from "node:assert/strict";
import test from "node:test";
import { modelReply, startFakeModel } from "../support/openai.mjs";
import { createTrackTasks } from "../support/long-horizon/tracks.mjs";
import { aggregateBenchmarkReport } from "../support/long-horizon/score.mjs";
import { runLongHorizonTask } from "../support/long-horizon/harness.mjs";

import { adapter, progressTiming } from "../support/official/adapter.mjs";
import { runHookServices } from "../../packages/core/dist/index.js";

test("official simulator excludes unrelated execution tools while retaining progress", () => {
  const bridge = adapter("http://127.0.0.1", "test").plugins.find(p => p.id === "official-bridge");
  let policy;
  bridge.activate({ contribute(service, value) { if (service === runHookServices.policies) policy = value; } });
  const denied = ["local_bash", "export_local_file", "sandbox_bash", "sandbox_python", "create_bot"];
  assert.deepEqual(policy({}, ["benchmark_action", "read_tool_result", "report_progress", ...denied]).deniedTools, denied);
});

test("progress timing counts observed substantive updates and includes silent tails", () => {
  const timing = progressTiming(1000);
  const row = (t, kind = "result") => ({ sequence: 1, kind, at: new Date(t).toISOString() });
  assert.deepEqual(timing.finish(8000), { progress: false, updates: 0, longestSilenceMs: 7000,
    checkins: 0, longestVisibleGapMs: 7000 });
  timing.observe([row(800), row(1500, "checkin"), row(1500, "checkin"), row(9000, "checkin")]);
  assert.deepEqual(timing.finish(8000), { progress: false, updates: 0, longestSilenceMs: 7000,
    checkins: 1, firstVisibleMs: 500, longestVisibleGapMs: 6500 });
  timing.observe([row(2000), row(2000)]);
  timing.observe([row(4000), row(12000), row(5500, "checkin")]);
  assert.deepEqual(timing.finish(8000), { progress: true, updates: 2, firstProgressMs: 1000, longestSilenceMs: 4000,
    checkins: 2, firstVisibleMs: 500, longestVisibleGapMs: 2500 });
});

function toolCallReply(res, body, id, name, args) {
  return modelReply(res, body, {
    role: "assistant",
    content: null,
    tool_calls: [{ id, type: "function", function: { name, arguments: JSON.stringify(args) } }],
  }, { id, model: "lh-fixture" });
}

test("long-horizon ST smoke exercises tau2 continuation, appworld steering, and terminal fault recovery", { timeout: 120_000 }, async (t) => {
  const [tau2] = createTrackTasks("tau2", { taskId: "tau2-airline-rebook" });
  const [appworld] = createTrackTasks("appworld", { taskId: "appworld-order-reconcile" });
  const [terminal] = createTrackTasks("terminal", { taskId: "terminal-pipeline-repair" });
  const rows = [];

  // 1. tau2-bench adaptation: crosses maxIterations=2 into automatic continuation round 2 with zero duplicate writes
  {
    let step = 0;
    const model = await startFakeModel(t, (body, res) => {
      step++;
      const id = `tau2-${step}`;
      const serialized = JSON.stringify(body.messages);
      if (!body.tools?.length) {
        return modelReply(res, body, { role: "assistant", content: "Round 1 checkpoint: reservation rebooked." }, { id, model: "lh-fixture" });
      }
      if (serialized.includes("continuation_checkpoint")) {
        if (!serialized.includes("voucherId")) {
          return toolCallReply(res, body, id, "lh_mutate", { action: "issue_voucher", amount: 75 });
        }
        return modelReply(res, body, { role: "assistant", content: "Rebooked FL-810 and issued voucher V-402." }, { id, model: "lh-fixture" });
      }
      if (step === 1) return toolCallReply(res, body, id, "report_progress", { kind: "result", summary: "Inspecting R-402 and rebooking flight" });
      if (step === 2) return toolCallReply(res, body, id, "lh_mutate", { action: "rebook", flight: "FL-810" });
      return modelReply(res, body, { role: "assistant", content: "Partial round 1 complete." }, { id, model: "lh-fixture" });
    });

    const row = await runLongHorizonTask(t, {
      model: { name: "lh-fixture", url: model.url, key: "local-fixture" },
      task: tau2,
      arm: "continuation-on",
      maxIterations: 2,
      maxContinuationRounds: 2,
    });
    assert.equal(row.passed, true, JSON.stringify(row));
    assert.equal(row.continuationRounds, 1);
    assert.equal(row.zeroDuplicateWrites, true);
    assert.ok(row.progress.count >= 1);
    rows.push(row);
  }

  // 2. AppWorld adaptation: multi-app reconciliation with follow-up steering correction
  {
    let step = 0;
    let noteSaved = false;
    let todoDone = false;
    const model = await startFakeModel(t, (body, res) => {
      step++;
      const id = `appworld-${step}`;
      const serialized = JSON.stringify(body.messages);
      if (!body.tools?.length) {
        return modelReply(res, body, { role: "assistant", content: "Note saved. Confirm the todo next." }, { id, model: "lh-fixture" });
      }
      const hasSteering = serialized.includes("billing-urgent");
      if (hasSteering) {
        if (!noteSaved) {
          noteSaved = true;
          return toolCallReply(res, body, id, "lh_mutate", { action: "save_note", amount: 42.5, category: "billing-urgent" });
        }
        if (!todoDone) {
          todoDone = true;
          return toolCallReply(res, body, id, "lh_mutate", { action: "complete_todo" });
        }
        return modelReply(res, body, { role: "assistant", content: "Saved urgent billing note and marked T-9 done." }, { id, model: "lh-fixture" });
      }
      if (step === 1) return toolCallReply(res, body, id, "lh_inspect", { scope: "emails" });
      if (step === 2) return toolCallReply(res, body, id, "report_progress", { kind: "result", summary: "Checked vendor email for O-77 refund" });
      return toolCallReply(res, body, id, "lh_mutate", { action: "save_note", amount: 42.5, category: "general" });
    });

    const row = await runLongHorizonTask(t, {
      model: { name: "lh-fixture", url: model.url, key: "local-fixture" },
      task: appworld,
      arm: "continuation-on",
      maxIterations: 4,
      maxContinuationRounds: 2,
    });
    assert.equal(row.passed, true, JSON.stringify(row));
    assert.equal(row.recoveredFromFault, true);
    assert.equal(row.zeroDuplicateWrites, true);
    assert.ok(row.progress.count >= 1);
    rows.push(row);
  }

  // 3. Terminal-Bench 2.0 adaptation: transient lock failure + automatic continuation recovery
  {
    let step = 0;
    let verifiedInRound2 = false;
    const model = await startFakeModel(t, (body, res) => {
      step++;
      const id = `term-${step}`;
      const serialized = JSON.stringify(body.messages);
      if (!body.tools?.length) {
        return modelReply(res, body, { role: "assistant", content: "Round 1 checkpoint: patched pipeline.json, hit transient lock." }, { id, model: "lh-fixture" });
      }
      if (serialized.includes("continuation_checkpoint")) {
        if (!verifiedInRound2) {
          verifiedInRound2 = true;
          return toolCallReply(res, body, id, "lh_mutate", { action: "verify_pipeline" });
        }
        return modelReply(res, body, { role: "assistant", content: "Verification succeeded after recovering from transient lock." }, { id, model: "lh-fixture" });
      }
      if (step === 1) return toolCallReply(res, body, id, "report_progress", { kind: "result", summary: "Patching pipeline.json retry and schemaVersion" });
      if (step === 2) return toolCallReply(res, body, id, "lh_mutate", { action: "patch_pipeline", retry: 3, schemaVersion: 2 });
      if (step === 3) return toolCallReply(res, body, id, "lh_mutate", { action: "verify_pipeline" });
      return modelReply(res, body, { role: "assistant", content: "Waiting for retry." }, { id, model: "lh-fixture" });
    });

    const row = await runLongHorizonTask(t, {
      model: { name: "lh-fixture", url: model.url, key: "local-fixture" },
      task: terminal,
      arm: "continuation-on",
      maxIterations: 3,
      maxContinuationRounds: 2,
    });
    assert.equal(row.passed, true, JSON.stringify(row));
    assert.equal(row.continuationRounds, 1);
    assert.equal(row.recoveredFromFault, true);
    assert.equal(row.zeroDuplicateWrites, true);
    rows.push(row);
  }

  const report = aggregateBenchmarkReport(rows, { model: "lh-fixture" });
  assert.equal(report.overall.passed, 3);
  assert.equal(report.overall.total, 3);
  assert.equal(report.overall.zeroDuplicateWriteRate, 1);
});

test("long-horizon expanded catalog ST verifies new tau2 fault recovery, appworld expense steering, and terminal changelog steering", { timeout: 120_000 }, async (t) => {
  const [tau2Telecom] = createTrackTasks("tau2", { taskId: "tau2-telecom-plan-migration" });
  const [appworldExpense] = createTrackTasks("appworld", { taskId: "appworld-travel-expense-audit" });
  const [termRelease] = createTrackTasks("terminal", { taskId: "terminal-release-artifact-verify" });
  const rows = [];

  // 1. tau2-telecom-plan-migration: crosses continuation round with transient billing timeout recovery
  {
    let step = 0;
    let retriedCredit = false;
    const model = await startFakeModel(t, (body, res) => {
      step++;
      const id = `telecom-${step}`;
      const serialized = JSON.stringify(body.messages);
      if (!body.tools?.length) {
        return modelReply(res, body, { role: "assistant", content: "Round 1 checkpoint: add-on cancelled and plan upgraded." }, { id, model: "lh-fixture" });
      }
      if (serialized.includes("continuation_checkpoint")) {
        if (!retriedCredit) {
          retriedCredit = true;
          return toolCallReply(res, body, id, "lh_mutate", { action: "apply_credit", target: "ACC-88", amount: 28.5 });
        }
        return modelReply(res, body, { role: "assistant", content: "Applied $28.50 credit after transient billing timeout." }, { id, model: "lh-fixture" });
      }
      if (step === 1) return toolCallReply(res, body, id, "lh_mutate", { action: "cancel_addon", target: "roam-pack" });
      if (step === 2) return toolCallReply(res, body, id, "lh_mutate", { action: "upgrade_plan", target: "ACC-88", value: "pro-50g" });
      if (step === 3) return toolCallReply(res, body, id, "lh_mutate", { action: "apply_credit", target: "ACC-88", amount: 28.5 });
      return modelReply(res, body, { role: "assistant", content: "Awaiting retry." }, { id, model: "lh-fixture" });
    });

    const row = await runLongHorizonTask(t, {
      model: { name: "lh-fixture", url: model.url, key: "local-fixture" },
      task: tau2Telecom,
      arm: "continuation-on",
      maxIterations: 3,
      maxContinuationRounds: 2,
    });
    assert.equal(row.passed, true, JSON.stringify(row));
    assert.equal(row.continuationRounds, 1);
    assert.equal(row.recoveredFromFault, true);
    assert.equal(row.zeroDuplicateWrites, true);
    rows.push(row);
  }

  // 2. appworld-travel-expense-audit: saves note, then applies steering cost center without repeating note
  {
    let step = 0;
    let submitted = false;
    const model = await startFakeModel(t, (body, res) => {
      step++;
      const id = `expense-${step}`;
      const serialized = JSON.stringify(body.messages);
      if (serialized.includes("CC-ENG-42")) {
        if (!submitted) {
          submitted = true;
          return toolCallReply(res, body, id, "lh_mutate", { action: "submit_expense", target: "EXP-204", amount: 612.4, value: "CC-ENG-42" });
        }
        return modelReply(res, body, { role: "assistant", content: "Submitted EXP-204 under CC-ENG-42." }, { id, model: "lh-fixture" });
      }
      if (step === 1) return toolCallReply(res, body, id, "report_progress", { kind: "result", summary: "Reconciled flight receipt with bank ledger" });
      if (step === 2) return toolCallReply(res, body, id, "lh_mutate", { action: "save_note", target: "trip-EXP-204", amount: 612.4, category: "travel" });
      return modelReply(res, body, { role: "assistant", content: "Saved trip note for EXP-204." }, { id, model: "lh-fixture" });
    });

    const row = await runLongHorizonTask(t, {
      model: { name: "lh-fixture", url: model.url, key: "local-fixture" },
      task: appworldExpense,
      arm: "continuation-on",
      maxIterations: 4,
      maxContinuationRounds: 2,
    });
    assert.equal(row.passed, true, JSON.stringify(row));
    assert.equal(row.recoveredFromFault, true);
    assert.equal(row.zeroDuplicateWrites, true);
    rows.push(row);
  }

  // 3. terminal-release-artifact-verify: patches version, verifies bundle, then applies changelog steering
  {
    let step = 0;
    let checkedChangelog = false;
    let verified = false;
    const model = await startFakeModel(t, (body, res) => {
      step++;
      const id = `release-${step}`;
      const serialized = JSON.stringify(body.messages);
      if (!body.tools?.length) {
        return modelReply(res, body, { role: "assistant", content: "Checkpoint saved. Continue verification." }, { id, model: "lh-fixture" });
      }
      if (step === 1) return toolCallReply(res, body, id, "lh_inspect", { scope: "files" });
      // The correction arrives during approval of the last tool in this round.
      if (step === 2) return toolCallReply(res, body, id, "lh_mutate", { action: "patch_file", target: "dist/manifest.json", value: "0.0.4" });
      if (!verified) {
        verified = true;
        return toolCallReply(res, body, id, "lh_mutate", { action: "verify_workspace" });
      }
      if (serialized.includes(termRelease.steeringPrompt)) {
        if (!checkedChangelog) {
          checkedChangelog = true;
          return toolCallReply(res, body, id, "lh_mutate", { action: "check_changelog", target: "CHANGELOG.md" });
        }
        return modelReply(res, body, { role: "assistant", content: "Recorded CHANGELOG.md verification." }, { id, model: "lh-fixture" });
      }
      return modelReply(res, body, { role: "assistant", content: "Manifest patched and bundle verified." }, { id, model: "lh-fixture" });
    });

    const row = await runLongHorizonTask(t, {
      model: { name: "lh-fixture", url: model.url, key: "local-fixture" },
      task: termRelease,
      arm: "continuation-on",
      maxIterations: 2,
      maxContinuationRounds: 2,
    });
    assert.equal(row.passed, true, JSON.stringify(row));
    assert.equal(row.continuationRounds, 2);
    assert.equal(row.recoveredFromFault, true);
    assert.equal(row.zeroDuplicateWrites, true);
    rows.push(row);
  }

  const report = aggregateBenchmarkReport(rows, { model: "lh-fixture" });
  assert.equal(report.overall.passed, 3);
  assert.equal(report.overall.total, 3);
  assert.equal(report.overall.zeroDuplicateWriteRate, 1);
});

test("official simulator keeps late evidence reachable without repeating an action", async t => {
  const { once } = await import("node:events");
  const { simulatorDeadlineMs, simulatorServer } = await import("../support/official/adapter.mjs");
  const { toolServices } = await import("../../packages/core/dist/index.js");
  const { toolReply, ToolResultPages } = await import("../../packages/execution/dist/tool-results.js");
  let executions = 0, provider;
  const server = simulatorServer("test", new Map([["bot", async () => {
    executions++;
    return "a".repeat(10_000) + "📌" + "b".repeat(50_000) + "late evidence";
  }]]));
  server.listen(0, "127.0.0.1");
  t.after(() => server.close());
  await once(server, "listening");
  const profile = adapter("http://127.0.0.1:" + server.address().port, "test");
  profile.plugins.find(p => p.id === "official-bridge").activate({
    contribute(key, service) { if (key === toolServices.scoped) provider = service; },
  });
  assert.ok(simulatorDeadlineMs > 42_000, "Terminal commands can run for 40 seconds plus the kill grace period");
  assert.ok(provider.timeoutMs("benchmark_action", {}, "run") > simulatorDeadlineMs);
  const context = { botId: "bot", runId: "run", signal: t.signal };
  const result = await provider.execute(null, { command: "once" }, context);
  assert.ok(result.content.endsWith("late evidence"));
  const call = { id: "00000000-0000-0000-0000-000000000001", name: "benchmark_action",
    status: "complete", effect: "write", content: result.content };
  const first = JSON.parse(toolReply(call, true));
  assert.equal(first.status, "partial");
  const pages = new ToolResultPages({ tools: { completedCall: () => call } });
  const tail = await pages.execute(null, { result_id: first.result_id, offset: first.next_offset, find: "late" }, context);
  assert.ok(JSON.parse(tail.content).text.endsWith("late evidence"));
  assert.equal(executions, 1);
});

test("visible silence includes scoped stream deltas without crediting proactive reports", t => {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  db.exec("CREATE TABLE events (run_id TEXT, at TEXT, kind TEXT, payload TEXT)");
  const add = db.prepare("INSERT INTO events VALUES (?,?,?,?)");
  const delta = (run, seconds, value = "text") =>
    add.run(run, new Date(seconds * 1000).toISOString(), "run.output_changed", JSON.stringify({ delta: value }));
  for (const second of [-1, 60, 120, 120, 180, 251]) delta("active", second);
  delta("active", 15, null);
  delta("other", 30);
  const timing = progressTiming(0);
  assert.deepEqual(timing.finish(240000, db, "active"), {
    progress: false, updates: 0, longestSilenceMs: 240000, checkins: 0, streamUpdates: 3,
    longestProgressGapMs: 240000, firstVisibleMs: 60000, longestVisibleGapMs: 60000,
  });
});
