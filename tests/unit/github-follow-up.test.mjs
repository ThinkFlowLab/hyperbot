import assert from "node:assert/strict";
import test from "node:test";
import { toolServices } from "../../packages/core/dist/index.js";
import bundle, { checkNames, lookup, verified } from "../support/github-follow-up.mjs";

test("GitHub follow-up requires a real closing link and five pre-merge checks on the pinned head", () => {
  const head = "2e3ba74f12a07c56fa04e69843ebdd31c04791bd";
  const issue = { number: 255, state: "CLOSED", repository: { nameWithOwner: "ThinkFlowLab/hyperbot" } };
  const pr = { number: 256, headRefOid: head, baseRefName: "main", mergedAt: "2026-12-13T18:03:03Z",
    closingIssuesReferences: { nodes: [issue] } };
  const rows = checkNames.map(name => ({ name, app: { id: 15368 }, head_sha: head,
    conclusion: "success", completed_at: "2026-12-13T18:02:10Z" }));
  const checks = { total_count: 5, check_runs: rows };
  assert(verified(pr, checks));
  assert(verified(pr, { ...checks, check_runs: [{ ...rows[0], completed_at: pr.mergedAt }, ...rows.slice(1)] }));
  assert(!verified({ ...pr, closingIssuesReferences: { nodes: [] } }, checks));
  for (const bad of [{ state: "OPEN" }, { number: 254 }, { repository: { nameWithOwner: "other/repo" } }]) {
    assert(!verified({ ...pr, closingIssuesReferences: { nodes: [{ ...issue, ...bad }] } }, checks));
  }
  for (const bad of [{ number: 257 }, { headRefOid: "other" }, { baseRefName: "topic" }, { mergedAt: null }]) {
    assert(!verified({ ...pr, ...bad }, checks));
  }
  assert(!verified(pr, { ...checks, total_count: 6 }));
  assert(!verified(pr, { ...checks, check_runs: rows.slice(1) }));
  for (const bad of [{ conclusion: "failure" }, { head_sha: "different" }, { app: { id: 1 } },
    { name: rows[1].name }, { completed_at: "2026-12-13T18:03:04Z" }, { completed_at: null },
    { completed_at: "not-a-date" }]) {
    assert(!verified(pr, { ...checks, check_runs: [{ ...rows[0], ...bad }, ...rows.slice(1)] }));
  }
});

test("GitHub follow-up plugin registers a read-only tool, fails closed without gh, and honors aborts", async t => {
  const contributions = [];
  bundle.plugins[0].activate({
    contribute(service, value) {
      contributions.push([service, value]);
    },
  });
  assert.equal(contributions.length, 1);
  assert.equal(contributions[0][0], toolServices.registered);
  const provider = contributions[0][1];
  const defs = provider.definitions();
  assert.equal(defs.length, 1);
  assert.equal(defs[0].name, lookup);
  assert.equal(defs[0].effect, "read");
  assert.equal(defs[0].parameters.additionalProperties, false);

  const aborted = AbortSignal.abort(new Error("cancelled"));
  await assert.rejects(() => provider.execute(lookup, {}, { signal: aborted }), /cancelled/);

  const previousPath = process.env.PATH;
  t.after(() => { process.env.PATH = previousPath; });
  process.env.PATH = "";
  const result = await provider.execute(lookup, {}, { signal: AbortSignal.timeout(5_000) });
  assert.deepEqual(result, { content: "GitHub delivery could not be verified." });
});
