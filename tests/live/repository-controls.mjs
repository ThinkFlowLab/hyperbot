import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { dockerPythonRunner } from "../../packages/sandbox/dist/docker.js";
import { rotate } from "../support/rotation.mjs";
import { repositoryCases } from "../support/execution/repositories.mjs";

test("each upstream regression fails before the fix and passes afterwards", { timeout: 2_400_000 }, async () => {
  const directory = process.env.EXECUTION_DATA;
  const cases = await repositoryCases(await dockerPythonRunner({ network: "none" }), directory);
  assert.equal(cases.length, 29);
  const covered = new Set();
  for (let day = 0; day < 2; day++) {
    const daily = rotate(cases, 20, 1, day);
    assert.equal(new Set(daily.map(c => c.id)).size, 20);
    assert.equal(daily[0], cases[0]);
    for (const c of daily) covered.add(c.id);
  }
  assert.equal(covered.size, cases.length);
  const [sample] = cases[0].turns;
  const malformed = await sample.preflight(Buffer.from("invalid"), AbortSignal.timeout(125_000));
  assert.equal(malformed.status, "apply_failed");
  const testsOnly = await readFile(join(directory, cases[0].id + ".tests"));
  assert.equal((await sample.preflight(testsOnly, AbortSignal.timeout(125_000))).status, "no_source_changes");
  for (const { id, turns: [repair] } of cases) {
    const patch = await readFile(join(directory, id + ".reference"));
    assert.equal(await repair.judgePatch(Buffer.alloc(0), AbortSignal.timeout(125_000), true), "regression_failed", id);
    const check = await repair.preflight(patch, AbortSignal.timeout(125_000));
    assert.equal(check.status, "clean", id);
    assert(check.files > 0, id);
    assert.equal(await repair.judgePatch(patch, AbortSignal.timeout(125_000)), "pass", id);
    console.log(id, "verified");
  }
});
