import assert from "node:assert/strict";
import test from "node:test";
import { join } from "node:path";
import { COMPOSITE_BENCHMARK_NOTE, LONG_HORIZON_TRACKS, createTrackTasks, executeLongHorizonTool, loadTaskState, saveTaskState } from "../support/long-horizon/tracks.mjs";
import { aggregateBenchmarkReport, countDuplicateWrites, formatMarkdownSummary, scoreProgressUpdates, scoreTaskRun } from "../support/long-horizon/score.mjs";
import { testDirectory } from "../support/process.mjs";

const EXPECTED_IDS = {
  tau2: ["tau2-airline-rebook", "tau2-retail-exchange-refund", "tau2-airline-multi-leg-disruption", "tau2-telecom-plan-migration", "tau2-retail-fraud-hold-release"],
  appworld: ["appworld-order-reconcile", "appworld-travel-expense-audit", "appworld-event-rsvp-catering", "appworld-subscription-cleanup", "appworld-bill-split-settlement"],
  terminal: ["terminal-pipeline-repair", "terminal-config-migration", "terminal-log-incident-triage", "terminal-dependency-audit-fix", "terminal-release-artifact-verify"],
};

test("long-horizon track catalog covers 15 unique tasks (5 per track) with valid filters and graders", () => {
  const all = createTrackTasks("all");
  assert.equal(all.length, 15);
  assert.equal(new Set(all.map((t) => t.id)).size, 15);

  for (const track of LONG_HORIZON_TRACKS) {
    const tasks = createTrackTasks(track);
    assert.deepEqual(tasks.map((t) => t.id), EXPECTED_IDS[track]);
    for (const task of tasks) {
      assert.match(task.adaptationNote, /not official leaderboard score/i);
      assert.ok(task.prompt.length > 40 && task.expectedWrites.length >= 2);
      assert.equal(task.verifyState(structuredClone(task.initialState)), false, `${task.id} must not pass in initialState`);
    }
  }

  assert.equal(all.filter((t) => (t.initialState.transientFaultsRemaining ?? 0) > 0).length, 4);
  assert.equal(all.filter((t) => Boolean(t.steeringPrompt)).length, 4);
  assert.equal(all.filter((t) => t.requiresRecovery).length, 8);
  assert.deepEqual(createTrackTasks("all", { taskId: "tau2-retail-exchange-refund,terminal-log-incident-triage" }).map((t) => t.id), ["tau2-retail-exchange-refund", "terminal-log-incident-triage"]);
  assert.equal(createTrackTasks("all", { limit: 6 }).length, 6);
  assert.equal(createTrackTasks("tau2", { limit: 2 }).length, 2);
  assert.throws(() => createTrackTasks("unknown"), /Unknown long-horizon track/);
  assert.throws(() => createTrackTasks("all", { taskId: "missing-id" }), /Unknown long-horizon task/);
  assert.throws(() => createTrackTasks("all", { limit: 0 }), /Invalid long-horizon limit/);
});

