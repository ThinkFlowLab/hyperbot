import assert from "node:assert/strict";
import test from "node:test";
import { checkNames, verified } from "./support/github-follow-up.mjs";

test("GitHub follow-up requires a real closing link and five pre-merge checks on the pinned head", () => {
  const head = "2e3ba74f12a07c56fa04e69843ebdd31c04791bd";
  const issue = { number: 255, state: "CLOSED", repository: { nameWithOwner: "ThinkFlowLab/hyperbot" } };
  const pr = { number: 256, headRefOid: head, baseRefName: "main", mergedAt: "2026-12-13T18:03:03Z",
    closingIssuesReferences: { nodes: [issue] } };
  const rows = checkNames.map(name => ({ name, app: { id: 15368 }, head_sha: head,
    conclusion: "success", completed_at: "2026-12-13T18:02:10Z" }));
  const checks = { total_count: 5, check_runs: rows };
  assert(verified(pr, checks));
  for (const bad of [{ state: "OPEN" }, { number: 254 }, { repository: { nameWithOwner: "other/repo" } }]) {
    assert(!verified({ ...pr, closingIssuesReferences: { nodes: [{ ...issue, ...bad }] } }, checks));
  }
  for (const bad of [{ headRefOid: "other" }, { baseRefName: "topic" }, { mergedAt: null }]) {
    assert(!verified({ ...pr, ...bad }, checks));
  }
  assert(!verified(pr, { ...checks, check_runs: rows.slice(1) }));
  for (const bad of [{ conclusion: "failure" }, { head_sha: "different" }, { app: { id: 1 } },
    { name: rows[1].name }, { completed_at: "2026-12-13T18:03:04Z" }]) {
    assert(!verified(pr, { ...checks, check_runs: [{ ...rows[0], ...bad }, ...rows.slice(1)] }));
  }
});
