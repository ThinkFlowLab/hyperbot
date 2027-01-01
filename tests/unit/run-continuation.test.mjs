import assert from "node:assert/strict";
import test from "node:test";
import {
  canContinueRun,
  defaultMaxContinuationRounds,
  detectToolCycle,
  formatContinuationNotice,
  formatCycleBlockerText,
} from "../../packages/core/dist/index.js";

const baseEligibility = {
  finalizedAtLimit: true,
  round: 0,
  maxRounds: defaultMaxContinuationRounds,
  state: "running",
  cancelled: false,
  deniedAction: false,
  stalledLoop: false,
  budgetDenied: false,
  isPersonalPrivateRoot: true,
};

test("canContinueRun enforces scope, stop conditions, and round caps", () => {
  assert.deepEqual(canContinueRun(baseEligibility), { continue: true, nextRound: 1 });
  assert.deepEqual(canContinueRun({ ...baseEligibility, round: 2 }), { continue: true, nextRound: 3 });
  assert.deepEqual(canContinueRun({ ...baseEligibility, round: 3 }), { continue: false, reason: "round_cap_reached" });
  assert.deepEqual(canContinueRun({ ...baseEligibility, maxRounds: 0 }), { continue: false, reason: "round_cap_reached" });
  assert.deepEqual(canContinueRun({ ...baseEligibility, isPersonalPrivateRoot: false }), { continue: false, reason: "ineligible_scope" });
  assert.deepEqual(canContinueRun({ ...baseEligibility, finalizedAtLimit: false }), { continue: false, reason: "not_at_limit" });
  assert.deepEqual(canContinueRun({ ...baseEligibility, cancelled: true }), { continue: false, reason: "cancelled" });
  assert.deepEqual(canContinueRun({ ...baseEligibility, deniedAction: true }), { continue: false, reason: "denied_approval" });
  assert.deepEqual(canContinueRun({ ...baseEligibility, budgetDenied: true }), { continue: false, reason: "budget_exceeded" });
  assert.deepEqual(canContinueRun({ ...baseEligibility, stalledLoop: true }), { continue: false, reason: "stalled_loop" });
});

test("detectToolCycle allows changing poll results and warns/stops on unchanged loops", () => {
  const polling = [1, 2, 3, 4, 5, 6].map((n) => ({
    name: "check_status", argsHash: "same-args", resultHash: `state-${n}`, ok: true,
  }));
  assert.deepEqual(detectToolCycle(polling), { status: "ok" });

  const two = [1, 2].map(() => ({ name: "fetch_item", argsHash: "a1", resultHash: "r1", ok: true }));
  assert.deepEqual(detectToolCycle(two), { status: "ok" });

  const three = [1, 2, 3].map(() => ({ name: "fetch_item", argsHash: "a1", resultHash: "r1", ok: true }));
  assert.deepEqual(detectToolCycle(three), { status: "warn", tool: "fetch_item", repeats: 3 });

  const four = [1, 2, 3, 4].map(() => ({ name: "fetch_item", argsHash: "a1", resultHash: "r1", ok: true }));
  assert.deepEqual(detectToolCycle(four), { status: "ok" });

  const five = [1, 2, 3, 4, 5].map(() => ({ name: "fetch_item", argsHash: "a1", resultHash: "r1", ok: true }));
  assert.deepEqual(detectToolCycle(five), { status: "stop", tool: "fetch_item", repeats: 5 });

  // Intervening progress resets streak
  assert.deepEqual(detectToolCycle([...five, { name: "other_tool", argsHash: "x", resultHash: "y", ok: true }]), { status: "ok" });
});

test("formatContinuationNotice and formatCycleBlockerText produce bounded user-facing text", () => {
  const notice = formatContinuationNotice({
    round: 1, maxRounds: 3, previousSummary: "Step 1 done",
    progressUpdates: [], completedTools: [], steering: [], artifactNames: [],
  });
  assert.match(notice, /Continuing task \(round 2\/4\)/);
  const blocker = formatCycleBlockerText("check_status", 5);
  assert.match(blocker, /Stopped repeated tool loop: check_status returned unchanged results 5 times/);
  const zhNotice = formatContinuationNotice({
    round: 1, maxRounds: 3, previousSummary: "完成第一步",
    progressUpdates: [], completedTools: [], steering: [], artifactNames: [],
  }, "请完成长程分析");
  assert.match(zhNotice, /继续执行任务（第 2\/4 轮）/);
  const zhBlocker = formatCycleBlockerText("check_status", 5, "请完成长程分析");
  assert.match(zhBlocker, /任务已暂停：重复调用 check_status 连续 5 次/);
});

test("two and three tool loops warn once and reset on changed results", () => {
  for (const period of [2, 3]) {
    const calls = Array.from({ length: period * 5 }, (_, i) =>
      ({ name: "tool_" + (i % period), argsHash: "input", resultHash: "unchanged", ok: true }));
    assert.equal(detectToolCycle(calls.slice(0, 3 * period)).status, "warn");
    assert.equal(detectToolCycle(calls.slice(0, 3 * period + 1)).status, "ok");
    assert.equal(detectToolCycle(calls).status, "stop");
    calls.at(-2).resultHash = "changed";
    assert.equal(detectToolCycle(calls).status, "ok");
  }
});