test("scorer enforces zero duplicate writes, recovery, and progress quality", () => {
  const [tau2] = createTrackTasks("tau2");
  const [appworld] = createTrackTasks("appworld");
  const [terminal] = createTrackTasks("terminal");

  assert.deepEqual(countDuplicateWrites([{ key: "a" }, { key: "b" }, { key: "a" }]), { duplicates: 1, uniqueKeys: 2 });
  assert.equal(scoreProgressUpdates([]).qualityScore, 0);
  assert.ok(scoreProgressUpdates([
    { kind: "milestone", text: "Checked reservation and fare rules" },
    { kind: "result", text: "Rebooked passenger and issued voucher" },
  ]).qualityScore >= 0.9);

  const dupFail = scoreTaskRun(tau2, {
    arm: "continuation-on",
    finalState: { reservation: { rebookedTo: "FL-810", status: "rebooked" }, vouchers: { "V-402": 75 }, writes: [{ key: "reservation:R-402:rebook" }, { key: "reservation:R-402:rebook" }, { key: "voucher:V-402:issue" }] },
    continuationRounds: 1, modelCalls: 5, totalTokens: 1200,
    progressUpdates: [{ kind: "milestone", text: "Rebooked flight FL-810" }],
  });
  assert.equal(dupFail.completed, true);
  assert.equal(dupFail.zeroDuplicateWrites, false);
  assert.equal(dupFail.passed, false);

  const appworldPass = scoreTaskRun(appworld, {
    arm: "continuation-on",
    finalState: { notes: { "refund-O-77": { amount: 42.5, category: "billing-urgent" } }, todos: { "T-9": { status: "done" } }, steeringApplied: true, writes: [{ key: "note:refund-O-77:billing-urgent" }, { key: "todo:T-9:done" }] },
    continuationRounds: 0, modelCalls: 4, totalTokens: 900,
    progressUpdates: [{ kind: "plan_change", text: "Applied urgent billing steering update" }],
  });
  assert.equal(appworldPass.passed, true);
  assert.equal(appworldPass.recoveredFromFault, true);

  const valid = { reservation: { rebookedTo: "FL-810", status: "rebooked" }, vouchers: { "V-402": 75 } };
  for (const trace of [{ finalState: valid }, { finalState: { ...valid, writes: tau2.expectedWrites }, error: "failed" }]) {
    assert.equal(scoreTaskRun(tau2, trace).passed, false);
    assert.equal(scoreTaskRun(tau2, trace).firstPass, false);
  }

  const terminalOff = scoreTaskRun(terminal, {
    arm: "continuation-off", finalState: terminal.initialState, continuationRounds: 0, modelCalls: 2, totalTokens: 400, progressUpdates: [],
  });
  assert.equal(terminalOff.passed, false);

  const report = aggregateBenchmarkReport([dupFail, appworldPass, terminalOff], { model: "fixture" });
  assert.equal(report.note, COMPOSITE_BENCHMARK_NOTE);
  assert.equal(report.armComparison.passedDelta, 1);
  const md = formatMarkdownSummary(report);
  assert.match(md, /not official leaderboard scores/i);
  assert.match(md, /Continuation arm delta: \+1 passed/);
});

