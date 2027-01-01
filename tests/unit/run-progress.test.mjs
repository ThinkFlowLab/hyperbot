import assert from "node:assert/strict";
import test from "node:test";
import {
  evaluateProgressUpdate,
  formatCheckinText,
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

test("evaluateProgressUpdate enforces state suppression, dedupe, throttling, and cap", () => {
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

  assert.deepEqual(
    evaluateProgressUpdate(stored, { kind: "decision", text: "Switched strategy", atMs: t0 + 5_000 }, "running"),
    { accept: false, reason: "throttled" },
  );

  const blocker = evaluateProgressUpdate(stored, { kind: "blocker", text: "Rate limited by upstream", atMs: t0 + 5_000 }, "running");
  assert.equal(blocker.accept, true);

  const second = evaluateProgressUpdate(stored, { kind: "plan_change", text: "Split into 2 batches", atMs: t0 + 20_000 }, "running");
  assert.equal(second.accept, true);

  assert.deepEqual(
    evaluateProgressUpdate(stored, { kind: "result", text: "Another milestone", atMs: t0 + 60_000 }, "running", { maxUpdates: 1 }),
    { accept: false, reason: "cap_reached" },
  );
});

test("isCheckinDue and formatCheckinText cover active, waiting_child, waiting_user, and terminal states", () => {
  const t0 = Date.parse("2027-01-01T00:00:00.000Z");
  const policy = { checkinIntervalMs: 300_000, maxUpdates: 24 };

  assert.equal(isCheckinDue({ state: "running", startedAtMs: t0, lastVisibleUpdateAtMs: null, nowMs: t0 + 299_999, existingCount: 0, policy }), false);
  assert.equal(isCheckinDue({ state: "running", startedAtMs: t0, lastVisibleUpdateAtMs: null, nowMs: t0 + 300_000, existingCount: 0, policy }), true);
  assert.equal(isCheckinDue({ state: "waiting_child", startedAtMs: t0, lastVisibleUpdateAtMs: t0 + 100_000, nowMs: t0 + 400_000, existingCount: 1, policy }), true);
  assert.equal(isCheckinDue({ state: "running", startedAtMs: t0, lastVisibleUpdateAtMs: t0 + 250_000, nowMs: t0 + 400_000, existingCount: 1, policy }), false);

  for (const suppressed of ["queued", "waiting_user", "succeeded", "failed", "interrupted", "cancelled"]) {
    assert.equal(isCheckinDue({ state: suppressed, startedAtMs: t0, lastVisibleUpdateAtMs: null, nowMs: t0 + 600_000, existingCount: 0, policy }), false);
  }

  assert.match(
    formatCheckinText({ elapsedMs: 300_000, state: "waiting_child", activeChildren: 2, lastMilestone: "Collected 3 sources" }),
    /Still working \(5m elapsed\) — Waiting on 2 subagents\. Last update: Collected 3 sources/,
  );
  assert.match(
    formatCheckinText({ elapsedMs: 65 * 60_000, state: "running", activeTool: "local_bash" }),
    /Still working \(1h 5m elapsed\) — Running local_bash\./,
  );
});
