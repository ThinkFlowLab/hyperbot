import assert from "node:assert/strict";
import test from "node:test";
import { parseChatCommand } from "../../packages/sdk/dist/index.js";
import {

  detectProgressLocale,
  formatCancelConfirmation,
  formatInstantStatusReply,
  evaluateProgressUpdate,
  formatCheckinText,
  firstReadCheckin,
  friendlyToolActivity,
  isCheckinDue,
  redactProgressText,
} from "../../packages/core/dist/index.js";

test("redactProgressText strips tokens, credentials, and normalizes whitespace", () => {
  const raw = "  Fetched API with Bearer abcdef1234567890, sk-proj_1234567890abcdef, api_key=mysecretvalue123, and https://alice:s3cr3t@example.com/path\nnext  ";
  const clean = redactProgressText(raw);
  assert.doesNotMatch(clean, /abcdef1234567890|sk-proj_1234567890abcdef|mysecretvalue123|s3cr3t/);
  assert.match(clean, /Bearer \[REDACTED\]/);
  assert.match(clean, /api_key=\[REDACTED\]/);
  assert.match(clean, /https:\/\/\[REDACTED\]@example\.com\/path/);
  assert.ok(!clean.includes("\n"));

  const truncated = redactProgressText("a".repeat(350));
  assert.equal(truncated.length, 280);
  assert.ok(truncated.endsWith("…"));
});

test("evaluateProgressUpdate coalesces rapid milestones and preserves critical notices under cap", () => {
  const t0 = Date.parse("2027-01-01T00:00:00.000Z");
  for (const terminal of ["succeeded", "failed", "interrupted", "cancelled"]) {
    assert.deepEqual(
      evaluateProgressUpdate([], { kind: "result", text: "Done", atMs: t0 }, terminal),
      { accept: false, reason: "terminal" },
    );
  }
  assert.deepEqual(
    evaluateProgressUpdate([], { kind: "result", text: "Waiting", atMs: t0 }, "waiting_user"),
    { accept: false, reason: "waiting_user" },
  );
  assert.deepEqual(
    evaluateProgressUpdate([], { kind: "result", text: "   ", atMs: t0 }, "running"),
    { accept: false, reason: "empty" },
  );

  const first = evaluateProgressUpdate([], { kind: "result", text: "Indexed 10 files.", atMs: t0 }, "running");
  assert.equal(first.accept, true);
  const stored = [{ sequence: 1, kind: "result", text: first.text, dedupeKey: first.dedupeKey, at: new Date(t0).toISOString() }];

  assert.deepEqual(
    evaluateProgressUpdate(stored, { kind: "result", text: "indexed 10 files!", atMs: t0 + 60_000 }, "running"),
    { accept: false, reason: "duplicate" },
  );

  // Rapid non-critical milestones coalesce/replace instead of silently dropping
  const coalesced = evaluateProgressUpdate(stored, { kind: "decision", text: "Switched strategy", atMs: t0 + 5_000 }, "running", { minIntervalMs: 15_000 });
  assert.equal(coalesced.accept, true);
  assert.equal(coalesced.replaceSequence, 1);

  // Critical notices (blocker / plan_change) are never throttled
  const blocker = evaluateProgressUpdate(stored, { kind: "blocker", text: "Rate limited by upstream", atMs: t0 + 5_000 }, "running");
  assert.equal(blocker.accept, true);
  assert.equal(blocker.replaceSequence, undefined);

  const planChange = evaluateProgressUpdate(stored, { kind: "plan_change", text: "Split into 2 batches", atMs: t0 + 2_000 }, "running");
  assert.equal(planChange.accept, true);
  assert.equal(planChange.replaceSequence, undefined);

  // Distinct findings survive even when reported close together. Only
  // explicit throttling replaces a finding in place.
  assert.equal(evaluateProgressUpdate(stored, { kind: "result", text: "Next", atMs: t0 + 1 }, "running").replaceSequence, undefined);
  assert.equal(evaluateProgressUpdate(stored, { kind: "result", text: "Next", atMs: t0 + 1 }, "running", { maxUpdates: 1 }).evictSequence, 1);
  const heartbeat = { kind: "checkin", text: "Still working", atMs: t0 + 90_000 };
  assert.equal(evaluateProgressUpdate(stored, heartbeat, "running", { maxUpdates: 1 }).evictSequence, 1);
  const protectedEntry = [{ ...stored[0], kind: "blocker" }];
  assert.deepEqual(
    evaluateProgressUpdate(protectedEntry, { kind: "result", text: "Another milestone", atMs: t0 + 60_000 }, "running", { maxUpdates: 1 }),
    { accept: false, reason: "cap_reached" },
  );
  const withCheckin = [
    ...stored,
    { sequence: 2, kind: "checkin", text: "Still working", dedupeKey: "checkin:1", at: new Date(t0 + 30_000).toISOString() },
  ];
  const criticalAtCap = evaluateProgressUpdate(
    withCheckin,
    { kind: "plan_change", text: "Continuing to round 2", atMs: t0 + 60_000 },
    "running",
    { maxUpdates: 2 },
  );
  assert.equal(criticalAtCap.accept, true);
  assert.equal(criticalAtCap.evictSequence, 2);
});

