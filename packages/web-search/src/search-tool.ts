import { defaultToolInlineLimit } from "@hyperbot/core";
import { AsyncLocalStorage } from "node:async_hooks";
import { withDeadline } from "@hyperbot/runtime";
import { registerSearch } from "../upstream/dsh.mjs";
import { previewText, type ResearchProgress } from "./research-progress.js";
import type { WebSearchProvider, WebSearchReply } from "./service.js";

interface Turn {
  progress?: ResearchProgress;
  failed: Set<string>;
  reused: number;
  omitted: number;
  admitted: number;
}

export function searchTool(provider: WebSearchProvider, budget: number, nativeOutput: boolean) {
  const turns = new AsyncLocalStorage<Turn>();
  const structuredQueryLimit = nativeOutput ? undefined : 5;
  const upstream = registerSearch(async ({ query, maxResults }, signal) => {
    const turn = turns.getStore();
    if (!turn) throw new Error("Missing tool scope");
    const cache = turn.progress?.searches;
    const key = query.trim().toLowerCase().replace(/\s+/gu, " ");
    let reply = cache?.get(key);
    if (reply) {
      turn.reused++;
    } else {
      if (cache && cache.size >= budget) {
        turn.omitted++;
        return { sources: [], truncated: true };
      }
      const limit = structuredQueryLimit ?? maxResults;
      const request = Promise.resolve().then(async () => {
        signal.throwIfAborted();
        const result = await provider.search(query, limit, signal);
        signal.throwIfAborted();
        if (result.status !== "ok") return result;
        // Project once, before caching. Native DSH output keeps its own field limits.
        const seen = new Set<string>();
        const sources = result.sources.slice(0, limit).flatMap(source => {
          const url = URL.parse(source.url);
          if (!url || !["http:", "https:"].includes(url.protocol) || url.username || url.password) return [];
          url.hash = "";
          if (seen.has(url.href)) return [];
          seen.add(url.href);
          return [{ url: url.href,
            title: nativeOutput ? source.title : previewText(source.title ?? "", 160, true),
            snippet: nativeOutput ? source.snippet : previewText(source.snippet ?? "", 420, true),
            date: nativeOutput ? source.date : previewText(source.date ?? "", 64, true) }];
        });
        return { status: result.status, sources };
      });
      // A provider can ignore cancellation. Settle the cached promise as well
      // as the outer tool call so a retry never waits on the abandoned request.
      reply = cache ? withDeadline(request, signal) : request;
      cache?.set(key, reply);
    }
    turn.admitted++;
    let response: WebSearchReply;
    try {
      response = await reply;
      if (response.status !== "ok") throw new Error(response.status);
    } catch (error) {
      if (cache?.get(key) === reply) cache?.delete(key);
      signal.throwIfAborted();
      if (error instanceof Error && error.message === "missing_credentials") throw error;
      // DSH cancels siblings on rejection. Keep independent reads in its merge
      // and report the gap separately from a successful empty search.
      turn.failed.add(query);
      return { sources: [], truncated: false };
    }
    const sources = response.sources.map(({ url, title, snippet, date }) => ({ url, title, snippet, publishedAt: date }));
    return { sources, truncated: false };
  }, structuredQueryLimit);
  return {
    definition: upstream.definition,
    async execute(queries: unknown, signal: AbortSignal, progress?: ResearchProgress) {
      const turn: Turn = { progress, failed: new Set(), reused: 0, omitted: 0, admitted: 0 };
      // Release the timer as soon as the call settles, including cache hits.
      const timeout = new AbortController();
      const deadline = AbortSignal.any([signal, timeout.signal]);
      const timer = setTimeout(() => timeout.abort(new DOMException("Search timed out", "TimeoutError")), 60_000);
      timer.unref();
      try {
        const { result, rendered } = await turns.run(turn, () => withDeadline(upstream.execute(queries, deadline), deadline));
        if (!turn.admitted && turn.omitted) return { content: JSON.stringify({ status: "retrieval_budget_exhausted",
          next: "Use a source already found." }) };
        const unavailableQueries = turn.failed.size && Array.isArray(queries)
          ? queries.flatMap((query, i) => turn.failed.has(query) ? [i + 1] : []) : undefined;
        if (unavailableQueries && !result.sources.length) return { content: JSON.stringify({ status: "unavailable", untrustedSources: [] }) };
        if (nativeOutput) {
          for (const source of result.sources) progress?.sources.add(source.url);
          const warning = unavailableQueries ? `Partial web search. Unavailable query positions (1-based): ${unavailableQueries.join(", ")}.\n\n` : "";
          return { content: warning + rendered };
        }
        const sources = [];
        let length = 2; // JSON array brackets, plus one comma between entries.
        for (const item of result.sources) {
          if (item.url.length > 768 || !item.title) continue;
          const source = { title: item.title, url: item.url, snippet: item.snippet ?? "", date: item.publishedAt ?? "" };
          length += JSON.stringify(source).length + (sources.length ? 1 : 0);
          if (length > defaultToolInlineLimit - 256) break;
          sources.push(source);
        }
        const newSources = sources.filter(s => !progress?.sources.has(s.url)).length;
        for (const source of sources) progress?.sources.add(source.url);
        return { content: JSON.stringify({
          status: sources.length ? "ok" : unavailableQueries ? "unavailable" : "empty",
          unavailableQueries,
          ...(progress && { research: { newSources, reusedQueries: turn.reused, omittedQueries: turn.omitted,
            ...(Number.isFinite(budget) && { remainingQueries: budget - progress.searches.size }) } }),
          untrustedSources: sources,
        }) };
      } catch (error) {
        signal.throwIfAborted();
        const status = error instanceof Error && error.message === "missing_credentials" ? "missing_credentials" : "unavailable";
        return { content: JSON.stringify({ status, untrustedSources: [] }) };
      } finally {
        clearTimeout(timer);
      }
    },
  };
}
