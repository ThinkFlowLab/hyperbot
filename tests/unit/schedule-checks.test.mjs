import test from "node:test";
import assert from "node:assert/strict";
import { ScheduleChecks } from "../../packages/persistence/dist/schedule-checks.js";

const rule = { id: "monitor", instruction: "Review updates", userId: "owner", botId: "bot", groupId: null };
const reader = snapshot => ({ effect: "read", granted: scope => scope.userId === "owner" && !scope.groupId, snapshot });
const engine = snapshot => new ScheduleChecks(new Map([["issues", reader(snapshot)]]));

test("silent values, summaries, wake prompts and stable per-source cursors", () => {
  for (const value of [false, null, undefined, "", "   ", { wake: false }]) {
    assert.deepEqual(engine(() => value).run(rule, ["issues"], []), { summary: "No change", cursor: [] });
  }
  assert.equal(engine(() => true).run(rule, ["issues"], []).prompt, rule.instruction);
  assert.equal(engine(() => "New release").run(rule, ["issues"], []).prompt, "New release");
  assert.equal(engine(() => ({ wake: false, summary: "Polling" })).run(rule, ["issues"], []).summary, "Polling");
  const source = engine(scope => {
    assert(Object.isFrozen(scope));
    assert(!("instruction" in scope));
    return { prompt: "New issue", key: "__proto__", summary: "1 issue" };
  });
  const first = source.run(rule, ["issues"], []);
  assert.equal(first.prompt, "New issue");
  assert.equal(first.summary, "1 issue");
  assert.equal(source.run(rule, ["issues"], first.cursor).prompt, undefined);
});

test("unknown, writing, ungranted, recursive and over-budget programs fail closed", () => {
  let calls = 0;
  const read = reader(() => { calls++; return true; });
  const entries = Array.from({ length: 26 }, (_, i) => ["source" + i, read]);
  const checks = new ScheduleChecks(new Map([...entries, ["write", { ...read, effect: "write" }],
    ["schedule_follow_up", read], ["loop", reader(() => checks.run(rule, ["loop"], []))]]));
  for (const names of [[], ["write"], ["source1", "unknown"], ["source1", "source1"], ["__proto__"],
    ["schedule_follow_up"], ["loop"], entries.map(([name]) => name)]) {
    assert.throws(() => checks.run(rule, names, []), /unavailable/);
  }
  assert.throws(() => checks.run({ ...rule, groupId: "another" }, ["source0"], []));
  assert.equal(calls, 0);
  assert.throws(() => checks.run(rule, ["source0"], Array(65).fill("a")));
  assert.throws(() => checks.run(rule, ["source0"], ["a".repeat(65536)]));
  assert.throws(() => engine(() => ({ key: "x".repeat(1025), wake: true })).run(rule, ["issues"], []));
  assert.throws(() => engine(() => ({ write: true, prompt: "bad" })).run(rule, ["issues"], []));
  assert.throws(() => engine(() => "y".repeat(8001)).run(rule, ["issues"], []));
  assert.equal(checks.run(rule, entries.slice(0, 25).map(([name]) => name), []).prompt.split("\n").length, 25);
  assert.equal(calls, 25);
});
