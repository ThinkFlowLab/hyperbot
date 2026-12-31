import { ScheduleApps, type ScheduleAccount } from "./schedule-apps.js";
import { ScheduleMonitor } from "./schedule-checks.js";
import { createHash, randomUUID } from "node:crypto";
import { Temporal } from "@js-temporal/polyfill";
import type { Schedule, ScheduleCadence, ScheduleOccurrence, ScheduleSpec } from "@hyperbot/contracts";
import type { ScheduleSource } from "@hyperbot/core";
import type { Principal } from "./access.js";
import type { Sqlite } from "./database.js";

export type ScheduleRecord = Omit<Schedule, "nextRunAt" | "enabled"> &
  Pick<Principal, "userId" | "appId"> & { nextDue: number | null; enabled: number; catchUp: number };

const columns = `id, owner_id AS userId, application_id AS appId, name, bot_id AS botId,
  conversation_id AS conversationId, group_id AS groupId, handoff_bot_id AS handoffBotId, instruction, start_at_local AS startAtLocal,
  time_zone AS timeZone, cadence, enabled, next_due AS nextDue, catch_up AS catchUp`;
const occurrenceColumns = "id, scheduled_at AS scheduledAt, mode, status, run_id AS runId";
const historyLimit = 100;

type WallClock = Pick<ScheduleSpec, "startAtLocal" | "timeZone" | "cadence">;

export function validWallClock(startAtLocal: string, timeZone: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(startAtLocal) || /^[+\-]/.test(timeZone)) return false;
  try {
    const wall = Temporal.PlainDateTime.from(startAtLocal);
    if (wall.year < 1970) return false;
    wall.toZonedDateTime(timeZone);
    return true;
  } catch {
    return false;
  }
}

function resolveWallTime(wall: Temporal.PlainDateTime, timeZone: string): number {
  const first = wall.toZonedDateTime(timeZone, { disambiguation: "earlier" });
  if (first.toPlainDateTime().equals(wall)) return first.epochMilliseconds;
  // A missing local time lands before the gap with "earlier". Use the
  // transition instant to select the first valid local time after the gap.
  const transition = first.getTimeZoneTransition("next");
  if (!transition) throw new Error("Time zone gap has no following transition");
  return transition.epochMilliseconds;
}

export function nextScheduledAt(spec: WallClock, after: number): number | null {
  const start = Temporal.PlainDateTime.from(spec.startAtLocal);
  if (spec.cadence === "once") {
    const time = resolveWallTime(start, spec.timeZone);
    return time > after ? time : null;
  }
  const currentDate = Temporal.Instant.fromEpochMilliseconds(after).toZonedDateTimeISO(spec.timeZone).toPlainDate();
  const startDate = start.toPlainDate();
  let date = Temporal.PlainDate.compare(currentDate, startDate) >= 0 ? currentDate : startDate;
  if (spec.cadence === "weekly") date = date.add({ days: (startDate.dayOfWeek - date.dayOfWeek + 7) % 7 });
  while (true) {
    if (spec.cadence !== "weekdays" || date.dayOfWeek <= 5) {
      const time = resolveWallTime(date.toPlainDateTime(start.toPlainTime()), spec.timeZone);
      if (time > after) return time;
    }
    date = date.add({ days: spec.cadence === "weekly" ? 7 : 1 });
  }
}

function recentMissedOccurrences(spec: WallClock, firstDue: number, before: number): number[] {
  if (spec.cadence === "once") return [firstDue];
  const start = Temporal.PlainDateTime.from(spec.startAtLocal);
  const startDate = start.toPlainDate();
  const time = start.toPlainTime();
  const weekly = spec.cadence === "weekly";
  let date = Temporal.Instant.fromEpochMilliseconds(before).toZonedDateTimeISO(spec.timeZone).toPlainDate();
  if (weekly) date = date.subtract({ days: (date.dayOfWeek - startDate.dayOfWeek + 7) % 7 });

  // Walk backward so recovery work is bounded by the history clients can read.
  const missed: number[] = [];
  let cutoff = before;
  while (missed.length < historyLimit && Temporal.PlainDate.compare(date, startDate) >= 0) {
    if (spec.cadence !== "weekdays" || date.dayOfWeek <= 5) {
      const due = resolveWallTime(date.toPlainDateTime(time), spec.timeZone);
      if (due < firstDue) break;
      if (due < cutoff) {
        missed.push(due);
        cutoff = due;
      }
    }
    date = date.subtract({ days: weekly ? 7 : 1 });
  }
  if (missed.length < historyLimit && missed.at(-1) !== firstDue) missed.push(firstDue);
  return missed;
}

export interface ScheduleUpdateSpec {
  accounts?: ScheduleAccount[];
  name: string;
  instruction: string;
  startAtLocal: string;
  timeZone: string;
  cadence: ScheduleCadence;
  conversationId?: string;
  groupId?: string;
  handoffBotId?: string;
}

const receiptLimit = 1000;

