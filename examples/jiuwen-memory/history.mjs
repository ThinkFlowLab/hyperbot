import { writeFileSync } from "node:fs";
import { sessionRanker } from "../../packages/session-search/dist/index.js";
import { withDeadline } from "../../packages/runtime/dist/index.js";
import { openIndex } from "./plugin.mjs";

// Only one history process owns the serialized request stream. On cancellation,
// discard that snapshot so the next request can start with an empty index.
export async function historyLookup(host, observe, entry) {
  let active, disposed = false;
  function start() {
    if (disposed) throw new Error("History ranker disposed");
    if (active) return active.ready;
    const generation = {};
    active = generation;
    const invalidate = () => { if (active === generation) active = undefined; };
    generation.ready = openIndex({ onDispose(fn) { generation.close = fn; } }, entry, false, observe, invalidate)
      .catch(async error => {
        invalidate();
        await generation.close?.();
        throw error;
      });
    return generation.ready;
  }
  host.onDispose(async () => {
    disposed = true;
    await active?.close();
  });
  await start();
  return async (payload, signal) => {
    signal.throwIfAborted();
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(20_000)]);
    const search = await withDeadline(start(), deadline);
    return withDeadline(search(payload, deadline), deadline);
  };
}

// A separate profile isolates historical turn ranking from automatic note capture.
export default {
  apiVersion: 1, id: "jiuwen-history", version: "1",
  plugins: [{
    id: "jiuwen-history-rank", version: "1", provides: [sessionRanker],
    async activate(host) {
      const report = process.env.JIUWEN_HISTORY_COUNTS;
      const runs = new Set();
      const totals = { calls: 0, nonempty: 0, errors: 0, candidates: 0, runs: 0 };
      const search = await historyLookup(host, ({ encoded, sdkQueryVectors }) => {
        if (encoded) {
          totals.encodedTexts = encoded;
          totals.sdkQueryVectors = (totals.sdkQueryVectors ?? 0) + sdkQueryVectors;
        }
      });
      host.provide(sessionRanker, async (query, texts, signal, runId) => {
        if (report) {
          totals.calls++;
          totals.candidates += texts.length;
          runs.add(runId);
          totals.runs = runs.size;
        }
        try {
          const hits = await search({ query, texts, scope: runId }, signal);
          if (hits.length) totals.nonempty++;
          return hits;
        } catch (error) {
          totals.errors++;
          throw error;
        } finally {
          if (report) writeFileSync(report, JSON.stringify(totals));
        }
      });
    },
  }],
};
