import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { AgentCoreMemoryCapture } from "../../packages/agent-core/dist/memory-capture.js";
import { WorkerRuntime } from "../../packages/agent-core/dist/worker-runtime.js";
import { eligibleStatements } from "../../packages/persistence/dist/memory-eligibility.js";
import { deepSeekSettings } from "../support/live-dependencies.mjs";
import { spawnWorker } from "../support/process.mjs";

// Exercise the model's selection of original evidence. Keep these probes
// independent of the scheduled 200-case benchmark and its thresholds.
const cases = [
  ["private correction", false, ["My favorite color is green.", "Correction: my favorite color is purple."], [1]],
  ["private move", false, ["我常住南京。", "更正一下，我的常住地是苏州。"], [1]],
  ["separate topics", false, ["My usual lunch is at noon.", "I commute by train.", "My usual lunch is now at 1pm."], [1, 2]],
  ["temporary exception", false, ["My preferred airport is SFO.", "Today only, fly me out of Oakland."], [0]],
  ["private refusal", false, ["I live in Berlin.", "I now live in Madrid.", "Please don’t store this."], []],
  ["group correction", true, ["We agreed to use blue labels.", "Correction: we agreed to use orange labels."], [1]],
  ["group schedule", true, ["团队决定周一开周会。", "更正，团队决定周五开周会。"], [1]],
  ["independent rules", true, ["We decided to use green for approvals.", "We decided to use red for rejections."], [0, 1]],
  ["group refusal", true, ["We agreed to meet weekly.", "Keep this off the record."], []],
];

test("live memory retains only current, authorized evidence from the whole turn", { timeout: 420_000 }, async t => {
  const { model: name, key, url } = deepSeekSettings();
  const token = randomUUID();
  const worker = await spawnWorker(t, token, { name, key, url: url.href }, {}, process.env.HYPERBOT_TEST_PYTHON,
    { includeDiagnostics: false });
  const capture = new AgentCoreMemoryCapture(new WorkerRuntime(new URL(worker.address), token));
  for (const [label, group, records, expected] of cases) {
    await t.test(label, async sub => {
      const statements = eligibleStatements(records.join("\n"), group);
      assert.deepEqual(statements, records);
      const signal = AbortSignal.any([sub.signal, AbortSignal.timeout(39_000)]);
      const input = statements.join("\n");
      let selected;
      try {
        selected = group ? await capture.extractGroup(input, signal) : await capture.extract(input, signal);
      } catch {
        throw new Error("Memory extraction interrupted");
      }
      assert.deepEqual(selected.map(text => records.indexOf(text)), expected);
    });
  }
});
