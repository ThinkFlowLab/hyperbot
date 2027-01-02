import { historyCandidateLimit, historyPage, parseAsOf } from "./history-page.js";
import { memoryIndexTerms, type AgentCoreRuntime } from "@hyperbot/core";
import type { RuntimeStore } from "@hyperbot/persistence/ports";

/** Return positions in the authorized previews. The host resolves all content again after ranking. */
export type SessionRanker = (query: string, documents: readonly string[], signal: AbortSignal, runId: string) =>
  Promise<readonly number[]>;

type Search = RuntimeStore["previousTurns"];
type GroupSearch = RuntimeStore["previousGroupMessages"];
type Filter = Extract<Parameters<Search>[1], { query?: string }> & { alternates?: readonly string[]; asOf?: string; around?: string };
type GroupFilter = { query?: string; alternates?: readonly string[]; asOf?: string; since?: string; until?: string };
const common = /^(the|and|with|what|how|for|from|did|was|were|that|this|are|you|have|when|about|which|your|our|any|can|where)$/i;

export function parseAlternates(raw: unknown): string[] | undefined {
  if (raw === undefined) return [];
  if (!Array.isArray(raw) || raw.length > 6) return undefined;
  const result: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string") return undefined;
    const trimmed = item.trim();
    if (!trimmed || trimmed.length > 128) return undefined;
    result.push(trimmed);
  }
  return result;
}

