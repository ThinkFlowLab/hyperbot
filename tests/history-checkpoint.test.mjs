import assert from "node:assert/strict";
import test from "node:test";

test("checkpoint history covers every source when a retry crosses the Worker message limit", async t => {
  const { RollingSummary } = await import("../packages/core/dist/index.js");
  const history = Array.from({ length: 1031 }, (_, i) =>
    ({ kind: "turn", id: String(i), value: { input: "review", output: "x".repeat(100) } }));
  const requests = [];
  const policy = new RollingSummary(({ previous, sources }) => {
    requests.push(sources.length);
    return previous?.text ?? "First ID " + sources[0].id;
  }, "checkpoint", "1", 12288, 2, 1024, 200, {});
  const fragments = await policy.compact(history, 12288, t.signal);
  assert.equal(fragments[0].text, "First ID 0");
  assert.ok(requests.every(n => n <= 1024));
  assert.deepEqual(fragments.flatMap(f => f.sourceIds ?? [f.sourceId]), history.map(s => s.id));
});
