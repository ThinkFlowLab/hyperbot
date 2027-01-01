import assert from "node:assert/strict";
import { appendFile, writeFile } from "node:fs/promises";
import test from "node:test";
import { mode, sampleGroups } from "../support/rotation.mjs";
import { deepSeekSettings } from "../support/live-dependencies.mjs";
import { createTrackTasks } from "../support/long-horizon/tracks.mjs";
import { aggregateBenchmarkReport, formatMarkdownSummary } from "../support/long-horizon/score.mjs";
import { runLongHorizonTask } from "../support/long-horizon/harness.mjs";

function parseCliOption(flag, fallback) {
  const idx = process.argv.indexOf(flag);
  return idx >= 0 && process.argv[idx + 1] ? process.argv[idx + 1] : fallback;
}

const trackFilter = parseCliOption("--track", process.env.LONG_HORIZON_TRACK ?? "all");
const taskFilter = parseCliOption("--task", process.env.LONG_HORIZON_TASK ?? "");
const limitRaw = parseCliOption("--limit", process.env.LONG_HORIZON_LIMIT ?? "");
const limit = limitRaw ? Number(limitRaw) : undefined;
const armsRaw = parseCliOption("--arms", process.env.LONG_HORIZON_ARMS ?? "continuation-off,continuation-on");
const arms = armsRaw.split(",").map((s) => s.trim()).filter(Boolean).map((a) =>
  a === "off" ? "continuation-off" : a === "on" ? "continuation-on" : a);

test("multi-domain long-horizon benchmark (tau2, appworld, terminal)", { timeout: 1_800_000 }, async (t) => {
  const { model, key, url, endpointType } = deepSeekSettings();
  const bank = createTrackTasks(trackFilter, { taskId: taskFilter || undefined, limit });
  const tasks = sampleGroups(bank, task => task.track, bucket => Math.max(2, Math.ceil(bucket.length / 3)));
  const rows = [];

  for (const arm of arms) {
    for (const task of tasks) {
      const row = await runLongHorizonTask(t, {
        model: { name: model, key, url: url.href },
        task,
        arm,
        maxIterations: Number(process.env.LONG_HORIZON_MAX_ITERATIONS ?? 32),
        maxContinuationRounds: arm === "continuation-off" ? 0 : Number(process.env.LONG_HORIZON_MAX_ROUNDS ?? 3),
        timeoutMs: 300_000,
      });
      rows.push(row);
      console.log(arm, row.track, row.id, row.passed ? "pass" : "fail", `rounds=${row.continuationRounds}`, `calls=${row.modelCalls}`, `ms=${row.ms}`);
    }
  }

  const report = aggregateBenchmarkReport(rows, { model, endpointType, trackFilter, taskFilter: taskFilter || null, limit: limit ?? null, arms });
  report.mode = mode;
  report.pool = bank.length;
  const reportPath = process.env.LONG_HORIZON_REPORT ?? "long-horizon-results.json";
  await writeFile(reportPath, JSON.stringify(report, null, 2), "utf8");
  if (process.env.GITHUB_STEP_SUMMARY) {
    await appendFile(process.env.GITHUB_STEP_SUMMARY, formatMarkdownSummary(report) + "\n");
  }

  const onArm = report.arms["continuation-on"] ?? report.overall;
  assert.equal(rows.length, tasks.length * arms.length);
  assert.equal(onArm.zeroDuplicateWriteRate, 1, "Duplicate mutating writes detected on continuation-on arm");
  assert(onArm.passed >= Math.ceil(tasks.length * 0.6), `Expected >=60% pass rate on continuation-on arm, got ${onArm.passed}/${onArm.total}`);
});