test("isCheckinDue and localized formatCheckinText cover English and Chinese friendly labels", () => {
  const t0 = Date.parse("2027-01-01T00:00:00.000Z");
  const policy = { checkinIntervalMs: 300_000, maxUpdates: 24 };

  assert.equal(isCheckinDue({ state: "running", startedAtMs: t0, lastVisibleUpdateAtMs: null, nowMs: t0 + 299_999, existingCount: 0, policy }), false);
  assert.equal(isCheckinDue({ state: "running", startedAtMs: t0, lastVisibleUpdateAtMs: null, nowMs: t0 + 300_000, existingCount: 0, policy }), true);
  assert.equal(isCheckinDue({ state: "waiting_child", startedAtMs: t0, lastVisibleUpdateAtMs: t0 + 100_000, nowMs: t0 + 400_000, existingCount: 1, policy }), true);
  assert.equal(isCheckinDue({ state: "running", startedAtMs: t0, lastVisibleUpdateAtMs: t0 + 250_000, nowMs: t0 + 400_000, existingCount: 1, policy }), false);

  for (const suppressed of ["queued", "waiting_user", "succeeded", "failed", "interrupted", "cancelled"]) {
    assert.equal(isCheckinDue({ state: suppressed, startedAtMs: t0, lastVisibleUpdateAtMs: null, nowMs: t0 + 600_000, existingCount: 0, policy }), false);
  }

  assert.equal(detectProgressLocale("请帮我排查这个问题"), "zh");
  assert.equal(detectProgressLocale("Investigate this issue"), "en");
  assert.equal(friendlyToolActivity("local_bash", "en"), "running a command");
  assert.equal(friendlyToolActivity("local_bash", "zh"), "运行命令");

  const childCheckin = formatCheckinText({ elapsedMs: 300_000, state: "waiting_child", activeChildren: 2, lastMilestone: "Collected 3 sources" });
  assert.match(childCheckin, /Still working on this \(finishing a helper step\), will share once ready\. Latest: Collected 3 sources/);
  assert.doesNotMatch(childCheckin, /elapsed|round|continuation|check-in/i);
  const bashCheckin = formatCheckinText({ elapsedMs: 65 * 60_000, state: "running", activeTool: "local_bash" });
  assert.match(bashCheckin, /Still working on this \(running a command\), will share once ready\./);
  assert.doesNotMatch(bashCheckin, /local_bash|elapsed/i);
  const zhCheckin = formatCheckinText({ elapsedMs: 300_000, state: "running", activeTool: "local_bash", userPrompt: "请排查服务日志", lastMilestone: "已收集 3 份日志" });
  assert.match(zhCheckin, /还在处理中，正在运行命令，完成后马上发你。最近进展：已收集 3 份日志/);
  const quiet = { state: "running", startedAtMs: t0, lastVisibleUpdateAtMs: null, existingCount: 0 };
  assert.equal(isCheckinDue({ ...quiet, nowMs: t0 + 89_999 }), false);
  assert.equal(isCheckinDue({ ...quiet, nowMs: t0 + 90_000 }), true);
  for (const userPrompt of ["/final\n只输出结果", "/final\r\nNo updates"]) {
    assert.equal(isCheckinDue({ ...quiet, userPrompt, nowMs: t0 + 90_000 }), true);
  }
  assert.equal(isCheckinDue({ ...quiet, userPrompt: "Translate: No updates", nowMs: t0 + 90_000 }), true);
  const ongoing = { elapsedMs: 90_000, state: "running", returnedSteps: 4 };
  assert.match(formatCheckinText(ongoing), /4 steps have returned results/);
  assert.match(formatCheckinText({ ...ongoing, userPrompt: "分析" }), /已收到 4 个步骤/);
  assert.doesNotMatch(formatCheckinText({ ...ongoing, lastMilestone: "Verified" }), /4 steps/);
  assert.doesNotMatch(formatCheckinText({ elapsedMs: 90_000, state: "running", userPrompt: "分析",
    lastMilestone: "准备重新核对", activeTool: "unfamiliar_api" }), /已完成|unfamiliar/);
  assert.doesNotMatch(zhCheckin, /长程|续跑|第.*轮|分钟/);

});

