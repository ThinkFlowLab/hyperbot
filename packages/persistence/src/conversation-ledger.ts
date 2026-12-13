import type { Sqlite } from "./database.js";

type Entry = { origin: string; kind: string; key: string; text: string; closedBy?: string; reason?: string };

// Human messages are the append-only source. Replaying a key closes its previous
// value, even when the replacement has since been resolved.
export function ledger(sources: Iterable<{ origin: string; text: string }>) {
  const entries: Entry[] = [];
  const active = new Map<string, Entry>();
  for (const { origin, text } of sources) {
    const match = /^\/(constraint|correction|question|resolve) ([a-z][a-z0-9_-]{0,31}): ([^\r\n]+)$/u.exec(text);
    if (!match || !match[3].trim()) continue;
    const [, kind, key, value] = match;
    const previous = active.get(key);
    if (previous) {
      previous.closedBy = origin;
      previous.reason = kind === "resolve" ? value : "superseded";
      active.delete(key);
    }
    if (kind !== "resolve") {
      const entry = { origin, kind, key, text: value };
      active.set(key, entry);
      entries.push(entry);
    }
  }
  return entries;
}

export function conversationInput(db: Sqlite, rootId: string, input: string) {
  // Group participants may see shared messages, never another Bot's private
  // steering. Restrict both sources to the submitting identity and original cutoff.
  const sources = db.all<{ origin: string; text: string }>(`
    WITH eligible AS (
      SELECT r.rowid AS seq, r.id, r.origin_message_id, r.group_id, r.execution_attempt
      FROM runs anchor JOIN runs r ON r.conversation_id = anchor.conversation_id
        AND r.owner_id = anchor.owner_id AND r.application_id IS anchor.application_id
        AND r.group_id IS anchor.group_id AND (anchor.group_id IS NOT NULL OR r.bot_id = anchor.bot_id)
      WHERE anchor.id = ? AND r.rowid <= anchor.rowid AND r.trigger_source IS NULL
        AND r.parent_run_id IS NULL AND r.origin_message_id IS NOT NULL
    )
    SELECT m.id AS origin, m.text, MIN(e.seq) AS seq, 0 AS position
    FROM eligible e JOIN messages m ON m.id = e.origin_message_id
    WHERE m.author_kind = 'user' AND m.source = 'chat' AND m.text LIKE '/%' GROUP BY m.id
    UNION ALL
    SELECT s.id, s.text, e.seq, s.rowid FROM eligible e JOIN run_steering s ON s.run_id = e.id
    WHERE e.group_id IS NULL AND s.attempt = e.execution_attempt AND s.received_at IS NOT NULL AND s.text LIKE '/%'
    ORDER BY seq, position`, rootId);
  if (!sources.length) return input;
  const rows: string[] = [];
  const heading = "\n\nActive user instructions and open questions for this conversation:\n";
  for (const entry of ledger(sources).reverse()) {
    if (entry.closedBy) continue;
    const row = JSON.stringify([entry.kind, entry.key, entry.text]);
    const suffix = heading + [...rows, row].join("\n");
    if (Buffer.byteLength(suffix) <= 500 && input.length + suffix.length <= 64000) rows.push(row);
  }
  return rows.length ? input + heading + rows.join("\n") : input;
}
