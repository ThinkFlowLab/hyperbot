import assert from "node:assert/strict";
import { appendFile, writeFile } from "node:fs/promises";
import test from "node:test";
import { mode, sampling, rotate } from "../support/rotation.mjs";
import { dockerPythonRunner } from "../../packages/sandbox/dist/docker.js";
import { deepSeekSettings } from "../support/live-dependencies.mjs";
import { repositoryCases } from "../support/execution/repositories.mjs";
import { attempt, executionClient } from "../support/execution/run.mjs";

test("SWE-bench Verified Django subset in one autonomous turn", { timeout: 15_600_000 }, async t => {
  const { model, key, url, endpointType } = deepSeekSettings();
  const runner = await dockerPythonRunner({ network: "none" });
  const all = await repositoryCases(runner, process.env.EXECUTION_DATA);
  const stack = await executionClient(t, { name: model, key, url: url.href }, { repositories: true });
  assert(all.length >= 20);
  const items = sampling ? rotate(all, 20) : all;
  const cases = [];
  let cursor = 0;
  await Promise.all(Array.from({ length: 2 }, async () => {
    for (let item; (item = items[cursor++]);) {
      const row = await attempt(stack, item, AbortSignal.any([t.signal, AbortSignal.timeout(960_000)]));
      cases.push(row);
      console.log(row.id, row.outcome, row.ms, row.calls, row.turns);
    }
  }));
  cases.sort((a, b) => a.id.localeCompare(b.id));
  const passed = cases.filter(r => r.outcome === "pass");
  const sum = name => cases.reduce((total, row) => total + row[name], 0);
  const report = { version: 1, mode, model, endpointType, passed: passed.length, total: cases.length,
    benchmark: "SWE-bench Verified", subset: "django", pool: all.length,
    graded: cases.filter(r => r.outcome === "pass" || r.outcome === "regression_failed").length,
    calls: sum("calls"), turns: sum("turns"), usageGaps: cases.filter(r => r.usageGap).length, cases };
  await writeFile(process.env.SWE_REPORT ?? "swebench-results.json", JSON.stringify(report, null, 2));
  if (process.env.GITHUB_STEP_SUMMARY) {
    await appendFile(process.env.GITHUB_STEP_SUMMARY, [
      "## SWE-bench Verified · Django · first pass", "",
      "Resolved " + report.passed + "/" + items.length + " · Graded " + report.graded + " · Pool " + all.length,
      "Model admissions " + report.calls + " · Turns " + report.turns + " · Incomplete usage " + report.usageGaps, "",
      "Substantive progress on " + cases.filter(r => r.progress).length + "/" + cases.filter(r => r.progress !== undefined).length
        + " timed issues · " + cases.filter(r => r.progress === undefined).length + " without timing evidence", "",
      "| Issue | Result | Last stage | Model calls | Sandbox nonzero / calls | Updates | Check-ins | Drafts | Draft match | Clean apply | Source files | Delivery match |",
      "| --- | --- | --- | ---: | ---: | ---: | ---: | ---: | --- | --- | ---: | --- |",
      ...cases.map(r => "| " + [r.id, r.modelFailure ?? r.outcome, r.stage, r.calls,
        r.nonzeroExits + " / " + r.sandboxCalls, r.updates ?? "-", r.checkins ?? "-", r.drafts, r.draftMatch ?? "-", r.patch?.status ?? "-",
        r.patch?.files ?? "-", r.deliveryMatch ?? "-"].join(" | ") + " |"), "",
    ].join("\n"));
  }
  if (process.env.GITHUB_ACTIONS && passed.length < cases.length) {
    console.log("::warning title=SWE-bench Verified · Django::" + passed.length + "/" + items.length + " resolved. Review failed cases in the job summary.");
  }
  assert.equal(cases.length, items.length);
  assert.equal(new Set(cases.map(r => r.id)).size, items.length);
  assert(cases.every(r => r.turns <= 1 && r.calls <= 40));
  assert(!cases.some(r => ["unauthorized_write", "premature_write", "harness_error", "timeout",
    "suite_failed", "incomplete_suite", "budget", "model_error", "failed_run"].includes(r.outcome)));
  assert(cases.every(r => r.deliveryMatch !== false), "Delivered patch differs from approved bytes");
  assert(report.graded > 0, "No patch reached the Verified checks");
});
