import { inMemoryScope } from "@hyperbot/memory";
import { createHash, randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { Memory, MemoryEdit, MemoryRevision, MemoryImportItem, MemoryImportResult, MemorySettings, MemorySource, MemoryVisibility } from "@hyperbot/contracts";
import { isMemoryDeadline, memoryIndexTerms as indexTerms, memoryKeywordMatcher, type CapturedMemoryChange, type PortableMemoryStore, type StoredMemory } from "@hyperbot/core";
import type { DatabaseSync } from "node:sqlite";

export interface MemoryDatabase extends Pick<DatabaseSync, "prepare" | "exec"> {
  transaction<T>(action: () => T): T;
  get<T>(sql: string, ...values: (string | number | null)[]): T | undefined;
  all<T>(sql: string, ...values: (string | number | null)[]): T[];
}


type MemoryRow = Omit<Memory, "tags" | "pinned" | "createdFrom" | "updatedFrom" | "expiresAt"> & {
  expiresAt: string | null;
  tags: string;
  pinned: number;
  createdFrom: string;
  updatedFrom: string;
};
const manual: MemorySource = { kind: "manual", userId: null, runId: null, actionId: null };
const active = "m.deleted_at IS NULL AND (m.expires_at IS NULL OR m.expires_at > ?)";
const audienceFilter = (scoped: boolean) => scoped ? `
  AND json_extract(first.source, '$.groupId') IS ?
  AND m.visibility = CASE WHEN json_extract(first.source, '$.groupId') IS NULL THEN 'private' ELSE 'shared' END` : `
  AND (instr(first.source, '"groupId"') = 0 OR json_extract(first.source, '$.groupId') IS NULL OR (m.visibility = 'shared' AND json_extract(first.source, '$.groupId') IS ?))`;
const currentFact = `
  AND (
    (m.version = 1 AND (instr(first.source, '"fact"') = 0 OR coalesce(json_extract(first.source, '$.fact.state'), 'current') = 'current'))
    OR (m.version > 1 AND coalesce(json_extract(last.source, '$.fact.state'), json_extract(first.source, '$.fact.state'), 'current') = 'current')
  )`;
const select = `SELECT m.expires_at AS expiresAt, m.id, m.bot_id AS botId, m.text, m.tags, m.visibility, m.pinned, m.version,
  first.at AS createdAt, first.source AS createdFrom,
  COALESCE(last.at, first.at) AS updatedAt, COALESCE(last.source, first.source) AS updatedFrom
  FROM memories m JOIN memory_revisions first ON first.memory_id = m.id AND first.version = 1
  LEFT JOIN memory_revisions last ON m.version > 1 AND last.memory_id = m.id AND last.version = m.version`;

function decode({ tags, pinned, expiresAt, createdFrom, updatedFrom, ...row }: MemoryRow): Memory {
  return { ...row, ...(expiresAt === null ? {} : { expiresAt }), tags: tags === "[]" ? [] : JSON.parse(tags) as string[], pinned: pinned === 1,
    createdFrom: JSON.parse(createdFrom) as MemorySource, updatedFrom: JSON.parse(updatedFrom) as MemorySource };
}

function captureDigest(text: string): string {
  const normalized = text.normalize("NFKC").toLowerCase().replace(/\s+/g, " ").trim();
  return createHash("sha256").update(normalized).digest("hex");
}

type StoredMemoryRow = Omit<StoredMemory, "tags" | "pinned" | "revisions" | "expiresAt"> & {
  tags: string; pinned: number; expiresAt: string | null;
};

export class SqliteMemories implements PortableMemoryStore {
  readonly supportsScopedFacts = true;
  readonly supportsCaptureMerge = true;
  readonly supportsCaptureExpiry = true;
  private readonly audienceFilter: string;
  constructor(private db: MemoryDatabase, private scopedGroupMemory = false) {
    this.audienceFilter = audienceFilter(scopedGroupMemory) + currentFact;
  }

  listMemories(botId: string, limit = 500, visibility?: MemoryVisibility): Memory[] {
    return this.db.all<MemoryRow>(`${select} WHERE m.bot_id = ? AND ${active}
      ${visibility ? "AND m.visibility = ?" : ""} ORDER BY m.pinned DESC, m.rowid DESC LIMIT ?`,
      botId, new Date().toISOString(), ...(visibility ? [visibility] : []), limit).map(decode);
  }

  exportMemoryPage(botId: string, cursor?: string) {
    const match = cursor === undefined ? null : /^([a-f0-9]{64}):([1-9][0-9]{0,14})$/.exec(cursor);
    if (cursor !== undefined && !match) return "invalid" as const;
    const offset = Number(match?.[2] ?? 0);
    return this.db.transaction(() => {
      // Expiry can change the visible set without a write. Use one cutoff for the cursor and the page.
      const now = new Date().toISOString();
      const { revision, expired } = this.db.get<{ revision: number; expired: number }>(
        `SELECT COALESCE(sum(version), 0) AS revision, count(*) FILTER (WHERE expires_at <= ? AND deleted_at IS NULL) AS expired
         FROM memories WHERE bot_id = ?`, now, botId)!;
      const snapshot = createHash("sha256").update(JSON.stringify([botId, revision, expired])).digest("hex");
      if (match && match[1] !== snapshot) return "conflict" as const;
      const rows = this.db.all<MemoryRow>(`${select} WHERE m.bot_id = ? AND ${active}
        ORDER BY m.id LIMIT 201 OFFSET ?`, botId, now, offset);
      const notes = rows.slice(0, 200).map(decode);
      return { notes, next: rows.length > notes.length ? `${snapshot}:${offset + notes.length}` : null };
    });
  }

  hasMemories(botId: string, visibility?: MemoryVisibility, groupId?: string | null): boolean {
    if (groupId) visibility = "shared";
    return !!this.db.get(`SELECT 1 FROM memories m
      JOIN memory_revisions first ON first.memory_id = m.id AND first.version = 1
      LEFT JOIN memory_revisions last ON m.version > 1 AND last.memory_id = m.id AND last.version = m.version
      WHERE m.bot_id = ? AND ${active} ${visibility ? "AND m.visibility = ?" : ""}
      ${this.audienceFilter}
      LIMIT 1`, botId, new Date().toISOString(), ...(visibility ? [visibility] : []), groupId ?? null);
  }

  *iterateMemories(botId: string, visibility?: MemoryVisibility): Iterable<Memory> {
    for (const row of this.memoryRows(botId, visibility)) yield decode(row);
  }

  private memoryRows(botId: string, visibility?: MemoryVisibility) {
    const sql = `${select} WHERE m.bot_id = ? AND ${active}
      ${visibility ? "AND m.visibility = ?" : ""} ORDER BY m.pinned DESC, m.rowid DESC`;
    // iterate() is driven by the caller and may stop early or re-enter, so never hand it a shared cached statement.
    return this.db.prepare(sql)
      .iterate(botId, new Date().toISOString(), ...(visibility ? [visibility] : [])) as Iterable<MemoryRow>;
  }

  memoryRevision(): number {
    return this.db.get<{ revision: number }>("SELECT COALESCE(max(rowid), 0) AS revision FROM memory_revisions")!.revision;
  }

  private searchMemoryRows(botId: string, query: string, visibility?: MemoryVisibility, groupId?: string | null): MemoryRow[] | undefined {
    if (groupId) visibility = "shared";
    const terms = indexTerms(query).slice(0, 128);
    if (!terms.length) return undefined;
    const expression = terms.map(term => `"${term}"*`).join(" OR ");
    try {
      return this.db.all<MemoryRow>(`${select} JOIN memory_fts ON memory_fts.rowid = m.rowid
        WHERE memory_fts MATCH ? AND m.bot_id = ? AND ${active} ${visibility ? "AND m.visibility = ?" : ""}
        ${this.audienceFilter}
        ORDER BY rank, m.rowid DESC LIMIT 256`, expression, botId, new Date().toISOString(), ...(visibility ? [visibility] : []), groupId ?? null);
    } catch (error) {
      if (!(error instanceof Error) || !error.message.includes("memory_fts")) throw error;
      return undefined;
    }
  }

  searchMemories(botId: string, query: string, visibility?: MemoryVisibility, groupId?: string | null): Memory[] {
    if (groupId) visibility = "shared";
    const rows = this.searchMemoryRows(botId, query, visibility, groupId);
    if (!rows) return [...this.iterateMemories(botId, visibility)].filter(note => inMemoryScope(note, groupId, this.scopedGroupMemory));
    return rows.map(decode);
  }

  private roomSearch(expression: string, read: (fts: string) => Memory[]) {
    try { return read(expression); }
    catch (error) {
      if (!expression || !(error instanceof Error) || !error.message.includes("memory_fts")) throw error;
      return read("");
    }
  }

  // The recorder is provenance only. Ownership is immutable on the creation
  // revision, so old grants never silently become permanent room property.
  groupDecisions(groupId: string, query?: string): Memory[] {
    const terms = query && indexTerms(query).slice(0, 128);
    const expression = terms && terms.map(term => `"${term}"*`).join(" OR ");
    return this.roomSearch(expression || "", fts => this.db.all<MemoryRow>(`${select}
      ${fts ? "JOIN memory_fts ON memory_fts.rowid = m.rowid WHERE memory_fts MATCH ? AND" : "WHERE"}
      ${active} AND m.visibility = 'shared' AND json_extract(first.source, '$.ownership') = 'group'
      AND json_extract(first.source, '$.groupId') = ?
      ORDER BY ${fts ? "rank," : ""} last.at DESC, m.rowid DESC ${query ? "LIMIT 16" : ""}`,
      ...(fts ? [fts] : []), new Date().toISOString(), groupId).map(decode));
  }

  searchGroupMemories(groupId: string, publishers: readonly string[], query: string): Memory[] {
    const terms = indexTerms(query).slice(0, 128);
    if (!terms.length) return [];
    // Apply the room grant and active publisher set before the limit. A noisy Bot
    // must not crowd an older exact hit out of a different Bot's candidate window.
    const expression = terms.map(term => `"${term}"*`).join(" OR ");
    return this.roomSearch(expression || "", fts => this.db.all<MemoryRow>(`${select}
      ${fts ? "JOIN memory_fts ON memory_fts.rowid = m.rowid WHERE memory_fts MATCH ? AND" : "WHERE"}
      ${active} AND m.visibility = 'shared'
        AND (m.bot_id IN (SELECT value FROM json_each(?)) OR json_extract(first.source, '$.ownership') = 'group')
        AND json_extract(first.source, '$.groupId') = ?
        AND coalesce(json_extract(last.source, '$.fact.state'), json_extract(first.source, '$.fact.state'), 'current') = 'current'
      ORDER BY ${fts ? "rank," : ""} last.at DESC, m.rowid DESC LIMIT 128`,
      ...(fts ? [fts] : []), new Date().toISOString(), JSON.stringify(publishers), groupId).map(decode));
  }

  recallCandidates(botId: string, input: string, recentLimit: number, visibility?: MemoryVisibility, groupId?: string | null): Memory[] {
    if (recentLimit <= 0) return [];
    const vis = groupId ? "shared" : visibility;
    const candidates = this.db.all<MemoryRow>(`${select} WHERE m.bot_id = ? AND ${active}
      ${vis ? "AND m.visibility = ?" : ""}
      ${this.audienceFilter}
      ORDER BY m.pinned DESC, m.rowid DESC LIMIT ?`,
      botId, new Date().toISOString(), ...(vis ? [vis] : []), groupId ?? null, recentLimit).map(decode);
    if (candidates.length < recentLimit) return candidates;
    const matches = memoryKeywordMatcher(input);
    const seen = new Set(candidates.filter(matches).map(entry => entry.text));
    const rows = this.searchMemoryRows(botId, input, visibility, groupId);
    if (rows) {
      // Lazily decode only matching rows instead of JSON-parsing up to 256 candidates eagerly.
      for (const row of rows) {
        if (seen.has(row.text)) continue;
        const tags = row.tags === "[]" ? [] : JSON.parse(row.tags) as string[];
        if (!matches({ text: row.text, tags })) continue;
        seen.add(row.text);
        candidates.push(decode(row));
        if (candidates.length >= recentLimit + 5) break;
      }
    } else {
      for (const entry of this.iterateMemories(botId, groupId ? "shared" : visibility)) {
        if (!inMemoryScope(entry, groupId, this.scopedGroupMemory) || seen.has(entry.text) || !matches(entry)) continue;
        seen.add(entry.text);
        candidates.push(entry);
        if (candidates.length >= recentLimit + 5) break;
      }
    }
    return candidates;
  }

  findMemories(botId: string, exactTextOrId: string): Memory[] {
    const byId = this.get(botId, exactTextOrId);
    if (byId) return [byId];
    return this.db.all<MemoryRow>(`${select} WHERE m.bot_id = ? AND ${active} AND m.text = ? LIMIT 2`,
      botId, new Date().toISOString(), exactTextOrId).map(decode);
  }

  importMemories(botId: string, notes: MemoryImportItem[], source: MemorySource): MemoryImportResult {
    return this.db.transaction(() => {
      const keys = notes.map(note => captureDigest(note.text));
      const pending = new Set(keys);
      for (const note of this.iterateMemories(botId)) {
        pending.delete(captureDigest(note.text));
        if (!pending.size) break;
      }
      const result: MemoryImportResult = { imported: [], duplicates: [] };
      notes.forEach((note, index) => {
        if (pending.delete(keys[index]!)) result.imported.push(this.insert(botId, note.text, note, source));
        else result.duplicates.push(index);
      });
      return result;
    });
  }

  addMemory(botId: string, text: string, settings: MemorySettings = {}, source: MemorySource = manual): Memory {
    return this.db.transaction(() => this.insert(botId, text, settings, source));
  }

  addExpiringMemory(botId: string, text: string, expiresAt: string, source: MemorySource = manual): Memory | "invalid" {
    return this.db.transaction(() => {
      const now = new Date().toISOString();
      if (!isMemoryDeadline(expiresAt) || expiresAt <= now) return "invalid" as const;
      return this.insert(botId, text, {}, source, expiresAt, now);
    });
  }

  captureMemories(botId: string, texts: readonly string[], source: MemorySource & { runId: string }): void {
    this.reconcileCapturedMemories(botId, texts.map((text) => ({ text })), source);
  }

  reconcileCapturedMemories(botId: string, changes: readonly CapturedMemoryChange[], source: MemorySource & { runId: string }): void {
    this.db.transaction(() => {
      if (!this.db.prepare("INSERT OR IGNORE INTO memory_capture_receipts VALUES (?)").run(source.runId).changes) return;
      const groupId = source.groupId;
      const room = source.ownership === "group" ? groupId : undefined;
      if (source.ownership && (!room || source.kind !== "agent" || source.actionId !== null || !this.db.get(`
        SELECT 1 FROM runs r JOIN conversations c ON c.id = r.group_id
        WHERE r.id = ? AND r.bot_id = ? AND r.state = 'succeeded' AND c.id = ? AND c.kind = 'group'
        AND r.owner_id = c.owner_id AND c.owner_id = ?`, source.runId, botId, room, source.userId))) return;
      const visibility = groupId ? "shared" : "private";
      const digestFor = (text: string) => captureDigest(room ? JSON.stringify(["room", room, text]) : groupId ? JSON.stringify([groupId, text]) : text);
      const fingerprint = this.db.prepare("INSERT OR IGNORE INTO memory_capture_fingerprints VALUES (?, ?)");
      const now = new Date().toISOString();
      const resolve = (replace: Pick<Memory, "id" | "version">) => {
        const target = room ? this.db.get<{ bot: string }>(
          "SELECT bot_id AS bot FROM memories WHERE id = ?", replace.id)?.bot : botId;
        const previous = target ? this.get(target, replace.id, now) : undefined;
        if (!previous || previous.version !== replace.version || previous.visibility !== visibility
          || previous.createdFrom.groupId !== groupId || previous.pinned || previous.createdFrom.fact || previous.updatedFrom.fact
          || (previous.createdFrom.ownership !== source.ownership && !(room && previous.botId === botId && !previous.createdFrom.ownership))
          || [previous.createdFrom, previous.updatedFrom].some((origin) => origin.kind !== "agent" || !origin.runId
            || origin.userId !== source.userId || origin.actionId !== null)) return;
        const newer = room ? this.db.get(`
          SELECT 1 FROM runs incoming JOIN runs last ON last.id = ?
          JOIN messages a ON a.id = incoming.origin_message_id JOIN messages b ON b.id = last.origin_message_id
          WHERE incoming.id = ? AND incoming.group_id = ? AND last.group_id = incoming.group_id
            AND a.conversation_id = incoming.group_id AND b.conversation_id = incoming.group_id
            AND a.sequence > b.sequence`, previous.updatedFrom.runId, source.runId, room)
          : this.db.get(`SELECT 1 FROM runs incoming JOIN runs last ON last.id = ?
            WHERE incoming.id = ? AND incoming.bot_id = ? AND last.bot_id = incoming.bot_id
            AND incoming.rowid > last.rowid`, previous.updatedFrom.runId, source.runId, botId);
        if (!newer) return;
        return previous;
      };
      for (const { text, replace, retire = [], tags = [], expiresAt } of changes) {
        if (expiresAt !== undefined && (replace || !isMemoryDeadline(expiresAt) || expiresAt <= now)) continue;
        if (retire.length && (!replace || retire.length > 7 || new Set([replace.id, ...retire.map(t => t.id)]).size !== retire.length + 1)) continue;
        const previous = replace && resolve(replace);
        if (replace && !previous) continue;
        const duplicates = retire.map(resolve).filter((note): note is Memory => !!note);
        if (duplicates.length !== retire.length || duplicates.some(note =>
          note.createdFrom.ownership !== previous?.createdFrom.ownership || !!note.expiresAt !== !!previous?.expiresAt)) continue;
        const digest = digestFor(text);
        // A different recorder cannot resurrect a deleted or superseded room decision.
        const recorder = previous?.botId ?? botId;
        const fresh = !(room && this.db.get("SELECT 1 FROM memory_capture_fingerprints WHERE digest = ?", digest))
          && fingerprint.run(recorder, digest).changes;
        if (this.findMemories(botId, text).some(note => inMemoryScope(note, groupId, this.scopedGroupMemory) && note.createdFrom.groupId === groupId)) continue;
        // Keep superseded digests reserved against delayed additions. Only a
        // newer, version-checked replacement of the same note can reuse one.
        if (!fresh && (!previous || !this.db.prepare(
          "DELETE FROM memory_capture_fingerprints WHERE bot_id = ? AND digest = ?"
        ).run(recorder, `superseded:${previous.id}:${digest}`).changes)) continue;
        if (previous) {
          fingerprint.run(recorder, `superseded:${previous.id}:${digestFor(previous.text)}`);
          // Invalidate related values in the same transaction. The common
          // source run links the revisions without putting old text in history.
          let deadline = previous.expiresAt;
          for (const note of duplicates) {
            if (deadline && note.expiresAt && note.expiresAt < deadline) deadline = note.expiresAt;
            fingerprint.run(recorder, `superseded:${previous.id}:${digestFor(note.text)}`);
            this.db.prepare("UPDATE memories SET expires_at = ?, version = version + 1 WHERE id = ?").run(now, note.id);
            this.record(note.id, note.version + 1, "updated", source);
          }
          if (deadline && deadline !== previous.expiresAt) {
            this.db.prepare("UPDATE memories SET expires_at = ? WHERE id = ?").run(deadline, previous.id);
          }
          this.revise(previous, { text, tags: ["captured", ...tags] }, source, now);
        } else {
          this.insert(botId, text, { visibility, tags: ["captured", ...tags] }, source, expiresAt, now);
        }
      }
    });
  }

  updateMemory(botId: string, id: string, edit: MemoryEdit, source: MemorySource = manual): Memory | "conflict" | undefined {
    return this.db.transaction(() => {
      const now = new Date().toISOString();
      const before = this.get(botId, id, now);
      if (!before) return undefined;
      if (edit.expectedVersion !== undefined && edit.expectedVersion !== before.version) return "conflict";
      return this.revise(before, edit, source, now);
    });
  }

  private revise(before: Memory, edit: MemoryEdit, source: MemorySource, now = new Date().toISOString()): Memory {
    const text = edit.text ?? before.text;
    const tags = edit.tags ?? before.tags;
    const visibility = edit.visibility ?? before.visibility;
    const pinned = edit.pinned ?? before.pinned;
    if (isDeepStrictEqual(before.updatedFrom.fact, source.fact) && before.text === text && before.visibility === visibility && before.pinned === pinned
      && JSON.stringify(before.tags) === JSON.stringify(tags)) return before;
    const version = before.version + 1;
    if (before.expiresAt && before.createdFrom.kind === "agent" && before.createdFrom.runId
      && before.createdFrom.actionId === null && before.tags.includes("captured") && source.kind !== "agent") {
      this.db.prepare("UPDATE memories SET expires_at = NULL WHERE id = ?").run(before.id);
    }
    this.db.prepare("UPDATE memories SET text = ?, tags = ?, visibility = ?, pinned = ?, version = ? WHERE id = ? AND bot_id = ?")
      .run(text, JSON.stringify(tags), visibility, Number(pinned), version, before.id, before.botId);
    this.record(before.id, version, "updated", source);
    return this.get(before.botId, before.id, now)!;
  }

  deleteMemory(botId: string, id: string, source: MemorySource = manual): boolean {
    return this.removeMemory(botId, id, source) === true;
  }

  deleteMemoryIfVersion(botId: string, id: string, expectedVersion: number, source: MemorySource = manual): boolean | "conflict" {
    return this.removeMemory(botId, id, source, expectedVersion);
  }

  private removeMemory(botId: string, id: string, source: MemorySource, expectedVersion?: number): boolean | "conflict" {
    return this.db.transaction(() => {
      if (expectedVersion !== undefined) {
        const current = this.db.get<{ version: number }>(
          "SELECT version FROM memories WHERE bot_id = ? AND id = ? AND deleted_at IS NULL", botId, id);
        if (!current) return false;
        if (current.version !== expectedVersion) return "conflict";
      }
      const row = this.db.get<{ version: number }>(`UPDATE memories SET text = '', tags = '[]', visibility = 'private',
        pinned = 0, expires_at = NULL, deleted_at = ?, version = version + 1 WHERE bot_id = ? AND id = ? AND deleted_at IS NULL RETURNING version`,
        new Date().toISOString(), botId, id);
      if (!row) return false;
      this.record(id, row.version, "deleted", source);
      return true;
    });
  }

  memoryHistory(botId: string, memoryId: string): MemoryRevision[] {
    return this.db.all<Omit<MemoryRevision, "source"> & { source: string }>(`
      SELECT r.version, r.operation, r.at, r.source FROM memory_revisions r JOIN memories m ON m.id = r.memory_id
      WHERE m.bot_id = ? AND r.memory_id = ? ORDER BY r.version`, botId, memoryId)
      .map(({ source, ...row }) => ({ ...row, source: JSON.parse(source) as MemorySource }));
  }

  exportState(): StoredMemory[] {
    return this.db.all<StoredMemoryRow>(`
      SELECT id, bot_id AS botId, text, tags, visibility, pinned, version, deleted_at AS deletedAt, expires_at AS expiresAt
      FROM memories ORDER BY rowid
    `).map(({ tags, pinned, expiresAt, ...entry }) => ({
      ...(expiresAt === null ? {} : { expiresAt }),
      ...entry, tags: JSON.parse(tags) as string[], pinned: pinned === 1, revisions: this.memoryHistory(entry.botId, entry.id),
    }));
  }

  importState(records: readonly StoredMemory[]): void {
    this.db.transaction(() => {
      if (this.db.get("SELECT 1 FROM memories LIMIT 1")) {
        if (isDeepStrictEqual(this.exportState(), records)) return;
        throw new Error("The SQLite memory target is not empty");
      }
      const store = this.db.prepare(`
        INSERT INTO memories (id, bot_id, text, tags, visibility, pinned, version, deleted_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      const journal = this.db.prepare("INSERT INTO memory_revisions (memory_id, version, operation, at, source) VALUES (?, ?, ?, ?, ?)");
      for (const entry of records) {
        if ((entry.expiresAt !== undefined && (entry.deletedAt !== null || !isMemoryDeadline(entry.expiresAt)))
          || entry.revisions.length !== entry.version || entry.revisions[0]?.operation !== "created"
          || entry.revisions.some(({ version, operation }, index) => version !== index + 1
            || (index > 0 && operation !== (entry.deletedAt && index === entry.version - 1 ? "deleted" : "updated")))
          || (entry.deletedAt && (entry.version < 2 || entry.text || entry.tags.length || entry.pinned || entry.visibility !== "private"))) {
          throw new Error("Invalid portable memory state");
        }
        store.run(entry.id, entry.botId, entry.text, JSON.stringify(entry.tags), entry.visibility, Number(entry.pinned), entry.version,
          entry.deletedAt, entry.expiresAt ?? null);
        for (const revision of entry.revisions) {
          journal.run(entry.id, revision.version, revision.operation, revision.at, JSON.stringify(revision.source));
        }
      }
    });
  }

  private get(botId: string, id: string, now = new Date().toISOString()): Memory | undefined {
    const row = this.db.get<MemoryRow>(`${select} WHERE m.bot_id = ? AND m.id = ? AND ${active}`, botId, id, now);
    return row && decode(row);
  }

  private insert(botId: string, text: string, settings: MemorySettings, source: MemorySource,
                 expiresAt: string | null = null, now = new Date().toISOString()): Memory {
    const id = randomUUID();
    this.db.prepare("INSERT INTO memories (id, bot_id, text, tags, visibility, pinned, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .run(id, botId, text, JSON.stringify(settings.tags ?? []), settings.visibility ?? "private", Number(settings.pinned ?? false), expiresAt);
    this.record(id, 1, "created", source);
    return this.get(botId, id, now)!;
  }

  private record(id: string, version: number, operation: MemoryRevision["operation"], source: MemorySource): void {
    this.db.prepare("INSERT INTO memory_revisions (memory_id, version, operation, at, source) VALUES (?, ?, ?, ?, ?)")
      .run(id, version, operation, new Date().toISOString(), JSON.stringify(source));
  }
}

// Keep CJK bigrams searchable without loading a tokenizer extension.
export { memoryIndexTerms as indexTerms } from "@hyperbot/core";

export function backfillMemories(db: MemoryDatabase): void {
  while (db.get("SELECT cursor FROM memory_index_progress")) {
    db.transaction(() => {
      const row = db.get<{ last: number | null }>(`SELECT max(id) AS last FROM
        (SELECT rowid AS id FROM memories WHERE rowid > (SELECT cursor FROM memory_index_progress) ORDER BY rowid LIMIT 256)`);
      if (!row?.last) { db.exec("DELETE FROM memory_index_progress"); return; }
      db.prepare(`INSERT OR REPLACE INTO memory_fts(rowid, terms) SELECT rowid, memory_terms(text || ' ' || tags)
        FROM memories WHERE deleted_at IS NULL AND rowid > (SELECT cursor FROM memory_index_progress) AND rowid <= ?`).run(row.last);
      db.prepare("UPDATE memory_index_progress SET cursor = ?").run(row.last);
    });
  }
}
