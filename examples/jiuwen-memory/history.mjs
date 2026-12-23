import { writeFileSync } from "node:fs";
import { sessionRanker } from "../../packages/session-search/dist/index.js";
import { openIndex } from "./plugin.mjs";

// A separate profile isolates historical turn ranking from automatic note capture.
export default {
  apiVersion: 1, id: "jiuwen-history", version: "1",
  plugins: [{
    id: "jiuwen-history-rank", version: "1", provides: [sessionRanker],
    async activate(host) {
      const report = process.env.JIUWEN_HISTORY_COUNTS;
      const runs = new Set();
      const totals = { calls: 0, nonempty: 0, errors: 0, candidates: 0, runs: 0 };
      const search = await openIndex(host, undefined, false, ({ encoded, sdkQueryVectors }) => {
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
