import { historyPage } from "./history-page.js";
import type { AgentCoreRuntime } from "@hyperbot/core";
import type { RuntimeStore } from "@hyperbot/persistence/ports";

type Search = RuntimeStore["previousTurns"];
type Filter = Extract<Parameters<Search>[1], { query?: string }>;
const common = /^(the|and|with|what|how|for|from|did|was|were|that|this|are|you|have|when|about|which|your|our|any|can|where)$/i;

// Only pass scoped excerpts to the ranker. Never expand a timeline or a detail request.
export async function search(searchTurns: Search, runtime: AgentCoreRuntime | undefined,
  run: string, filter: Filter, signal: AbortSignal, offset = 0, limit = 12) {
  const expanded = !filter.current && !filter.tool && !!(filter.query?.trim() || filter.session);
  const turns = searchTurns(run, expanded ? { ...filter, candidates: true } : filter);
  const phrase = filter.query?.trim();
  if (expanded && (turns.length || offset)) return historyPage(turns, phrase, offset, !!filter.session, limit);
  if (!expanded && offset) return { turns: [] };
  if (turns.length || !runtime?.rankMemory || !phrase || phrase.length > 256 || filter.tool) return { turns: turns.slice(0, limit) };
  const words = [...new Set(phrase.toLowerCase().match(/[\p{L}\p{N}]+/gu))]
    .filter(w => !common.test(w) && (w.length >= 3 || /^\p{Script=Han}{2}$/u.test(w))).slice(0, 6);
  if (!words.length || !/\s/u.test(phrase)) return { turns };
  const pool = new Map<string, typeof turns[number]>();
  for (const query of words) {
    for (const t of searchTurns(run, { ...filter, query })) if (!pool.has(t.id)) pool.set(t.id, t);
  }
  if (!pool.size) return { turns };
  const candidates = [...pool.values()];
  const docs = candidates.map(t => [t.input, t.output].join("\n").toWellFormed());
  try {
    const order = await runtime.rankMemory(words.join(" "), docs, signal);
    signal.throwIfAborted();
    const seen = new Set<string>();
    for (const i of new Set(order)) {
      if (!Number.isInteger(i) || i < 0 || i >= candidates.length || seen.has(docs[i])) continue;
      // The asynchronous provider may return after revocation or history removal.
      if (!searchTurns(run, { current: filter.current, id: candidates[i].id }).length) continue;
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