export class ScheduleStore implements ScheduleSource {
  private readonly updateReceipts = new Map<string, { hash: string; schedule: Schedule }>();
  private readonly deleteReceipts = new Set<string>();

  readonly monitor: ScheduleMonitor;
  readonly apps: ScheduleApps;
  constructor(private db: Sqlite) { this.monitor = new ScheduleMonitor(db); this.apps = new ScheduleApps(db); }

  private receiptKey(principal: Pick<Principal, "userId" | "appId">, id: string, key: string): string {
    return `${principal.userId}\0${principal.appId ?? ""}\0${id}\0${key}`;
  }

  private rememberUpdate(key: string, entry: { hash: string; schedule: Schedule }): void {
    if (this.updateReceipts.size >= receiptLimit) {
      const oldest = this.updateReceipts.keys().next().value;
      if (oldest !== undefined) this.updateReceipts.delete(oldest);
    }
    this.updateReceipts.set(key, entry);
  }

  private rememberDelete(key: string): void {
    if (this.deleteReceipts.size >= receiptLimit) {
      const oldest = this.deleteReceipts.values().next().value;
      if (oldest !== undefined) this.deleteReceipts.delete(oldest);
    }
    this.deleteReceipts.add(key);
  }

  create(spec: ScheduleSpec & { accounts?: ScheduleAccount[] }, principal: Pick<Principal, "userId" | "appId">, nextDue: number, catchUp = false): Schedule {
    const id = randomUUID();
    this.db.prepare(`
      INSERT INTO schedules (id, owner_id, application_id, name, bot_id, conversation_id, group_id, handoff_bot_id, instruction,
        start_at_local, time_zone, cadence, next_due, catch_up) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(id, principal.userId, principal.appId, spec.name, spec.botId, spec.conversationId ?? null, spec.groupId ?? null, spec.handoffBotId ?? null,
      spec.instruction, spec.startAtLocal, spec.timeZone, spec.cadence, nextDue, Number(catchUp));
    if (spec.accounts?.length) this.apps.replace(id, spec.accounts);
    return this.view(this.get(id)!);
  }

  register(spec: ScheduleSpec & { accounts?: ScheduleAccount[] }, principal: Principal, now: number, key?: string) {
    if (key === undefined) {
      const next = nextScheduledAt(spec, now);
      return next === null ? undefined : { schedule: this.create(spec, principal, next), created: true };
    }
    const scope = principal.appId ?? "";
    const hash = createHash("sha256").update(JSON.stringify([spec.name, spec.botId, spec.instruction,
      spec.conversationId, spec.groupId, spec.handoffBotId, spec.startAtLocal, spec.timeZone, spec.cadence, ...(spec.accounts?.length ? [spec.accounts] : [])])).digest("hex");
    return this.db.transaction(() => {
      const receipt = this.db.get<{ scheduleId: string; hash: string }>(`
        SELECT schedule_id AS scheduleId, request_hash AS hash FROM schedule_creation_requests
        WHERE owner_id = ? AND application_scope = ? AND request_key = ?
      `, principal.userId, scope, key);
      if (receipt) return receipt.hash === hash ? { schedule: this.view(this.get(receipt.scheduleId)!), created: false } : "conflict";
      const next = nextScheduledAt(spec, now);
      if (next === null) return undefined;
      const schedule = this.create(spec, principal, next);
      this.db.prepare(`INSERT INTO schedule_creation_requests (owner_id, application_scope, request_key, request_hash, schedule_id)
        VALUES (?, ?, ?, ?, ?)`).run(principal.userId, scope, key, hash, schedule.id);
      return { schedule, created: true };
    });
  }

  list(userId: string, includeGroups: boolean): Schedule[] {
    return this.db.all<ScheduleRecord>(`
      SELECT ${columns} FROM schedules WHERE owner_id = ? AND (? = 1 OR group_id IS NULL) ORDER BY rowid
    `, userId, Number(includeGroups)).map((row) => this.view(row));
  }

  get(id: string): ScheduleRecord | undefined {
    return this.db.get(`SELECT ${columns} FROM schedules WHERE id = ?`, id);
  }

  due(now: number): ScheduleRecord[] {
    if (!this.db.hasTable("schedules")) return [];
    return this.db.all(`
      SELECT ${columns} FROM schedules WHERE enabled = 1 AND next_due <= ? ORDER BY next_due, id LIMIT 100
    `, now);
  }

  advance(id: string, nextDue: number | null): void {
    this.db.prepare("UPDATE schedules SET next_due = ? WHERE id = ?").run(nextDue, id);
  }

  setEnabled(id: string, enabled: boolean): void {
    if (enabled) this.db.prepare("UPDATE schedule_checks SET errors=0 WHERE schedule_id=? AND errors >= 3").run(id);
    this.db.prepare("UPDATE schedules SET enabled = ? WHERE id = ?").run(Number(enabled), id);
  }

  update(id: string, spec: ScheduleUpdateSpec, principal: Pick<Principal, "userId" | "appId">,
         now: number, key?: string): Schedule | "future" | "conflict" | undefined {
    const receiptId = key !== undefined ? this.receiptKey(principal, id, key) : undefined;
    const hash = receiptId ? createHash("sha256").update(JSON.stringify([
      spec.name, spec.instruction, spec.conversationId ?? null, spec.groupId ?? null,
      spec.handoffBotId ?? null, spec.startAtLocal, spec.timeZone, spec.cadence, spec.accounts,
    ])).digest("hex") : undefined;
    return this.db.transaction(() => {
      const rule = this.get(id);
      if (!rule) return undefined;
      if (receiptId && hash) {
        const prior = this.updateReceipts.get(receiptId);
        if (prior) return prior.hash === hash ? this.view(rule) : "conflict";
      }
      const timingChanged = spec.startAtLocal !== rule.startAtLocal
        || spec.timeZone !== rule.timeZone
        || spec.cadence !== rule.cadence;
      let nextDue = rule.nextDue;
      if (timingChanged) {
        const next = nextScheduledAt(spec, now);
        if (next === null) return "future";
        nextDue = next;
      }
      const catchUp = spec.cadence === "once" ? rule.catchUp : 0;
      this.db.prepare(`
        UPDATE schedules
        SET name = ?, conversation_id = ?, group_id = ?, handoff_bot_id = ?, instruction = ?,
            start_at_local = ?, time_zone = ?, cadence = ?, next_due = ?, catch_up = ?
        WHERE id = ?
      `).run(
        spec.name, spec.conversationId ?? null, spec.groupId ?? null, spec.handoffBotId ?? null,
        spec.instruction, spec.startAtLocal, spec.timeZone, spec.cadence, nextDue, catchUp, id,
      );
      if (spec.accounts) this.apps.replace(id, spec.accounts);
      const updated = this.view(this.get(id)!);
      if (receiptId && hash) this.rememberUpdate(receiptId, { hash, schedule: updated });
      return updated;
    });
  }

  wasDeleted(id: string, principal: Pick<Principal, "userId" | "appId">, key: string): boolean {
    return this.deleteReceipts.has(this.receiptKey(principal, id, key));
  }

  delete(id: string, principal?: Pick<Principal, "userId" | "appId">, key?: string): boolean {
    return this.db.transaction(() => {
      const rule = this.get(id);
      if (!rule) return false;
      this.db.prepare("DELETE FROM schedule_occurrences WHERE schedule_id = ?").run(id);
      const deleted = Number(this.db.prepare("DELETE FROM schedules WHERE id = ?").run(id).changes) > 0;
      if (deleted && principal && key !== undefined) this.rememberDelete(this.receiptKey(principal, id, key));
      return deleted;
    });
  }

  hasActiveRun(id: string): boolean {
    return !!this.db.get(`
      SELECT 1 FROM schedule_occurrences o JOIN runs r ON r.id = o.run_id WHERE o.schedule_id = ?
      AND r.state IN ('queued', 'running') LIMIT 1
    `, id);
  }

  findOccurrence(id: string, key: string): ScheduleOccurrence | undefined {
    return this.db.get(`SELECT ${occurrenceColumns} FROM schedule_occurrences WHERE schedule_id = ? AND occurrence_key = ?`, id, key);
  }

  recordOccurrence(id: string, key: string, date: number, mode: ScheduleOccurrence["mode"],
                   status: ScheduleOccurrence["status"], runId: string | null): ScheduleOccurrence {
    const entry = { id: randomUUID(), scheduledAt: new Date(date).toISOString(), mode, status, runId };
    this.db.prepare("INSERT INTO schedule_occurrences VALUES (?, ?, ?, ?, ?, ?, ?)")
      .run(entry.id, id, key, entry.scheduledAt, mode, status, runId);
    if (runId) this.apps.bind(id, runId);
    return entry;
  }

  recordMissed(rule: ScheduleRecord, firstDue: number, before: number): ScheduleOccurrence {
    const missed = recentMissedOccurrences(rule, firstDue, before);
    let newest: ScheduleOccurrence | undefined;
    for (const due of missed.reverse()) {
      newest = this.recordOccurrence(rule.id, `automatic:${due}`, due, "automatic", "missed", null);
    }
    return newest!;
  }

  history(id: string): ScheduleOccurrence[] {
    return this.db.all(`
      SELECT ${occurrenceColumns} FROM schedule_occurrences WHERE schedule_id = ? ORDER BY rowid DESC LIMIT ${historyLimit}
    `, id);
  }

  view({ id, name, botId, conversationId, groupId, handoffBotId, instruction, startAtLocal, timeZone, cadence, enabled, nextDue }: ScheduleRecord): Schedule {
    const readApps = this.apps.selected(id).map(a => a.toolkit);
    return { ...(readApps.length ? { readApps } : {}), id, name, botId, conversationId, groupId, handoffBotId, instruction, startAtLocal, timeZone, cadence,
      enabled: !!enabled, nextRunAt: nextDue === null ? null : new Date(nextDue).toISOString() };
  }
}