// Only pass scoped excerpts to the ranker. Never expand a timeline or a detail request.
export async function search(searchTurns: Search, runtime: AgentCoreRuntime | undefined,
  run: string, filter: Filter, signal: AbortSignal, offset = 0, limit = 12, ranker?: SessionRanker) {
  const { alternates = [], asOf, around, ...baseFilter } = filter;
  if (around !== undefined) {
    // Reuse the authorized session timeline on every page. An ID alone grants no access.
    if (!baseFilter.session || baseFilter.current || baseFilter.query || baseFilter.tool ||
        baseFilter.since || baseFilter.until || asOf || alternates.length) return { turns: [] };
    const turns = searchTurns(run, { session: baseFilter.session, candidates: true });
    const center = turns.findIndex(turn => turn.id === around);
    if (center < 0) return { turns: [] };
    const nearby = [turns[center]];
    for (let d = 1; center + d < turns.length || center >= d; d++) {
      if (center + d < turns.length) nearby.push(turns[center + d]);
      if (center >= d) nearby.push(turns[center - d]);
    }
    return historyPage(nearby, undefined, offset, true, limit);
  }
  const asOfMs = parseAsOf(asOf);
  if (asOfMs !== null && Number.isNaN(asOfMs)) return { turns: [] };
  const phrase = baseFilter.query?.trim();
  const hasAlternates = alternates.length > 0;
  const expanded = !baseFilter.current && !baseFilter.tool && !!(phrase || hasAlternates || baseFilter.session);
  // Share the cap across terms. One frequent term must not crowd out a
  // later, more selective lookup. Keep each term's native order.
  const collect = (queries: readonly string[], cap: number) => {
    const lists = [...new Set(queries)].map(query =>
      searchTurns(run, { ...baseFilter, query, candidates: expanded || undefined }));
    const pool = new Map<string, ReturnType<Search>[number]>();
    for (let i = 0; lists.some(list => i < list.length); i++) {
      for (const list of lists) {
        const turn = list[i];
        if (turn && !pool.has(turn.id)) pool.set(turn.id, turn);
        if (pool.size === cap) return [...pool.values()];
      }
    }
    return [...pool.values()];
  };
  const turns = hasAlternates
    ? collect(phrase ? [phrase, ...alternates] : alternates, historyCandidateLimit + 1)
    : searchTurns(run, expanded ? { ...baseFilter, candidates: true } : baseFilter);
  if (ranker && expanded && phrase && !hasAlternates && turns.length > 1) {
    const previews = turns.slice(0, 100);
    let order: readonly number[] = [];
    try {
      order = await ranker(phrase, previews.map(t => [t.input, t.output].join("\n").toWellFormed()), signal, run);
    } catch { signal.throwIfAborted(); }
    signal.throwIfAborted();
    const current = searchTurns(run, { ...baseFilter, candidates: true });
    const byId = new Map(current.slice(0, 100).map(t => [t.id, t]));
    const hits = Array.isArray(order) ? order.slice(0, previews.length).flatMap(i =>
      Number.isInteger(i) && previews[i] && byId.has(previews[i].id) ? [byId.get(previews[i].id)!] : []) : [];
    if (!hits.length) return historyPage(current, phrase, offset, !!baseFilter.session, limit, { alternates, asOf });
    const sorted = [...new Set([...hits, ...current])];
    return historyPage(sorted, undefined, offset, !!baseFilter.session, limit, { asOf });
  }
  if ((expanded || hasAlternates || asOf !== undefined) && turns.length) {
    return historyPage(turns, phrase, offset, !!baseFilter.session || !!baseFilter.current, limit, { alternates, asOf });
  }
  if (!expanded && offset) return { turns: [] };
  if (turns.length || !runtime?.rankMemory || baseFilter.tool || (!phrase && !hasAlternates) || (phrase?.length ?? 0) > 256) {
    return { turns: turns.slice(0, limit) };
  }
  // Share the same six lookups across all missed phrases. A long first
  // phrase must not crowd out a second entity or a translated anchor.
  const variants = phrase ? [phrase, ...alternates] : alternates;
  const lists = variants.map(memoryIndexTerms).filter(terms => terms.length > 1)
    .map(terms => terms.filter(word => word.length >= 2 && !common.test(word)));
  const anchors = new Set<string>();
  for (let i = 0; anchors.size < 6 && lists.some(list => i < list.length); i++) {
    for (const list of lists) {
      if (list[i]) anchors.add(list[i]);
      if (anchors.size === 6) break;
    }
  }
  const words = [...anchors];
  if (!words.length) return { turns };
  const candidates = collect(words, 100);
  if (!candidates.length) return { turns };
  const docs = candidates.map(t => [t.input, t.output].join("\n").toWellFormed());
  try {
    const order = ranker && expanded ? await ranker(words.join(" "), docs, signal, run)
      : await runtime.rankMemory(words.join(" "), docs, signal);
    signal.throwIfAborted();
    // Reapply all scope and date constraints after the asynchronous call.
    // Only fresh excerpts may leave the host, even when IDs are unchanged.
    const current = new Map(collect(words, 100).map(t => [t.id, t]));
    for (const i of new Set(order)) {
      if (!Number.isInteger(i) || !candidates[i]) continue;
      const turn = current.get(candidates[i].id);
      if (turn) turns.push(turn);
    }
  } catch {
    signal.throwIfAborted();
    return { turns: [] };
  }
  const page = expanded ? historyPage(turns, undefined, offset, !!baseFilter.session, limit, { asOf })
    : { turns: turns.slice(0, Math.min(limit, 5)) };
  return { ...page, match: "related", guidance: "Partial matches only. Verify the subject, date and requested fact in the original turn. Do not infer missing details." };
}

export function searchGroupMessages(searchMessages: GroupSearch, run: string, filter: GroupFilter, offset = 0, limit = 12) {
  const { alternates = [], asOf, since, until } = filter;
  const asOfMs = parseAsOf(asOf);
  if (asOfMs !== null && Number.isNaN(asOfMs)) return { turns: [] };
  const phrase = filter.query?.trim() || undefined;
  const queries = [phrase, ...alternates].filter((s): s is string => !!s);
  const matches = searchMessages(run, { queries, candidates: true, since, until });
  return historyPage(matches, phrase, offset, true, limit, { alternates, asOf });
}
