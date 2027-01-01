import assert from "node:assert/strict";
import test from "node:test";
import { modelReply, startFakeModel } from "../support/openai.mjs";
import { createTrackTasks } from "../support/long-horizon/tracks.mjs";
import { aggregateBenchmarkReport } from "../support/long-horizon/score.mjs";
import { runLongHorizonTask } from "../support/long-horizon/harness.mjs";

function toolCallReply(res, body, id, name, args) {
  return modelReply(res, body, {
    role: "assistant",
    content: null,
    tool_calls: [{ id, type: "function", function: { name, arguments: JSON.stringify(args) } }],
  }, { id, model: "lh-fixture" });
}

test("long-horizon ST smoke exercises tau2 continuation, appworld steering, and terminal fault recovery", { timeout: 120_000 }, async (t) => {
  const [tau2, appworld, terminal] = createTrackTasks("all");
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
      return modelReply(res, body, { role: "assistant", content: "Inspected order O-77 email; ready to reconcile." }, { id, model: "lh-fixture" });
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
