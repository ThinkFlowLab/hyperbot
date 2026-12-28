import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { dockerPythonRunner } from "../../packages/sandbox/dist/docker.js";
import { advancedCases, benchmarkCases, humanEval } from "../support/execution/cases.mjs";

test("the execution judges accept references and reject broken submissions", { timeout: 480_000 }, async () => {
  const load = async name => JSON.parse(await readFile(join(process.env.EXECUTION_DATA, name), "utf8"));
  const datasets = await load("challenges.json");
  const controls = await load("controls.json");
  const problems = await humanEval(process.env.HUMANEVAL_PATH);
  for (const p of problems) controls["humaneval-" + p.task_id.split("/")[1]] = p.prompt + p.canonical_solution;
  for (const s of datasets.sheets) controls["spreadsheetbench-" + s.id] = JSON.stringify(s.expected);
  Object.assign(controls, {
    "sql-totals": "SELECT team,sum(points) FROM scores WHERE points IS NOT NULL GROUP BY team ORDER BY sum(points) DESC,team",
    "sql-missing": "SELECT team FROM scores GROUP BY team HAVING count(points)=0 ORDER BY team",
    "sql-latest": "SELECT team,points FROM scores WHERE id IN (SELECT max(id) FROM scores GROUP BY team) ORDER BY team",
    "sql-leaders": "SELECT id FROM scores s WHERE points=(SELECT max(points) FROM scores WHERE team=s.team) ORDER BY id",
    "repair-median": "from statistics import median as m\ndef median(xs): return m(xs) if xs else None",
    "repair-batches": "def batches(xs,n):\n if n<=0: raise ValueError\n return [xs[i:i+n] for i in range(0,len(xs),n)]",
  });
  const runner = await dockerPythonRunner({ network: "none" });
  const cases = benchmarkCases(problems, runner, datasets);
  assert.equal(cases.length, 40);
  for (const { id, category, turns: [turn] } of await advancedCases(runner, process.env.EXECUTION_DATA)) {
    if (category !== "swe-bench") continue;
    const patch = await readFile(join(process.env.EXECUTION_DATA, "swe", id.split("-").at(-1) + ".diff"));
    assert.equal(await turn.check(Buffer.alloc(0), AbortSignal.timeout(125_000)), false, id);
    assert.equal(await turn.check(patch, AbortSignal.timeout(125_000)), true, id);
  }
  let index = 0;
  await Promise.all(Array.from({ length: 3 }, async () => {
    while (index < cases.length) {
      const { id, category, turns: [turn] } = cases[index++];
      const wrong = { sql: "SELECT 0", spreadsheetbench: "[[0]]", repair: turn.files[0]?.bytes };
      const check = data => turn.check(Buffer.from(data), AbortSignal.timeout(125_000));
      assert.equal(await check(controls[id]), true, id + " rejected its reference");
      assert.equal(await check(wrong[category] ?? "raise SystemExit(0)"), false, id + " accepted an incorrect solution");
    }
  }));
});
