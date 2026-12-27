import { randomUUID } from "node:crypto";
import type { Sqlite } from "./database.js";

type Subject = { botId: string; userId: string; appId: string | null };
type Mode = "manual" | "auto_review";
type Rule = { id: string; tool: string; effect: "ask_first" | "never_ask"; fingerprint: string };

// The fingerprint binds an exact host-approved plan. Never store raw tool arguments or paths here.
export class ApprovalRules {
  constructor(private db: Sqlite, private owns: (bot: string, user: string) => boolean) {}

  private key({ botId, userId, appId }: Subject): [string, string, string] {
    if (!this.owns(botId, userId) || appId === "") throw new Error("Invalid approval owner");
    return [botId, userId, appId ?? ""];
  }

  ownerAutoApproval(scope: Subject): boolean {
    return !!this.db.get("SELECT 1 FROM owner_auto_approvals WHERE bot_id=? AND user_id=? AND app=?", ...this.key(scope));
  }

  setOwnerAutoApproval(scope: Subject, enabled: boolean) {
    const key = this.key(scope);
    if (!enabled) {
      this.db.prepare("DELETE FROM owner_auto_approvals WHERE bot_id=? AND user_id=? AND app=?").run(...key);
      return;
    }
    // A replayed PUT must not move the boundary. Re-enabling starts at the next message.
    this.db.prepare(`INSERT INTO owner_auto_approvals (bot_id,user_id,app,after_sequence)
      VALUES (?,?,?,(SELECT COALESCE(MAX(sequence),0) FROM messages))
      ON CONFLICT(bot_id,user_id,app) DO NOTHING`).run(...key);
  }

  // Group replies can use a different execution identity. Check the original human message too.
  coversOwnerMessage(scope: Subject, runId: string): boolean {
    return !!this.db.get(`SELECT 1 FROM runs r JOIN messages m
      ON m.id=r.origin_message_id AND m.conversation_id=r.conversation_id
      JOIN owner_auto_approvals a ON a.bot_id=r.bot_id AND a.user_id=r.owner_id
        AND a.app=COALESCE(r.application_id,'') AND m.sequence>a.after_sequence
      WHERE a.bot_id=? AND a.user_id=? AND a.app=? AND r.id=? AND r.parent_run_id IS NULL
        AND r.trigger_source IS NULL AND r.origin_connection_id IS NULL
        AND m.author_kind='user' AND m.author_id=a.user_id AND m.source='chat'`, ...this.key(scope), runId);
  }

  read(scope: Subject) {
    const key = this.key(scope);
    const setting = this.db.get<{ mode: Mode }>("SELECT mode FROM approval_modes WHERE bot_id=? AND user_id=? AND app=?", ...key);
    const rules = this.db.all<Rule>(`SELECT id, tool, effect, fingerprint FROM approval_rules
      WHERE bot_id=? AND user_id=? AND app=? ORDER BY rowid`, ...key);
    return { mode: setting?.mode, rules: rules.map(rule => ({ ...rule })) };
  }

  setMode(scope: Subject, mode: Mode) {
    this.db.prepare("INSERT OR REPLACE INTO approval_modes VALUES (?,?,?,?)").run(...this.key(scope), mode);
  }

  add(scope: Subject, { tool, fingerprint, effect }: Omit<Rule, "id">) {
    if (!/^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/.test(tool) || !/^[0-9a-f]{64}$/.test(fingerprint)) throw new Error("Invalid approval rule");
    return this.db.transaction(() => {
      const current = this.read(scope).rules;
      const duplicate = current.find(r => r.tool === tool && r.effect === effect && r.fingerprint === fingerprint);
      if (duplicate) return duplicate;
      if (current.length >= 64) throw new Error("Approval rule limit");
      const id = randomUUID();
      this.db.prepare("INSERT INTO approval_rules VALUES (?,?,?,?,?,?,?)")
        .run(id, ...this.key(scope), tool, fingerprint, effect);
      return { id, tool, fingerprint, effect };
    });
  }

  remove(scope: Subject, id: string) {
    return this.db.transaction(() => {
      const rule = this.read(scope).rules.find(item => item.id === id);
      if (!rule) return false;
      this.db.prepare("DELETE FROM approval_rules WHERE id=? AND bot_id=? AND user_id=? AND app=?").run(id, ...this.key(scope));
      if (rule.effect === "never_ask") this.setMode(scope, "manual");
      return true;
    });
  }
}