test("only explicit whole-message commands control the active run", () => {
  for (const command of ["/stop", " /cancel "]) assert.equal(parseChatCommand(command), "cancel");
  assert.equal(parseChatCommand("/status"), "status");
  for (const normal of [
    "停下", "停止", "算了", "别做了", "取消", "先停下吧！", "stop", "cancel", "Stop it!", "please cancel",
    "进展怎么样", "好了吗？", "到哪一步了", "现在进度如何？", "status", "any update?", "how's it going?", "are you done",
    "暂停", "不用了", "取消？", "/stop?", "/stop now", "/stop\nmore", "`/cancel`", "explain /status",
    "stop using var and use const instead",
    "please cancel the meeting tomorrow at 3pm",
    "帮我取消明天的会议",
    "别用旧接口了，改用新接口",
    "write a status report for Q4",
    "check the server status on prod",
    "继续排查日志并输出结论",
  ]) {
    assert.equal(parseChatCommand(normal), undefined, normal);
  }
});

test("formatInstantStatusReply and formatCancelConfirmation speak plainly without internal jargon", () => {
  const zhStatus = formatInstantStatusReply({
    state: "running",
    progressUpdates: [{ text: "已整理完 3 份对账单", kind: "result" }],
    queryText: "进展怎么样",
  });
  assert.match(zhStatus, /还在处理中.*已整理完 3 份对账单/);
  assert.doesNotMatch(zhStatus, /长程|续跑|第.*轮|continuation|round/i);

  const enStatus = formatInstantStatusReply({
    state: "running",
    activeTool: "web_search",
    queryText: "any update?",
  });
  assert.match(enStatus, /Still working on this \(searching the web\)/);
  assert.doesNotMatch(enStatus, /web_search|continuation|round/i);

  const waitZh = formatInstantStatusReply({ state: "waiting_user", queryText: "好了吗" });
  assert.match(waitZh, /等你确认/);

  assert.match(formatCancelConfirmation("停下"), /已经停下来了/);
  assert.match(formatCancelConfirmation("stop"), /stopped/i);
});

test("an early check-in counts only distinct successful reads when no milestone was sent", () => {
  const reads = Array.from({ length: 5 }, (_, i) =>
    ({ name: "private_records", argsHash: String(i), resultHash: "hidden", ok: true, read: true }));
  const first = reads.slice(0, 3);
  const check = (calls, prompt = "核对账单", policy) => firstReadCheckin(calls, 1, prompt, policy);
  assert.equal(check(first), undefined);
  const actions = reads.slice(0, 4).map(call => ({ ...call, read: false }));
  assert.match(check(actions), /正在核对/);
  assert.equal(check(actions, "/final\nNo updates"), check(actions, "No updates"));
  assert.equal(check([...actions.slice(0, 3), actions[0]]), undefined);
  assert.equal(check([...actions.slice(0, 3), { ...actions[3], ok: false }]), undefined);
  for (const last of [first[0], { ...reads[3], ok: false }, { ...reads[3], read: false },
      { ...reads[3], name: "report_progress" }]) {
    assert.equal(check([...first, last]), undefined);
  }
  const four = reads.slice(0, 4);
  assert.equal(check(four), "已完成 4 次读取，正在继续处理。");
  assert.equal(check(four, "/final\n只输出金额"), check(four));
  assert.equal(check(four, "Check receipts", { checkinIntervalMs: 0 }), undefined);
  assert.equal(check(reads), undefined);
  assert.match(firstReadCheckin(reads, 2, "Check receipts"), /5 reads/);
});
