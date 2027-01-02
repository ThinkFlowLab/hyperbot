import { defaultToolInlineLimit } from "@hyperbot/core";
import { setTimeout as sleep } from "node:timers/promises";
import { AsyncLocalStorage } from "node:async_hooks";
import { withDeadline } from "@hyperbot/runtime";
import { registerSearch } from "../upstream/dsh.mjs";
import { previewText, type ResearchProgress, type SearchHealth } from "./research-progress.js";
import type { WebSearchProvider, WebSearchReply } from "./service.js";

interface Turn {
  progress?: ResearchProgress;
  health: SearchHealth;
  httpStatus?: number;
  failed: Set<string>;
  reused: number;
  omitted: number;
  admitted: number;
}

function transient(code: number) {
  return code === 429 || code >= 500;
}

function guidance(code: number) {
  if (code === 422) return "Check the query format. Avoid repeating rejected requests.";
  if (transient(code)) return "Search temporarily unavailable. Use existing evidence or another source.";
  if ([401, 402, 403].includes(code)) return "Search access unavailable for this run. Use existing evidence or report the blocker.";
  return "The search request was rejected. Check the request or use another source.";
}

// Charge retries to the originating request so concurrent cache hits share
// both the backoff and result. Cached successes remain readable during outages.
async function retrieve(provider: WebSearchProvider, query: string, limit: number, signal: AbortSignal,
                        health: SearchHealth): Promise<WebSearchReply> {
  for (let attempt = 0; ; attempt++) {
    signal.throwIfAborted();
    if (health.blocked && (!health.retryAfter || Date.now() < health.retryAfter)) {
      return { status: "unavailable", httpStatus: health.blocked, sources: [] };
    }
    const result = await provider.search(query, limit, signal);
    signal.throwIfAborted();
    const code = result.httpStatus;
    if (result.status === "ok") health.rejected = 0;
    if (result.status !== "unavailable" || !code || !Number.isInteger(code) || code < 400 || code > 599) return result;
    if (transient(code)) {
      if (!attempt) {
        await sleep(code === 429 ? 1000 : 300, undefined, { signal });
        continue;
      }
      if (!health.blocked || health.retryAfter) {
        health.blocked = code;
        health.retryAfter = Date.now() + 15_000;
      }
    } else if ([401, 402, 403].includes(code) || (code === 422 && (health.rejected = (health.rejected ?? 0) + 1) >= 3)) {
      health.blocked = code;
      delete health.retryAfter;
    }
    return result;
  }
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
        return { sources: [], truncated: false };
      }
      const limit = structuredQueryLimit ?? maxResults;
      const request = Promise.resolve().then(async () => {
        signal.throwIfAborted();
        const result = await retrieve(provider, query, limit, signal, turn.health);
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
      if (response.status !== "ok") {
        const code = response.httpStatus;
        if (code && Number.isInteger(code) && code >= 400 && code <= 599) turn.httpStatus = code;
        throw new Error(response.status);
      }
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
    async execute(queries: unknown, signal: AbortSignal, progress?: ResearchProgress, health = progress ? progress.health ??= {} : {}) {
      const turn: Turn = { progress, health, failed: new Set(), reused: 0, omitted: 0, admitted: 0 };
      // Release the timer as soon as the call settles, including cache hits.
      const timeout = new AbortController();
      const deadline = AbortSignal.any([signal, timeout.signal]);
      const timer = setTimeout(() => timeout.abort(new DOMException("Search timed out", "TimeoutError")), 60_000);
      timer.unref();
      try {
        const { result, rendered } = await turns.run(turn, () => withDeadline(upstream.execute(queries, deadline), deadline));
        const quota = turn.omitted ? {
          research: { admittedQueries: turn.admitted, reusedQueries: turn.reused, omittedQueries: turn.omitted, remainingQueries: 0 },
          next: "Query budget exhausted. Omitted queries were not searched. Use existing sources.",
        } : undefined;
        if (!turn.admitted && quota) return { content: JSON.stringify({ status: "retrieval_budget_exhausted", ...quota }) };
        const unavailableQueries = turn.failed.size && Array.isArray(queries)
          ? queries.flatMap((query, i) => turn.failed.has(query) ? [i + 1] : []) : undefined;
        const code = turn.httpStatus;
        const failure = code ? { httpStatus: code, next: guidance(code) } : {};
        if (unavailableQueries && !result.sources.length) return { content: JSON.stringify({
          status: "unavailable", ...failure, ...quota, untrustedSources: [],
        }) };
        if (nativeOutput) {
          for (const source of result.sources) progress?.sources.add(source.url);
          const warning = unavailableQueries ? `Partial web search. Unavailable query positions (1-based): ${unavailableQueries.join(", ")}.\n\n` : "";
          const nativeResults = warning + (code ? `HTTP ${code}. ${guidance(code)}\n\n` : "") + rendered;
          return { content: quota ? JSON.stringify({
            status: result.sources.length ? "ok" : "empty", ...quota, nativeResults,
          }) : nativeResults };
        }
        const sources = [];
        let length = 2; // JSON array brackets, plus one comma between entries.
        for (const item of result.sources) {
          if (item.url.length > 768 || !item.title) continue;
          const source = { title: item.title, url: item.url, snippet: item.snippet ?? "", date: item.publishedAt ?? "" };
          length += JSON.stringify(source).length + (sources.length ? 1 : 0);
          if (length > defaultToolInlineLimit - (code ? 512 : 256)) break;
          sources.push(source);
        }
        const newSources = sources.filter(s => !progress?.sources.has(s.url)).length;
        for (const source of sources) progress?.sources.add(source.url);
        return { content: JSON.stringify({
          status: sources.length ? "ok" : unavailableQueries ? "unavailable" : "empty",
          unavailableQueries, ...failure, ...quota,
          ...(progress && { research: { newSources, ...(quota?.research ?? {
            reusedQueries: turn.reused, omittedQueries: 0,
            ...(Number.isFinite(budget) && { remainingQueries: budget - progress.searches.size }),
          }) } }),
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