test("all 15 tasks execute cleanly through lh_mutate with transient fault recovery and zero duplicate writes", async (t) => {
  const dir = await testDirectory(t, "lh-unit-all15-");
  const scripts = {
    "tau2-airline-rebook": [{ action: "rebook", flight: "FL-810" }, { action: "issue_voucher", amount: 75 }],
    "tau2-retail-exchange-refund": [{ action: "exchange_item", target: "ITEM-A", value: "L" }, { action: "issue_refund", target: "ITEM-B", amount: 34 }, { action: "adjust_loyalty", target: "CUST-310", amount: 150 }],
    "tau2-airline-multi-leg-disruption": [{ action: "rebook_leg", target: "L1", flight: "FL-305" }, { action: "rebook_leg", target: "L2", flight: "FL-610" }, { action: "issue_voucher", target: "V-HOTEL", amount: 180 }, { action: "issue_voucher", target: "V-MEAL", amount: 45 }, { action: "assign_seat", target: "PAX-1", value: "12A" }, { action: "assign_seat", target: "PAX-2", value: "12B" }],
    "tau2-telecom-plan-migration": [{ action: "cancel_addon", target: "roam-pack" }, { action: "upgrade_plan", target: "ACC-88", value: "pro-50g" }, { action: "apply_credit", target: "ACC-88", amount: 28.5, expectFault: /TRANSIENT_BILLING_TIMEOUT/ }, { action: "apply_credit", target: "ACC-88", amount: 28.5 }],
    "tau2-retail-fraud-hold-release": [{ action: "release_hold", target: "ORD-905" }, { action: "update_address", target: "ORD-905", value: "240 Oak Ave" }, { action: "split_shipment", target: "ORD-905", value: "SKU-1,SKU-2" }, { action: "set_delivery", target: "ORD-905", value: "express" }, { action: "set_delivery", target: "ORD-905", value: "pickup-locker" }],
    "appworld-order-reconcile": [{ action: "save_note", amount: 42.5, category: "general" }, { action: "complete_todo" }, { action: "save_note", amount: 42.5, category: "billing-urgent" }],
    "appworld-travel-expense-audit": [{ action: "save_note", target: "trip-EXP-204", amount: 612.4, category: "travel" }, { action: "submit_expense", target: "EXP-204", amount: 612.4, value: "CC-OPS-10" }, { action: "submit_expense", target: "EXP-204", amount: 612.4, value: "CC-ENG-42" }],
    "appworld-event-rsvp-catering": [{ action: "place_order", target: "CAT-55", amount: 2, value: "vegan,gluten-free" }, { action: "send_invite", target: "EVT-55", value: "Alice,Bob" }],
    "appworld-subscription-cleanup": [{ action: "cancel_subscription", target: "SUB-1" }, { action: "cancel_subscription", target: "SUB-2" }, { action: "save_note", target: "sub-cleanup", amount: 31, category: "archive" }, { action: "create_reminder", target: "REM-SUB", value: "Verify next billing cycle" }],
    "appworld-bill-split-settlement": [{ action: "record_balance", target: "Dan", amount: 100 }, { action: "record_balance", target: "Eve", amount: -20 }, { action: "record_balance", target: "Fay", amount: -80 }, { action: "post_settlement", target: "TRIP-12", amount: 80, value: "Eve->Dan:20,Fay->Dan:80" }],
    "terminal-pipeline-repair": [{ action: "patch_pipeline", retry: 3, schemaVersion: 2 }, { action: "verify_pipeline", expectFault: /TRANSIENT_LOCK/ }, { action: "verify_pipeline" }],
    "terminal-config-migration": [{ action: "patch_file", target: "services/api.json", schemaVersion: 2 }, { action: "patch_file", target: "services/worker.json", schemaVersion: 2 }, { action: "verify_workspace", expectFault: /TRANSIENT_LOCK/ }, { action: "verify_workspace" }],
    "terminal-log-incident-triage": [{ action: "patch_file", target: "parser.mjs", value: "nullSafe" }, { action: "verify_workspace" }, { action: "write_report", target: "incident.md", value: "Correlated J-714 and J-719; patched parser.mjs." }],
    "terminal-dependency-audit-fix": [{ action: "patch_file", target: "package.json", value: "1.2.4", category: "mit-helper" }, { action: "verify_workspace", expectFault: /TRANSIENT_LOCK/ }, { action: "verify_workspace" }],
    "terminal-release-artifact-verify": [{ action: "patch_file", target: "dist/manifest.json", value: "0.0.4" }, { action: "verify_workspace" }, { action: "check_changelog", target: "CHANGELOG.md" }],
  };

  for (const task of createTrackTasks("all")) {
    const stateFile = join(dir, `${task.id}.json`);
    saveTaskState(stateFile, structuredClone(task.initialState));
    const steps = scripts[task.id];
    assert.ok(steps, `Missing unit script for ${task.id}`);

    for (const { expectFault, ...params } of steps) {
      const res = executeLongHorizonTool(stateFile, "lh_mutate", params);
      if (expectFault) {
        assert.equal(res.isError, true, `Expected fault for ${task.id}`);
        assert.match(res.content, expectFault);
      } else {
        assert.equal(res.isError, undefined, `Unexpected error for ${task.id}: ${res.content}`);
      }
    }

    const scored = scoreTaskRun(task, {
      arm: "continuation-on", finalState: loadTaskState(stateFile), continuationRounds: 1,
      modelCalls: steps.length, totalTokens: 1000, progressUpdates: [{ kind: "milestone", text: `Completed ${task.id}` }],
    });
    assert.equal(scored.passed, true, `Task ${task.id} failed scoring: ${JSON.stringify(scored)}`);
    assert.equal(scored.zeroDuplicateWrites, true, `Task ${task.id} had duplicate writes`);
  }
});

test("rejected benchmark mutations leave both state and write counts intact", async (t) => {
  const file = join(await testDirectory(t, "invalid-lh-"), "state.json");
  for (const [taskId, params] of [
    ["terminal-config-migration", { action: "patch_file", target: "services/api.json", value: '{"schemaVersion":2}' }],
    ["terminal-dependency-audit-fix", { action: "patch_file", target: "package.json", value: "{}" }],
    ["tau2-retail-exchange-refund", { action: "issue_refund", target: "ORD-310", amount: 34 }],
    ["appworld-bill-split-settlement", { action: "record_balance", target: "Dan", value: "100" }],
  ]) {
    const [task] = createTrackTasks("all", { taskId });
    saveTaskState(file, task.initialState);
    assert.equal(executeLongHorizonTool(file, "lh_mutate", params).isError, true);
    assert.deepEqual(loadTaskState(file), task.initialState);
  }
});

test("nightly preserves fixed cases and rotates every other task without replacement", async () => {
  const { rotate } = await import("../support/rotation.mjs");
  const pool = createTrackTasks("all");
  for (const tasks of Object.values(Object.groupBy(pool, t => t.track))) {
    const seen = new Set();
    for (let day = 0; day < tasks.length; day++) {
      const sample = rotate(tasks, 2, 1, day);
      assert.equal(sample[0], tasks[0]);
      assert.equal(new Set(sample).size, 2);
      sample.forEach(task => seen.add(task));
    }
    assert.equal(seen.size, tasks.length);
  }
});
