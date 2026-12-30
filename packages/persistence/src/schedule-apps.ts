import { randomUUID } from "node:crypto";
import type { ToolScope } from "@hyperbot/core";
import type { Sqlite } from "./database.js";

type Owner = Pick<ToolScope, "userId" | "appId" | "botId" | "conversationId" | "groupId">;
export type ScheduleAccount = { toolkit: string; connectionId: string };

export class ScheduleApps {
  constructor(private db: Sqlite) {}
  resolve?: (scope: Owner, toolkit: string) => string | undefined;

  selected(id: string): ScheduleAccount[] {
    return this.db.all("SELECT toolkit, connection_id AS connectionId FROM schedule_apps WHERE schedule_id=? ORDER BY rowid", id);
  }

  // Resolve unique active accounts only at explicit approval. A reconnect must
  // never silently transfer a schedule to a different mailbox.
  validate(scope: Owner, names: unknown): ScheduleAccount[] | undefined {
    if (!Array.isArray(names) || names.length > 16 || new Set(names).size !== names.length) return;
    const result: ScheduleAccount[] = [];
    for (const toolkit of names) {
      if (!scope.conversationId || scope.groupId || typeof toolkit !== "string" || !/^[a-z0-9][a-z0-9_-]{0,52}$/.test(toolkit)) return;
      const connectionId = this.resolve?.(scope, toolkit);
      if (!connectionId) return;
      result.push({ toolkit, connectionId });
    }
    return result;
  }

  available(rule: Owner & { id: string }) {
    return this.selected(rule.id).every(a => this.resolve?.(rule, a.toolkit) === a.connectionId);
  }

  replace(id: string, accounts: ScheduleAccount[]) {
    // Revocation cascades to pending runs. Later additions never expand an
    // already queued run, including a retry with the original occurrence key.
    const prior = this.selected(id);
    for (const old of prior) {
      if (!accounts.some(a => a.connectionId === old.connectionId)) {
        this.db.prepare("DELETE FROM schedule_apps WHERE schedule_id=? AND toolkit=?").run(id, old.toolkit);
      }
    }
    for (const { toolkit, connectionId } of accounts) {
      if (prior.some(a => a.connectionId === connectionId)) continue;
      this.db.prepare("INSERT INTO schedule_apps VALUES (?,?,?,?)").run(randomUUID(), id, toolkit, connectionId);
    }
  }

  bind(id: string, runId: string) {
    this.db.prepare("INSERT INTO schedule_run_apps SELECT ?,id FROM schedule_apps WHERE schedule_id=?").run(runId, id);
  }

  allows(scope: ToolScope, connectionId: string) {
    return !!this.db.get(`SELECT 1 FROM schedule_run_apps r JOIN schedule_apps a ON a.id=r.grant_id
      JOIN schedules s ON s.id=a.schedule_id WHERE r.run_id=? AND a.connection_id=? AND s.owner_id=?
      AND s.application_id IS ? AND s.bot_id=? AND s.conversation_id=? AND s.group_id IS NULL`,
    scope.runId, connectionId, scope.userId, scope.appId, scope.botId, scope.conversationId ?? null);
  }
}
