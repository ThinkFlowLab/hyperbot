import { DatabaseSync } from "node:sqlite";
import { defaultToolInlineLimit, memoryIndexTerms } from "@hyperbot/core";
import type { RuntimeStore } from "@hyperbot/persistence/ports";

type PrivateTurn = ReturnType<RuntimeStore["previousTurns"]>[number];
type GroupMessageTurn = ReturnType<RuntimeStore["previousGroupMessages"]>[number];
export type HistoryTurn = PrivateTurn | GroupMessageTurn;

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

function rankFallback<T extends HistoryTurn>(turns: T[], queries: readonly string[], asOfMs: number | null): T[] {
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
      const hits = terms.filter(t => body.includes(t)).length;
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

type RankDb = {
  db: DatabaseSync;
  add: ReturnType<DatabaseSync["prepare"]>;
  clear: ReturnType<DatabaseSync["prepare"]>;
  phraseStmt: ReturnType<DatabaseSync["prepare"]>;
  tokenStmt: ReturnType<DatabaseSync["prepare"]>;
};

let sharedRankDb: RankDb | undefined;
let sharedRankDbInUse = false;

function openRankDb(): RankDb {
  const db = new DatabaseSync(":memory:");
  try {
    db.exec("CREATE VIRTUAL TABLE hits USING fts5(body, terms, tokenize='unicode61')");
    const add = db.prepare("INSERT INTO hits(rowid,body,terms) VALUES (?,?,?)");
    const clear = db.prepare("DELETE FROM hits");
    const phraseStmt = db.prepare(`SELECT rowid, length(highlight(hits,0,'[',']'))-length(body) AS spans
      FROM hits WHERE hits MATCH ? ORDER BY spans DESC, length(body), rowid`);
    const tokenStmt = db.prepare(`SELECT rowid, bm25(hits) AS rank
      FROM hits WHERE hits MATCH ? ORDER BY rank, length(body), rowid`);
    return { db, add, clear, phraseStmt, tokenStmt };
  } catch (error) {
    db.close();
    throw error;
  }
}

function rank<T extends HistoryTurn>(turns: T[], queries: readonly string[], asOfMs: number | null): T[] {
  if (!queries.length) {
    if (asOfMs === null) return turns;
    return turns.map((turn, index) => ({ turn, index, bonus: recencyBonus(turnAt(turn), asOfMs) }))
      .sort((a, b) => b.bonus - a.bonus || a.index - b.index).map(({ turn }) => turn);
  }
  const useShared = !sharedRankDbInUse;
  let handle: RankDb | undefined;
  let failed = false;
  try {
    if (useShared) {
      sharedRankDbInUse = true;
      handle = sharedRankDb ??= openRankDb();
    } else {
      handle = openRankDb();
    }
    const { db, add, phraseStmt, tokenStmt } = handle;
    const bodies = turns.map(t => turnBody(t));
    const termSets: Set<string>[] = new Array(bodies.length);
    // Batch all FTS5 inserts in one transaction to avoid per-row segment flushes.
    db.exec("BEGIN");
    try {
      for (let i = 0; i < bodies.length; i++) {
        const terms = memoryIndexTerms(bodies[i]!);
        termSets[i] = new Set(terms);
        add.run(i, bodies[i]!, terms.join(" "));
      }
      db.exec("COMMIT");
    } catch (error) {
      try { db.exec("ROLLBACK"); } catch { /* ignore */ }
      throw error;
    }
    const rrf = new Map<number, number>();
    for (const q of queries) {
      const literalRows = phraseStmt.all('body:"' + q.replaceAll('"', '""') + '"') as { rowid: number }[];
      const qTerms = memoryIndexTerms(q).slice(0, 32);
      const tokenRows = qTerms.length
        ? tokenStmt.all("terms:(" + qTerms.map(t => '"' + t.replaceAll('"', '""') + '"').join(" OR ") + ")") as { rowid: number; rank: number }[]
        : [];
      const units = queryUnits(q);
      const literalSet = new Set(literalRows.map(r => Number(r.rowid)));
      const scoredTokens = tokenRows.map((row, pos) => {
        const id = Number(row.rowid);
        const set = termSets[id];
        const covered = units.filter(u => u.some(sub => set.has(sub))).length;
        const bucket = units.length ? Math.floor((covered / units.length) * 4) : 0;
        return { id, bucket, pos };
      }).filter(item => !literalSet.has(item.id))
        .sort((a, b) => b.bucket - a.bucket || a.pos - b.pos);
      const ordered = [...literalRows.map(r => Number(r.rowid)), ...scoredTokens.map(item => item.id)];
      ordered.forEach((rowid, idx) => rrf.set(rowid, (rrf.get(rowid) ?? 0) + 1 / (60 + idx)));
    }
    // Keep literal substrings, including Chinese phrases inside a longer token.
    return turns.map((turn, index) => ({
      turn, index, matched: rrf.has(index) ? 1 : 0,
      score: (rrf.get(index) ?? 0) + recencyBonus(turnAt(turn), asOfMs),
    })).sort((a, b) => b.matched - a.matched || b.score - a.score || a.index - b.index).map(({ turn }) => turn);
  } catch (error) {
    failed = true;
    if (error instanceof Error && error.message.includes("no such module: fts5")) return rankFallback(turns, queries, asOfMs);
    throw error;
  } finally {
    if (useShared) {
      if (handle) {
        if (failed) {
          sharedRankDb = undefined;
          try { handle.db.close(); } catch { /* ignore */ }
        } else {
          try { handle.clear.run(); }
          catch {
            sharedRankDb = undefined;
            try { handle.db.close(); } catch { /* ignore */ }
          }
        }
      }
      sharedRankDbInUse = false;
    } else if (handle) {
      handle.db.close();
    }
  }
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
  const hits = matches.slice(0, 100);
  const ordered = queries.length || asOfMs !== null ? rank(hits, queries, asOfMs) : hits;
  const seen = new Set<string>();
  const first: T[] = [], rest: T[] = [];
  for (const turn of ordered) {
    const id = ("session" in turn && turn.session) || turn.id;
    (scoped || !seen.has(id) ? first : rest).push(turn);
    seen.add(id);
  }
  // Leave room for the envelope under the default inline tool budget.
  // Never page the JSON object itself when the caller can page by turn.
  const turns: T[] = [];
  let budget = defaultToolInlineLimit - 300;
  for (const turn of [...first, ...rest].slice(offset, offset + limit)) {
    budget -= JSON.stringify(turn).length + 1;
    if (budget < 0 && turns.length) break;
    turns.push(turn);
  }
  const end = offset + turns.length;
  return { turns,
    ...(end < hits.length && { next_offset: end }),
    ...(matches.length > hits.length && { guidance: "More matches exist. Narrow the date range or search term." }) };
}
