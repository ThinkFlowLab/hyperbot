import { createHash, randomBytes } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import type { ChannelPairing } from "@hyperbot/core";
import type { HyperbotClient } from "@hyperbot/sdk";
import { formatTelegramPrompt, type Delivery, type Update } from "./index.js";

type Pair = ChannelPairing & { client: HyperbotClient };
type Callback = { run: string; action: string; attempt: number; kind: string };
type Publish = (delivery: Delivery, signal: AbortSignal) => Promise<void>;
const key = (...parts: string[]) => createHash("sha256").update(JSON.stringify(parts)).digest("hex");

/** One private Telegram conversation. Persist IDs and receipts, never task text or credentials. */
export class Link {
  readonly #scope: string;
  readonly #abort = new AbortController();
  readonly #db: DatabaseSync;
  constructor(file: string, private pair: Pair, private publish: Publish) {
    if (pair.sendAsUser || !pair.id || !pair.userId || !pair.botId || !pair.conversationId || !/^[1-9]\d+$/.test(pair.peer)) {
      throw new Error("Invalid private Telegram pairing");
    }
    this.pair = { ...pair };
    this.#scope = key(pair.id, pair.peer, pair.userId, pair.botId, pair.conversationId);
    this.#db = new DatabaseSync(file);
    this.#db.exec(`
      CREATE TABLE IF NOT EXISTS revoked(id TEXT PRIMARY KEY);
      CREATE TABLE IF NOT EXISTS incoming(id TEXT PRIMARY KEY, scope TEXT NOT NULL, run TEXT);
      CREATE TABLE IF NOT EXISTS sent(id TEXT PRIMARY KEY);
      CREATE TABLE IF NOT EXISTS prompts(id TEXT PRIMARY KEY, scope TEXT NOT NULL, token TEXT UNIQUE,
        run TEXT NOT NULL, action TEXT NOT NULL, attempt INTEGER NOT NULL, kind TEXT NOT NULL);`);
  }

  stop() { this.#abort.abort(); }
  close() { this.stop(); this.#db.close(); }
  revoke(id: string) {
    if (this.pair.id !== id) return;
    this.#abort.abort();
    this.#db.prepare("INSERT OR IGNORE INTO revoked VALUES(?)").run(id);
  }

  private active() {
    return !this.#abort.signal.aborted && !this.#db.prepare("SELECT 1 FROM revoked WHERE id=?").get(this.pair.id);
  }

  private async owner() {
    if (!this.active()) return false;
    const user = await this.pair.client.currentUser(this.#abort.signal);
    return this.active() && user.id === this.pair.userId && user.kind !== "service";
  }

  async accept(update: Update) {
    const { client, peer, receive, botId, conversationId } = this.pair;
    if (!receive || update.peer !== peer || !await this.owner() || !this.active()) return "rejected" as const;
    const id = key(this.#scope, update.id);
    if (this.#db.prepare("SELECT 1 FROM incoming WHERE id=?").get(id)) return "duplicate" as const;
    let run: string | null = null;
    let instantReply: string | null = null;
    if ("text" in update) {
      if (typeof client.postMessage === "function") {
        const dispatch = await client.postMessage(conversationId, { input: update.text, steerIfActive: true }, id, this.#abort.signal);
        if (dispatch.reply?.text) {
          instantReply = dispatch.reply.text;
        } else if (dispatch.runs.length > 0 && !["succeeded", "failed", "cancelled", "interrupted"].includes(dispatch.runs[0]!.state)) {
          run = dispatch.runs[0]!.id;
        }
      } else {
        run = (await client.createRun(botId, update.text, id, conversationId, this.#abort.signal)).id;
      }
    } else if (update.decision === "choose") {
      const row = this.#db.prepare("SELECT * FROM prompts WHERE token=? AND scope=?").get(update.token, this.#scope) as Callback | undefined;
      if (!row || row.kind !== "clarification") return "rejected" as const;
      const actions = await client.listActions(row.run, this.#abort.signal);
      const pending = actions.find((a) => a.id === row.action && a.status === "pending");
      const options = Array.isArray(pending?.parameters.options)
        ? pending.parameters.options.filter((item): item is string => typeof item === "string" && item.trim().length > 0)
        : [];
      const chosen = options[update.choice];
      if (!chosen) return "rejected" as const;
      await client.resolveAction(row.action, { decision: "answer", text: chosen, expectedAttempt: row.attempt }, this.#abort.signal);
    } else {
      const row = this.#db.prepare("SELECT * FROM prompts WHERE token=? AND scope=?").get(update.token, this.#scope) as Callback | undefined;
      if (!row || (row.kind === "clarification") !== (update.decision === "answer")) return "rejected" as const;
      const resolution = update.decision === "answer" ? { decision: update.decision, text: update.answer! } : { decision: update.decision };
      await client.resolveAction(row.action, { ...resolution, expectedAttempt: row.attempt }, this.#abort.signal);
    }
    this.#abort.signal.throwIfAborted();
    if (instantReply) await this.once(key(id, "instant"), async () => ({ text: instantReply }));
    this.#db.prepare("INSERT OR IGNORE INTO incoming VALUES(?,?,?)").run(id, this.#scope, run);
    return "accepted" as const;
  }

  private async once(id: string, delivery: () => Promise<Delivery>) {
    if (this.#db.prepare("SELECT 1 FROM sent WHERE id=?").get(id)) return;
    const body = await delivery();
    if (!this.active()) throw new Error("Pairing revoked");
    await this.publish(body, this.#abort.signal);
    this.#abort.signal.throwIfAborted();
    this.#db.prepare("INSERT OR IGNORE INTO sent VALUES(?)").run(id);
  }

  async flush() {
    if (!await this.owner() || !this.active()) return;
    const { client, botId, conversationId } = this.pair;
    const rows = this.#db.prepare("SELECT id,run FROM incoming WHERE scope=? AND run IS NOT NULL").all(this.#scope);
    let failure;
    for (const { id, run } of rows) try {
      if (!this.active()) return;
      const task = await client.getRun(String(run), this.#abort.signal);
      this.#abort.signal.throwIfAborted();
      if (task.botId !== botId || task.conversationId !== conversationId || task.groupId) continue;
      const attempt = task.attempt ?? 0;
      if (task.state === "waiting_user") {
        for (const action of await client.listActions(task.id, this.#abort.signal)) {
          this.#abort.signal.throwIfAborted();
          if (action.runId !== task.id || action.status !== "pending" || action.kind === "takeover"
            || action.toolName === "computer_browser_fill_secret") continue;
          const prompt = key(String(id), action.id, String(attempt));
          const rawLength = action.toolName.length + JSON.stringify(action.parameters).length;
          if (rawLength > 3800 || ["request_connector", "request_gmail_search"].includes(action.toolName)) {
            await this.once(prompt, async () => ({ text: "Open Hyperbot to review this request in the paired conversation." }));
            continue;
          }
          this.#db.prepare("INSERT OR IGNORE INTO prompts VALUES(?,?,?,?,?,?,?)")
            .run(prompt, this.#scope, randomBytes(16).toString("hex"), task.id, action.id, attempt, action.kind);
          const token = String(this.#db.prepare("SELECT token FROM prompts WHERE id=?").get(prompt)!.token);
          const formatted = formatTelegramPrompt(action, token);
          if ("text" in formatted && formatted.text.length > 3800) {
            await this.once(prompt, async () => ({ text: "Open Hyperbot to review this request in the paired conversation." }));
            continue;
          }
          await this.once(prompt, async () => formatted);
        }
      }
      if (!["succeeded", "failed", "cancelled", "interrupted"].includes(task.state)) {
        const opening = task.outputPreview?.trim();
        if (opening && opening.length <= 220 && !opening.includes("\n")) {
          await this.once(key(String(id), "opening"), async () => ({ text: opening }));
        }
        const pending = (task.progressUpdates ?? []).filter(
          (u) => !this.#db.prepare("SELECT 1 FROM sent WHERE id=?").get(key(String(id), "progress", String(u.sequence))),
        );
        if (pending.length) {
          const text = pending.map((u) => `• ${u.text}`).join("\n").slice(0, 3800);
          if (!this.active()) throw new Error("Pairing revoked");
          await this.publish({ text }, this.#abort.signal);
          this.#abort.signal.throwIfAborted();
          const mark = this.#db.prepare("INSERT OR IGNORE INTO sent VALUES(?)");
          for (const u of pending) mark.run(key(String(id), "progress", String(u.sequence)));
        }
        continue;
      }
      const output = task.state === "succeeded" && task.output ? task.output : "Task " + task.state + ".";
      const parts = output.match(/[\s\S]{1,2000}/gu)!;
      for (const [i, text] of parts.entries()) await this.once(key(String(id), "text", String(i)), async () => ({ text }));
      if (task.state === "succeeded") {
        for (const artifact of await client.listArtifacts(task.id, this.#abort.signal)) {
          this.#abort.signal.throwIfAborted();
          if (artifact.runId !== task.id || artifact.groupId) continue;
          await this.once(key(String(id), "file", artifact.id), async () =>
            ({ name: artifact.name, file: await (await client.downloadArtifact(artifact.id, this.#abort.signal)).blob() }));
        }
      }
      this.#abort.signal.throwIfAborted();
      this.#db.prepare("UPDATE incoming SET run=NULL WHERE id=?").run(id);
    } catch (error) {
      this.#abort.signal.throwIfAborted();
      failure ??= error;
    }
    if (failure) throw failure;
  }
}
