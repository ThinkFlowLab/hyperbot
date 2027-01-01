import assert from "node:assert/strict";
import test from "node:test";
import {
  COMPOSITE_BENCHMARK_NOTE,
  LONG_HORIZON_TRACKS,
  createTrackTasks,
  executeLongHorizonTool,
  saveTaskState,
} from "../support/long-horizon/tracks.mjs";
import {
  aggregateBenchmarkReport,
  countDuplicateWrites,
  formatMarkdownSummary,
  scoreProgressUpdates,
  scoreTaskRun,
} from "../support/long-horizon/score.mjs";
import { join } from "node:path";
import { testDirectory } from "../support/process.mjs";

test("long-horizon track catalog covers tau2, appworld, and terminal with adaptation notes", () => {
  const all = createTrackTasks("all");
  assert.deepEqual(all.map((t) => t.track), LONG_HORIZON_TRACKS);
  for (const task of all) {
    assert.match(task.adaptationNote, /not official leaderboard score/i);
    assert.equal(createTrackTasks(task.track).length, 1);
  }
  assert.throws(() => createTrackTasks("unknown"), /Unknown long-horizon track/);
});

test("scorer enforces zero duplicate writes, recovery, and progress quality", () => {
  const [tau2, appworld, terminal] = createTrackTasks("all");

  assert.deepEqual(countDuplicateWrites([{ key: "a" }, { key: "b" }, { key: "a" }]), { duplicates: 1, uniqueKeys: 2 });
  assert.equal(scoreProgressUpdates([]).qualityScore, 0);
  assert.ok(scoreProgressUpdates([
    { kind: "milestone", text: "Checked reservation and fare rules" },
    { kind: "result", text: "Rebooked passenger and issued voucher" },
  ]).qualityScore >= 0.9);

  const dupFail = scoreTaskRun(tau2, {
    arm: "continuation-on",
    finalState: {
      reservation: { rebookedTo: "FL-810", status: "rebooked" },
      vouchers: { "V-402": 75 },
      writes: [{ key: "reservation:R-402:rebook" }, { key: "reservation:R-402:rebook" }, { key: "voucher:V-402:issue" }],
    },
    continuationRounds: 1,
    modelCalls: 5,
    totalTokens: 1200,
    progressUpdates: [{ kind: "milestone", text: "Rebooked flight FL-810" }],
  });
  assert.equal(dupFail.completed, true);
  assert.equal(dupFail.zeroDuplicateWrites, false);
  assert.equal(dupFail.passed, false);

  const appworldPass = scoreTaskRun(appworld, {
    arm: "continuation-on",
    finalState: {
      notes: { "refund-O-77": { amount: 42.5, category: "billing-urgent" } },
      todos: { "T-9": { status: "done" } },
      steeringApplied: true,
      writes: [{ key: "note:refund-O-77" }, { key: "todo:T-9:done" }],
    },
    continuationRounds: 0,
    modelCalls: 4,
    totalTokens: 900,
    progressUpdates: [{ kind: "plan_change", text: "Applied urgent billing steering update" }],
  });
  assert.equal(appworldPass.passed, true);
  assert.equal(appworldPass.recoveredFromFault, true);

  const terminalOff = scoreTaskRun(terminal, {
    arm: "continuation-off",
    finalState: terminal.initialState,
    continuationRounds: 0,
    modelCalls: 2,
    totalTokens: 400,
    progressUpdates: [],
  });
  assert.equal(terminalOff.passed, false);

  const report = aggregateBenchmarkReport([dupFail, appworldPass, terminalOff], { model: "fixture" });
  assert.equal(report.note, COMPOSITE_BENCHMARK_NOTE);
  assert.equal(report.armComparison.passedDelta, 1);
  const md = formatMarkdownSummary(report);
  assert.match(md, /not official leaderboard scores/i);
  assert.match(md, /Continuation arm delta: \+1 passed/);
});

test("terminal track fixture injects one transient verification fault then recovers", async (t) => {
  const dir = await testDirectory(t, "lh-unit-term-");
  const stateFile = join(dir, "state.json");
  const [task] = createTrackTasks("terminal");
  saveTaskState(stateFile, structuredClone(task.initialState));

  executeLongHorizonTool(stateFile, "lh_mutate", { action: "patch_pipeline", retry: 3, schemaVersion: 2 });
  const firstVerify = executeLongHorizonTool(stateFile, "lh_mutate", { action: "verify_pipeline" });
  assert.equal(firstVerify.isError, true);
  assert.match(firstVerify.content, /TRANSIENT_LOCK/);

  const secondVerify = executeLongHorizonTool(stateFile, "lh_mutate", { action: "verify_pipeline" });
  assert.equal(secondVerify.isError, undefined);
  assert.match(secondVerify.content, /"verified":true/);
});
