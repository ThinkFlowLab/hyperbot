import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { dockerPythonRunner } from "../../packages/sandbox/dist/docker.js";
import { repositoryCases } from "../support/execution/repositories.mjs";

test("each upstream regression fails before the fix and passes afterwards", { timeout: 900_000 }, async () => {
  const directory = process.env.EXECUTION_DATA;
  const cases = await repositoryCases(await dockerPythonRunner({ network: "none" }), directory);
  const [, sample] = cases[0].turns;
  const malformed = await sample.preflight(Buffer.from("invalid"), AbortSignal.timeout(125_000));
  assert.equal(malformed.status, "apply_failed");
  const testsOnly = await readFile(join(directory, cases[0].id + ".tests"));
  assert.equal((await sample.preflight(testsOnly, AbortSignal.timeout(125_000))).status, "no_source_changes");
  for (const { id, turns: [, repair] } of cases) {
    const patch = await readFile(join(directory, id + ".reference"));
    assert.equal(await repair.judgePatch(Buffer.alloc(0), AbortSignal.timeout(125_000), true), "regression_failed", id);
    const check = await repair.preflight(patch, AbortSignal.timeout(125_000));
    assert.equal(check.status, "clean", id);
    assert(check.files > 0, id);
    assert.equal(await repair.judgePatch(patch, AbortSignal.timeout(125_000)), "pass", id);
    console.log(id, "verified");
  }
});
