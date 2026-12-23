import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { vaultServices, type CredentialScope, type CredentialVault } from "@hyperbot/core";
import type { HyperbotPlugin } from "@hyperbot/runtime";

type Owner = CredentialScope["principal"];
type Entry = { label: string; kind: "login" | "authorization"; value: string; origin: string; botId: string | null;
  capability: string; username?: string; expiresAt?: string };
type Row = { id: string; revision: string; wrapped: Uint8Array; payload: Uint8Array; used: string | null };

function seal(key: Buffer, context: Buffer, data: Buffer) {
  const nonce = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, nonce).setAAD(context);
  const ciphertext = Buffer.concat([cipher.update(data), cipher.final()]);
  return Buffer.concat([nonce, cipher.getAuthTag(), ciphertext]);
}
function open(key: Buffer, context: Buffer, data: Uint8Array) {
  const cipher = createDecipheriv("aes-256-gcm", key, data.subarray(0, 12)).setAAD(context);
  cipher.setAuthTag(data.subarray(12, 28));
  return Buffer.concat([cipher.update(data.subarray(28)), cipher.final()]);
}
function scope(owner: Owner) { return JSON.stringify([owner.userId, owner.appId]); }
function aad(owner: Owner, row: Pick<Row, "id" | "revision">) {
  return Buffer.from(JSON.stringify(["hyperbot-vault-v1", scope(owner), row.id, row.revision]));
}
function deny(): never { throw new Error("Credential unavailable"); }

/** Host only. Pass a dedicated database and a canonical base64-encoded 32-byte key. */
export class LocalVault implements CredentialVault {
  #db: DatabaseSync;
  #key: Buffer;
  constructor(file: string, key: string) {
    if (!key || !/^[a-zA-Z0-9+/]{43}=$/.test(key) || Buffer.from(key, "base64").toString("base64") !== key) deny();
    this.#key = Buffer.from(key, "base64");
    this.#db = new DatabaseSync(file);
    this.#db.exec(`CREATE TABLE IF NOT EXISTS vault_v1(id TEXT PRIMARY KEY, owner TEXT NOT NULL, revision TEXT NOT NULL,
      wrapped BLOB NOT NULL, payload BLOB NOT NULL, used TEXT)`);
    try {
      const row = this.#db.prepare("SELECT * FROM vault_v1 LIMIT 1").get() as (Row & { owner: string }) | undefined;
      if (row) {
        const [userId, appId] = JSON.parse(row.owner);
        this.#entry({ userId, appId }, row);
      }
    } catch { this.close(); deny(); }
  }
  close() { this.#key.fill(0); this.#db.close(); }

  create(owner: Owner, input: Entry) {
    const { label, kind, value, origin, botId, capability, username, expiresAt } = input;
    if (typeof value !== "string" || typeof label !== "string" || typeof capability !== "string"
      || (botId !== null && (typeof botId !== "string" || !botId)) || (username !== undefined && typeof username !== "string")
      || !value || value.length > 8192 || !label || label.length > 100 || label.includes(value)
      || typeof origin !== "string" || !/^https:\/\//.test(origin) || URL.parse(origin)?.origin !== origin
      || !/^[\w.-]{1,128}$/.test(capability) || (expiresAt !== undefined && !(Date.parse(expiresAt) > Date.now()))
      || (kind === "login" ? !botId || capability !== "computer_browser_fill_secret"
        : kind !== "authorization" || !capability.startsWith("mcp.") || /[\r\n]/.test(value))) deny();
    const id = randomUUID(), revision = randomUUID(), updatedAt = new Date().toISOString();
    const context = aad(owner, { id, revision }), key = randomBytes(32);
    try {
      const wrapped = seal(this.#key, context, key);
      const payload = seal(key, context, Buffer.from(JSON.stringify({ label, kind, value, origin, botId, capability, username, expiresAt, updatedAt })));
      this.#db.prepare("INSERT INTO vault_v1 VALUES (?,?,?,?,?,NULL)").run(id, scope(owner), revision, wrapped, payload);
      return { id, revision };
    } finally { key.fill(0); }
  }

  #entry(owner: Owner, row: Row): Entry & { updatedAt: string } {
    let key;
    try {
      const context = aad(owner, row);
      key = open(this.#key, context, row.wrapped);
      return JSON.parse(open(key, context, row.payload).toString());
    } catch { return deny(); }
    finally { key?.fill(0); }
  }

  async listMetadata(owner: Owner) {
    const rows = this.#db.prepare("SELECT * FROM vault_v1 WHERE owner=?").all(scope(owner)) as Row[];
    return rows.map(row => {
      const { label, kind, updatedAt, capability } = this.#entry(owner, row);
      return { id: row.id, revision: row.revision, label, kind, updatedAt, lastUsedAt: row.used, boundCapabilities: [capability] };
    });
  }

  async resolve(id: string, request: CredentialScope) {
    if (request.signal.aborted) deny();
    const row = this.#db.prepare("SELECT * FROM vault_v1 WHERE id=? AND owner=?").get(id, scope(request.principal)) as Row | undefined;
    if (!row) deny();
    const entry = this.#entry(request.principal, row);
    if (entry.botId !== request.botId || entry.capability !== request.capability || entry.origin !== request.origin
      || (entry.expiresAt !== undefined && !(Date.parse(entry.expiresAt) > Date.now()))) deny();
    if (!this.#db.prepare("UPDATE vault_v1 SET used=? WHERE id=? AND revision=?")
      .run(new Date().toISOString(), id, row.revision).changes) deny();
    return { value: entry.value, revision: row.revision, expiresAt: entry.expiresAt };
  }

  delete(owner: Owner, id: string, revision: string) {
    if (!this.#db.prepare("DELETE FROM vault_v1 WHERE id=? AND revision=? AND owner=?").run(id, revision, scope(owner)).changes) deny();
  }
}

export function vaultPlugin(file: string, key: string): HyperbotPlugin {
  return { id: "local-vault", version: "1", provides: [vaultServices.secrets], activate(host) {
    const vault = new LocalVault(file, key);
    host.onDispose(() => vault.close());
    host.provide(vaultServices.secrets, vault);
  } };
}
