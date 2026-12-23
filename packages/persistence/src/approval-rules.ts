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
