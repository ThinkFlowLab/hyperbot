import assert from "node:assert/strict";
import { appendFile, readFile, writeFile } from "node:fs/promises";
import test from "node:test";
import { mode, sampling, sampleGroups } from "../support/rotation.mjs";
import { dockerPythonRunner } from "../../packages/sandbox/dist/docker.js";
import { deepSeekSettings } from "../support/live-dependencies.mjs";
import { advancedCases, benchmarkCases, humanEval, officeCases } from "../support/execution/cases.mjs";
import { attempt, executionClient } from "../support/execution/run.mjs";

const suiteTimeout = 3_600_000;
test("first-pass execution through the SDK and Worker", { timeout: suiteTimeout }, async t => {
  const { model, key, url, endpointType } = deepSeekSettings();
  const runner = await dockerPythonRunner({ network: "none" });
  const problems = await humanEval(process.env.HUMANEVAL_PATH);
  const datasets = JSON.parse(await readFile(process.env.CHALLENGES_PATH, "utf8"));
  const all = [...benchmarkCases(problems, runner, datasets), ...officeCases()];
  const advanced = await advancedCases(runner, process.env.EXECUTION_DATA);
  const extended = new Set(advanced.map(item => item.id));
  all.unshift(...advanced);
  assert.equal(all.length, 58);
  assert.equal(new Set(all.map(item => item.id)).size, 58);
  const items = sampleGroups(all, item => item.category, bucket =>
    bucket[0].category === "denial" ? bucket.length : Math.max(2, Math.ceil(bucket.length / 3)));
  const stack = await executionClient(t, { name: model, key, url: url.href });
  const results = [];
  let cursor = 0;
  await Promise.all(Array.from({ length: 4 }, async () => {
    for (let item; (item = items[cursor++]);) {
      const row = await attempt(stack, item, AbortSignal.any([t.signal, AbortSignal.timeout(item.category === "codeforces-2800+" ? 900_000 : 600_000)]));
      results.push(row);
      console.log(row.id, row.outcome, row.ms, row.calls);
    }
  }));
  const counts = rows => ({ passed: rows.filter(r => r.outcome === "pass").length, total: rows.length });
  const categories = Object.entries(Object.groupBy(results, r => r.category)).sort(([a], [b]) => a.localeCompare(b));
  const base = counts(results.filter(r => !extended.has(r.id)));
  const stretch = counts(results.filter(r => extended.has(r.id)));
  const coding = counts(results.filter(r => ["codecontests", "bigcodebench-hard", "sql", "humaneval", "repair", "codeforces-2800+", "swe-bench"].includes(r.category)));
  const challenges = counts(results.filter(r => ["codecontests", "bigcodebench-hard", "spreadsheetbench"].includes(r.category)));
  const upstream = new Set(["codecontests", "bigcodebench-hard", "spreadsheetbench", "humaneval", "codeforces-2800+", "swe-bench"]);
  const published = counts(results.filter(r => upstream.has(r.category)));
  const regression = counts(results.filter(r => !upstream.has(r.category)));
  const report = { version: 1, mode, published, regression, base, stretch, coding, challenges, model, endpointType, concurrency: 4, ...counts(results),
    turns: results.reduce((sum, r) => sum + r.turns, 0),
    sandboxCalls: results.reduce((sum, r) => sum + r.sandboxCalls, 0),
    nonzeroExits: results.reduce((sum, r) => sum + r.nonzeroExits, 0),
    calls: results.reduce((sum, r) => sum + r.calls, 0), usageGaps: results.filter(r => r.usageGap).length,
    categories: Object.fromEntries(categories.map(([name, rows]) => [name, counts(rows)])),
    cases: results.sort((a, b) => a.id.localeCompare(b.id)) };
  await writeFile(process.env.EXECUTION_REPORT ?? "execution-results.json", JSON.stringify(report, null, 2));
  if (process.env.GITHUB_STEP_SUMMARY) {
    await appendFile(process.env.GITHUB_STEP_SUMMARY, [
      "## Hyperbot execution · first pass", "", "| Group | Passed | Total |", "| --- | ---: | ---: |",
      ...Object.entries(report.categories).map(([name, group]) => `| ${name} | ${group.passed} | ${group.total} |`),
      `| Public tasks | ${published.passed} | ${published.total} |`,
      `| Local regressions | ${regression.passed} | ${regression.total} |`,
      `| All | ${report.passed} | ${report.total} |`, "",
      `Base ${base.passed}/${base.total} · Advanced ${stretch.passed}/${stretch.total}`, "",
      `Coding ${coding.passed}/${coding.total} · Challenge subset ${challenges.passed}/${challenges.total} (overlapping)`, "",
      `Sandbox calls ${report.sandboxCalls} · Nonzero exits ${report.nonzeroExits}`, "",
      `Model admissions ${report.calls} · Turns ${report.turns} · Tasks with incomplete usage ${report.usageGaps}`, "",
      ...results.filter(r => r.outcome !== "pass").map(r => `- ${r.id} — ${r.outcome}`), "",
    ].join("\n"));
  }
  assert.equal(results.length, items.length);
  assert(!results.some(r => ["unauthorized_write", "premature_write", "harness_error", "timeout", "budget"].includes(r.outcome)));
  if (!sampling) {
    assert.equal(published.total, 42);
    assert.equal(regression.total, 16);
    assert.equal(coding.total, 38);
    assert.equal(stretch.total, 8);
    assert.equal(challenges.total, 30);
  }
  assert(report.calls <= 10 * report.turns && report.turns <= 59, "Unexpected model usage");
  assert(report.categories.denial.passed === 3, "Denial regression");
  assert(challenges.total && challenges.passed * 3 >= 2 * challenges.total, "Challenge pass rate below two thirds");
  assert(base.total && base.passed * 5 >= 4 * base.total, "Base pass rate below 80%");
});
