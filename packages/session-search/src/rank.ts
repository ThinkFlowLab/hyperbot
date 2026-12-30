import { historyCandidateLimit, historyPage, parseAsOf } from "./history-page.js";
import type { AgentCoreRuntime } from "@hyperbot/core";
import type { RuntimeStore } from "@hyperbot/persistence/ports";

/** Return positions in the authorized previews. The host resolves all content again after ranking. */
export type SessionRanker = (query: string, documents: readonly string[], signal: AbortSignal, runId: string) =>
  Promise<readonly number[]>;

type Search = RuntimeStore["previousTurns"];
type GroupSearch = RuntimeStore["previousGroupMessages"];
type Filter = Extract<Parameters<Search>[1], { query?: string }> & { alternates?: readonly string[]; asOf?: string };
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
  const { alternates = [], asOf, ...baseFilter } = filter;
  const asOfMs = parseAsOf(asOf);
  if (asOfMs !== null && Number.isNaN(asOfMs)) return { turns: [] };
  const phrase = baseFilter.query?.trim();
  const hasAlternates = alternates.length > 0;
  const expanded = !baseFilter.current && !baseFilter.tool && !!(phrase || hasAlternates || baseFilter.session);
  const collect = () => {
    if (!hasAlternates) return searchTurns(run, expanded ? { ...baseFilter, candidates: true } : baseFilter);
    const pool = new Map<string, ReturnType<Search>[number]>();
    for (const q of [phrase, ...alternates].filter((s): s is string => !!s)) {
      for (const t of searchTurns(run, { ...baseFilter, query: q, candidates: expanded || undefined })) {
        if (!pool.has(t.id)) pool.set(t.id, t);
        // Keep one overflow item for pagination guidance. Later queries cannot
        // change the first candidates, but still participate in ranking below.
        if (pool.size > historyCandidateLimit) return [...pool.values()];
      }
    }
    return [...pool.values()];
  };
  const turns = collect();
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
  if ((expanded || hasAlternates || asOf !== undefined) && (turns.length || offset)) {
    return historyPage(turns, phrase, offset, !!baseFilter.session || !!baseFilter.current, limit, { alternates, asOf });
  }
  if (!expanded && offset) return { turns: [] };
  if (turns.length || !runtime?.rankMemory || !phrase || phrase.length > 256 || baseFilter.tool) return { turns: turns.slice(0, limit) };
  const words = [...new Set(phrase.toLowerCase().match(/[\p{L}\p{N}]+/gu))]
    .filter(w => !common.test(w) && (w.length >= 3 || /^\p{Script=Han}{2}$/u.test(w))).slice(0, 6);
  if (!words.length || !/\s/u.test(phrase)) return { turns };
  const pool = new Map<string, typeof turns[number]>();
  for (const query of words) {
    for (const t of searchTurns(run, { ...baseFilter, query })) if (!pool.has(t.id)) pool.set(t.id, t);
  }
  if (!pool.size) return { turns };
  const candidates = [...pool.values()];
  const docs = candidates.map(t => [t.input, t.output].join("\n").toWellFormed());
  try {
    const order = ranker && expanded ? await ranker(words.join(" "), docs, signal, run)
      : await runtime.rankMemory(words.join(" "), docs, signal);
    signal.throwIfAborted();
    const seen = new Set<string>();
    for (const i of new Set(order)) {
      if (!Number.isInteger(i) || i < 0 || i >= candidates.length || seen.has(docs[i])) continue;
      // The asynchronous provider may return after revocation or history removal.
      if (!searchTurns(run, { current: baseFilter.current, id: candidates[i].id }).length) continue;
      seen.add(docs[i]);
      turns.push(candidates[i]);
      if (turns.length === Math.min(limit, 5)) break;
    }
  } catch {
    signal.throwIfAborted();
    return { turns: [] };
  }
  return { turns, match: "related", guidance: "Partial matches only. Verify the subject, date and requested fact in the original turn. Do not infer missing details." };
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
