import { defaultToolInlineLimit } from "@hyperbot/core";
import { DatabaseSync } from "node:sqlite";
import type { RuntimeStore } from "@hyperbot/persistence/ports";

type Turn = ReturnType<RuntimeStore["previousTurns"]>[number];

// Only index previews already authorized by the store. A request-local index
// cannot outlive revocation or let another Bot influence the ordering.
function rank(turns: Turn[], query: string) {
  if (turns.length < 2 || !/[\p{L}\p{N}]/u.test(query) || query.includes("\0")) return turns;
  const db = new DatabaseSync(":memory:");
  try {
    db.exec("CREATE VIRTUAL TABLE hits USING fts5(body, tokenize='unicode61')");
    const add = db.prepare("INSERT INTO hits(rowid,body) VALUES (?,?)");
    turns.forEach((t, i) => add.run(i, t.input + "\n" + t.output));
    // Match literal phrases, then prefer more highlighted spans, shorter
    // documents and finally the original recency order.
    const rows = db.prepare(`SELECT rowid, length(highlight(hits,0,'[',']'))-length(body) AS spans
      FROM hits WHERE hits MATCH ? ORDER BY spans DESC, length(body), rowid`).all('"' + query.replaceAll('"', '""') + '"');
    // Keep literal substrings, including Chinese phrases inside a longer token.
    return [...new Set([...rows.map(r => turns[Number(r.rowid)]), ...turns])];
  } catch (error) {
    if (error instanceof Error && error.message.includes("no such module: fts5")) return turns;
    throw error;
  } finally { db.close(); }
}

export function historyPage(matches: Turn[], query: string | undefined, offset: number, scoped: boolean, limit: number) {
  const hits = matches.slice(0, 100);
  const ordered = query ? rank(hits, query) : hits;
  const seen = new Set<string>();
  const first: Turn[] = [], rest: Turn[] = [];
  for (const turn of ordered) {
    const id = ("session" in turn && turn.session) || turn.id;
    (scoped || !seen.has(id) ? first : rest).push(turn);
    seen.add(id);
  }
  // Leave room for the envelope under the default inline tool budget.
  // Never page the JSON object itself when the caller can page by turn.
  const turns: Turn[] = [];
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
