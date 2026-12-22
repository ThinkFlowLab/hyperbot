import type { ScheduleRecord } from "./schedules.js";

type Subject = Pick<ScheduleRecord, "userId" | "appId" | "botId" | "groupId" | "conversationId" | "handoffBotId">;
type Observation = boolean | string | null | undefined | { wake?: boolean; prompt?: string; summary?: string; key?: string };
export type CheckSource = {
  effect: "read";
  granted(scope: Readonly<Subject>): boolean;
  snapshot(scope: Readonly<Subject>): Observation;
};
export type CheckResult = { cursor: string[]; summary: string; prompt?: string };

function invalid(): never { throw new Error("Schedule check unavailable"); }
export function parseReads(input: unknown): string[] {
  if (!Array.isArray(input) || !input.length || input.length > 25 || new Set(input).size !== input.length) invalid();
  for (const name of input) {
    if (typeof name !== "string" || !/^[a-z][a-z0-9_]{0,63}$/.test(name) ||
        ["schedule_follow_up", "create_schedule", "run_schedule"].includes(name)) invalid();
  }
  return [...input];
}

function bounded(value: unknown, limit: number) {
  if (typeof value !== "string" || value.length > limit) invalid();
  return value.trim();
}

/** Declarative reads of trusted local snapshots. No expression evaluator, shell or network primitives. */
export class ScheduleChecks {
  private active = new Set<string>();
  constructor(private readonly sources: ReadonlyMap<string, CheckSource>) {}

  allowed(rule: ScheduleRecord) {
    const { userId, appId, botId, groupId, conversationId, handoffBotId } = rule;
    const scope = Object.freeze({ userId, appId, botId, groupId, conversationId, handoffBotId });
    const allowed = new Map<string, () => Observation>();
    for (const [name, source] of this.sources) {
      try { if (source.effect !== "read" || source.granted(scope) !== true) continue; }
      catch { continue; }
      allowed.set(name, () => {
        if (source.effect !== "read" || source.granted(scope) !== true) invalid();
        return source.snapshot(scope);
      });
    }
    return allowed;
  }

  run(rule: ScheduleRecord, reads: string[], previous: string[]): CheckResult {
    if (this.active.has(rule.id)) invalid();
    this.active.add(rule.id);
    try {
      const selected = parseReads(reads);
      const allowed = this.allowed(rule);
      if (selected.some(name => !allowed.has(name)) || !Array.isArray(previous) || previous.length > 64 ||
          previous.some(key => typeof key !== "string") || Buffer.byteLength(JSON.stringify(previous)) > 65536) invalid();
      const cursor = new Set(previous);
      const prompts: string[] = [], notes: string[] = [];
      for (const name of selected) {
        const value = allowed.get(name)!();
        if (value == null || value === false || value === "") continue;
        const entry = typeof value === "string" ? { prompt: value } : value === true ? { wake: true } : value;
        if (!entry || typeof entry !== "object" || Array.isArray(entry) ||
          Object.keys(entry).some(k => !["wake", "prompt", "summary", "key"].includes(k))
          || (entry.wake !== undefined && typeof entry.wake !== "boolean")) invalid();
        if (entry.summary !== undefined) notes.push(bounded(entry.summary, 256));
        if (entry.wake === false) continue;
        if (!entry.wake && entry.prompt === undefined) invalid();
        const prompt = bounded(entry.prompt ?? rule.instruction, 8000);
        if (!prompt) continue;
        if (entry.key !== undefined) {
          const key = bounded(entry.key, 1024);
          if (!key) invalid();
          const id = JSON.stringify([name, key]);
          if (cursor.has(id)) continue;
          cursor.add(id);
        }
        prompts.push(prompt);
      }
      const next = [...cursor].slice(-64);
      const prompt = bounded(prompts.join("\n"), 8000);
      if (Buffer.byteLength(JSON.stringify(next)) > 65536) invalid();
      return { cursor: next, summary: notes.join(" · ").slice(0, 512).toWellFormed() || (prompt ? "Change detected" : "No change"),
        ...(prompt ? { prompt } : {}) };
    } finally { this.active.delete(rule.id); }
  }
}

type Row = { reads: string; cursor: string; summary: string; checks: number; wakes: number; errors: number };

export class ScheduleMonitor {
  sources?: ScheduleChecks;
  constructor(private db: import("./database.js").Sqlite) {}

  private get(id: string) {
    return this.db.get<Row>("SELECT reads,cursor,summary,checks,wakes,errors FROM schedule_checks WHERE schedule_id = ?", id);
  }

  status(id: string) {
    const row = this.get(id);
    if (!row) return undefined;
    const { checks, wakes, errors, summary } = row;
    return { reads: parseReads(JSON.parse(row.reads)), checks, wakes, errors, summary };
  }

  configure(rule: ScheduleRecord, reads: string[] | null) {
    if (reads === null) {
      this.db.prepare("DELETE FROM schedule_checks WHERE schedule_id = ?").run(rule.id);
      return;
    }
    const selected = parseReads(reads);
    const allowed = this.sources?.allowed(rule);
    if (!allowed || selected.some(name => !allowed.has(name))) invalid();
    this.db.prepare(`INSERT INTO schedule_checks (schedule_id,reads) VALUES (?,?)
      ON CONFLICT(schedule_id) DO UPDATE SET reads=excluded.reads,cursor='[]',summary='',checks=0,wakes=0,errors=0
      WHERE schedule_checks.reads <> excluded.reads`).run(rule.id, JSON.stringify(selected));
  }

  preview(rule: ScheduleRecord, reads: string[]) {
    const row = this.get(rule.id);
    const prior = row?.reads === JSON.stringify(reads) ? JSON.parse(row.cursor) : [];
    const result = this.sources?.run(rule, reads, prior) ?? invalid();
    return { wake: !!result.prompt, summary: result.summary };
  }

  tick(rule: ScheduleRecord): string | undefined {
    const row = this.get(rule.id);
    if (!row) return rule.instruction;
    let summary: string, prompt: string | undefined, cursor = row.cursor, errors = 0;
    try {
      const result = this.sources?.run(rule, JSON.parse(row.reads), JSON.parse(cursor)) ?? invalid();
      cursor = JSON.stringify(result.cursor);
      summary = result.summary;
      prompt = result.prompt;
    } catch {
      errors = row.errors + 1;
      summary = errors >= 3 ? "error_limit" : "Check failed";
      if (errors >= 3) {
        this.db.prepare("UPDATE schedules SET enabled = 0 WHERE id = ?").run(rule.id);
        prompt = "Report that this scheduled check paused after three consecutive failures. Ask the owner to review its configuration.";
      }
    }
    this.db.prepare(`UPDATE schedule_checks SET cursor=?,summary=?,checks=checks+1,wakes=wakes+?,errors=?
      WHERE schedule_id=?`).run(cursor, summary, Number(!!prompt), errors, rule.id);
    return prompt;
  }
}
