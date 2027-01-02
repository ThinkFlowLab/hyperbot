import { defaultToolInlineLimit, memoryIndexTerms } from "@hyperbot/core";
import type { RuntimeStore } from "@hyperbot/persistence/ports";

type PrivateTurn = ReturnType<RuntimeStore["previousTurns"]>[number];
type GroupMessageTurn = ReturnType<RuntimeStore["previousGroupMessages"]>[number];
export type HistoryTurn = PrivateTurn | GroupMessageTurn;
export const historyCandidateLimit = 1000;

export function parseAsOf(asOf?: string): number | null {
  if (asOf === undefined) return null;
  if (/^\d{4}-\d\d-\d\d$/.test(asOf)) return Date.parse(asOf + "T23:59:59.999Z");
  if (/^\d{4}-\d\d-\d\dT.*(?:Z|[+-]\d\d:\d\d)$/.test(asOf)) return Date.parse(asOf);
  return NaN;
}

function turnBody(turn: HistoryTurn): string {
  return "text" in turn ? turn.text : turn.input + "\n" + turn.output;
}

function turnAt(turn: HistoryTurn): string | undefined {
  return "at" in turn ? turn.at : undefined;
}

function recencyBonus(at: string | undefined, asOfMs: number | null): number {
  if (asOfMs === null || !at) return 0;
  const ms = Date.parse(at);
  if (!Number.isFinite(ms) || ms > asOfMs) return 0;
  const ageDays = Math.max(0, (asOfMs - ms) / 86_400_000);
  // Bounded soft tie-breaker on or before as_of; never hard-drops older turns.
  return 0.002 / (1 + ageDays / 30);
}

const hanRunsRe = /\p{Script=Han}+/gu;
const wordTokensRe = /[\p{L}\p{N}]+/gu;

function queryUnits(input: string): string[][] {
  const text = input.normalize("NFKC").toLowerCase();
  const units: string[][] = [];
  const seen = new Set<string>();
  const words = text.replace(hanRunsRe, " ").match(wordTokensRe) ?? [];
  for (const word of words) {
    if (seen.has(word)) continue;
    seen.add(word);
    units.push([word]);
  }
  const hanRuns = text.match(hanRunsRe) ?? [];
  for (const run of hanRuns) {
    if (seen.has(run)) continue;
    seen.add(run);
    const sub = memoryIndexTerms(run);
    if (sub.length) units.push(sub);
    else units.push([run]);
  }
  return units;
}

function rank<T extends HistoryTurn>(turns: T[], queries: readonly string[], asOfMs: number | null): T[] {
  if (!queries.length) {
    if (asOfMs === null) return turns;
    return turns.map((turn, index) => ({ turn, index, bonus: recencyBonus(turnAt(turn), asOfMs) }))
      .sort((a, b) => b.bonus - a.bonus || a.index - b.index).map(({ turn }) => turn);
  }
  const bodies = turns.map(t => turnBody(t).normalize("NFKC").toLowerCase());
  const rrf = new Map<number, number>();
  for (const q of queries) {
    const phrase = q.normalize("NFKC").toLowerCase();
    const terms = memoryIndexTerms(q);
    const units = queryUnits(q);
    const scored = bodies.map((body, index) => {
      const exact = body.includes(phrase) ? 1 : 0;
      // Index terms are nonempty. Count non-overlapping occurrences without
      // allocating a split array for every term in every candidate.
      let hits = 0;
      for (const term of terms) {
        for (let at = body.indexOf(term); at !== -1; at = body.indexOf(term, at + term.length)) hits++;
      }
      if (!exact && !hits) return null;
      const covered = units.filter(u => u.some(sub => body.includes(sub))).length;
      const bucket = units.length ? Math.floor((covered / units.length) * 4) : 0;
      return { index, exact, bucket, hits, len: body.length };
    }).filter((x): x is NonNullable<typeof x> => x !== null)
      .sort((a, b) => b.exact - a.exact || b.bucket - a.bucket || b.hits - a.hits || a.len - b.len || a.index - b.index);
    scored.forEach((item, rankIndex) => rrf.set(item.index, (rrf.get(item.index) ?? 0) + 1 / (60 + rankIndex)));
  }
  return turns.map((turn, index) => ({
    turn, index, matched: rrf.has(index) ? 1 : 0,
    score: (rrf.get(index) ?? 0) + recencyBonus(turnAt(turn), asOfMs),
  })).sort((a, b) => b.matched - a.matched || b.score - a.score || a.index - b.index).map(({ turn }) => turn);
}

export function historyPage<T extends HistoryTurn>(matches: T[], query: string | undefined, offset: number, scoped: boolean, limit: number,
  options?: { alternates?: readonly string[]; asOf?: string }) {
  const asOfMs = parseAsOf(options?.asOf);
  if (asOfMs !== null && Number.isNaN(asOfMs)) return { turns: [] as T[] };
  const queries: string[] = [];
  const seenQ = new Set<string>();
  for (const raw of [query, ...(options?.alternates ?? [])]) {
    const trimmed = raw?.trim();
    if (!trimmed) continue;
    const key = trimmed.normalize("NFKC").toLowerCase();
    if (seenQ.has(key)) continue;
    seenQ.add(key);
    queries.push(trimmed);
  }
  const hits = matches.slice(0, historyCandidateLimit);
  const ordered = queries.length || asOfMs !== null ? rank(hits, queries, asOfMs) : hits;
  // Interleave the best hit per session with the relevance order. A long
  // tail of weak matches in other chats must not bury a second strong hit.
  // Merge before slicing so switching page sizes cannot skip evidence.
  const sessions = new Set<string>();
  const diverse = scoped ? ordered : ordered.filter(turn => {
    const id = ("session" in turn && turn.session) || turn.id;
    if (sessions.has(id)) return false;
    sessions.add(id);
    return true;
  });
  const merged = new Set<T>();
  for (const [i, turn] of ordered.entries()) {
    if (i < diverse.length) merged.add(diverse[i]);
    merged.add(turn);
  }
  // Leave room for the envelope under the default inline tool budget.
  // Never page the JSON object itself when the caller can page by turn.
  const turns: T[] = [];
  let budget = defaultToolInlineLimit - 300;
  for (const turn of [...merged].slice(offset, offset + limit)) {
    budget -= JSON.stringify(turn).length + 1;
    if (budget < 0 && turns.length) break;
    turns.push(turn);
  }
  const end = offset + turns.length;
  return { turns,
    ...(end < hits.length && { next_offset: end }),
    ...(matches.length > hits.length && { guidance: "More matches exist. Narrow the date range or search term." }) };
}
