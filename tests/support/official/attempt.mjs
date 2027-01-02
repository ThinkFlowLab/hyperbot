import { collectToolEvidence, searchUnavailable } from "../gaia-run-evidence.mjs";

// Only aggregate metrics leave the run. Use the same counters on both paths.
export function recordWebEvidence(db, runId, entry) {
  const { evidence } = collectToolEvidence(db, { runId });
  const s = evidence.searchOutcomes;
  entry.searchCalls = Object.values(s).reduce((n, count) => n + count, 0);
  entry.withSources = s.distinct + s.repeated + s.partial;
  entry.failedSearches = s.unavailable + s.missing_credentials;
  entry.searchBudgetExhausted = s.budget_exhausted + (evidence.partialBudgetCalls ?? 0);
  if (evidence.omittedQueries) {
    entry.omittedQueries = evidence.omittedQueries;
    entry.partialBudgetCalls = evidence.partialBudgetCalls;
  }
  entry.pageFailures = evidence.pageFailures;
  const reads = evidence.webReads.fetch_webpage;
  entry.pageBudgetExhausted = reads?.retrieval_budget_exhausted ?? 0;
  entry.pagesRead = reads?.ok ?? 0;
  entry.pagesUnavailable = reads?.unavailable ?? 0;
  if (searchUnavailable(evidence)) entry.searchUnavailable = true;
}

export async function cancelIncompleteRun(client, runId, entry, db) {
  await client.cancelRun(runId).catch(() => {});
  const usage = await client.runUsage(runId).catch(() => null);
  if (usage) {
    entry.calls = usage.totals.calls;
    entry.tokens = (usage.totals.inputTokens ?? 0) + (usage.totals.outputTokens ?? 0);
  }
  if (db) {
    // Capture late receipts after cancellation. A timeout still has no grade.
    try {
      recordWebEvidence(db, runId, entry);
    } catch {
      // Preserve the original reason and withhold the score if evidence is missing.
      entry.status = "environment";
    }
  }
}
