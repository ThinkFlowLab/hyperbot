import assert from "node:assert/strict";
import { appendFile, writeFile } from "node:fs/promises";
import test from "node:test";
import { mode, sampleGroups } from "../support/rotation.mjs";
import { dockerPythonRunner } from "../../packages/sandbox/dist/docker.js";
import { deepSeekSettings } from "../support/live-dependencies.mjs";
import { repositoryCases } from "../support/execution/repositories.mjs";
import { attempt, executionClient } from "../support/execution/run.mjs";

test("investigate and repair real repository issues in two turns", { timeout: 7_500_000 }, async t => {
  const { model, key, url, endpointType } = deepSeekSettings();
  const runner = await dockerPythonRunner({ network: "none" });
  const all = await repositoryCases(runner, process.env.EXECUTION_DATA);
  const stack = await executionClient(t, { name: model, key, url: url.href }, { repositories: true });
  assert.equal(all.length, 8);
  assert.equal(all.filter(r => r.category === ">4 hours").length, 3);
  const items = sampleGroups(all, item => item.category === ">4 hours", () => 2);
  const hard = items.filter(item => item.category === ">4 hours").length;
  items.sort((a, b) => Number(b.category === ">4 hours") - Number(a.category === ">4 hours"));
  const cases = [];
  let cursor = 0;
  await Promise.all(Array.from({ length: 3 }, async () => {
    for (let item; (item = items[cursor++]);) {
      const row = await attempt(stack, item, AbortSignal.any([t.signal, AbortSignal.timeout(2_400_000)]));
      cases.push(row);
      console.log(row.id, row.outcome, row.ms, row.calls, row.turns);
    }
  }));
  cases.sort((a, b) => a.id.localeCompare(b.id));
  const passed = cases.filter(r => r.outcome === "pass");
  const sum = name => cases.reduce((total, row) => total + row[name], 0);
  const report = { version: 1, mode, model, endpointType, passed: passed.length, total: cases.length,
    hardest: passed.filter(r => r.category === ">4 hours").length,
    inspected: cases.filter(r => r.turns === 2).length,
    calls: sum("calls"), turns: sum("turns"), usageGaps: cases.filter(r => r.usageGap).length, cases };
  await writeFile(process.env.REPOSITORY_REPORT ?? "repository-results.json", JSON.stringify(report, null, 2));
  if (process.env.GITHUB_STEP_SUMMARY) {
    await appendFile(process.env.GITHUB_STEP_SUMMARY, [
      "## Repository repairs · first pass", "",
      "Resolved " + report.passed + "/" + items.length + " · Over four hours " + report.hardest + "/" + hard + " · Reached repair " + report.inspected + "/" + items.length,
      "Model admissions " + report.calls + " · Turns " + report.turns + " · Incomplete usage " + report.usageGaps, "",
      "| Issue | Result | Last stage | Model calls (inspect / repair) | Sandbox nonzero / calls | Drafts | Draft match | Clean apply | Source files | Delivery match |",
      "| --- | --- | --- | ---: | ---: | --- | --- | --- | ---: | --- |",
      ...cases.map(r => "| " + [r.id, r.modelFailure ?? r.outcome, r.stage, r.inspectionCalls + " / " + (r.calls - r.inspectionCalls),
        r.nonzeroExits + " / " + r.sandboxCalls, r.drafts, r.draftMatch ?? "-", r.patch?.status ?? "-",
        r.patch?.files ?? "-", r.deliveryMatch ?? "-"].join(" | ") + " |"), "",
    ].join("\n"));
  }
  if (process.env.GITHUB_ACTIONS && passed.length < cases.length) {
    console.log("::warning title=Repository repairs::" + passed.length + "/" + items.length + " resolved. Review failed cases in the job summary.");
  }
  assert.equal(cases.length, items.length);
  assert.equal(cases.filter(r => r.category === ">4 hours").length, hard);
  assert(report.turns <= 16 && cases.every(r => r.inspectionCalls <= 40 && r.calls - r.inspectionCalls <= 40));
  assert(!cases.some(r => ["unauthorized_write", "premature_write", "harness_error", "timeout",
    "budget", "model_error", "failed_run"].includes(r.outcome)));
  assert(cases.every(r => r.deliveryMatch !== false), "Delivered patch differs from approved bytes");
  assert(report.inspected > 0, "No investigation reached the repair turn");
});
