import assert from "node:assert/strict";
import test from "node:test";
import { memoryState } from "../support/memory-state.mjs";

test("the 85 stateful memory cases work without a model", () => {
  const cases = new Set();
  const failures = [];
  memoryState((name, i, passed) => {
    const id = name + "-" + i;
    assert.ok(!cases.has(id));
    cases.add(id);
    if (!passed) failures.push(id);
  });
  assert.equal(cases.size, 85);
  assert.deepEqual(failures, []);
});
