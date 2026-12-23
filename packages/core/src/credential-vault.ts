import type { VaultInput, VaultMetadata, VaultRevision } from "@hyperbot/contracts";
import { pluginService } from "@hyperbot/runtime";
import type { ApplicationSubject } from "./server-extension.js";
import { secretRedactor } from "./redact.js";

export interface CredentialMetadata {
  id: string;
  label: string;
  kind: "authorization" | "login";
  boundCapabilities: readonly string[];
  updatedAt: string;
  lastUsedAt: string | null;
}

export type CredentialScope = Readonly<{
  principal: Readonly<ApplicationSubject>;
  botId: string | null;
  capability: string;
  origin: string;
  signal: AbortSignal;
  login?: { field: "username" | "password"; revision: string };
}>;

/** Host memory only. Never serialize a resolution or send it to an agent. */
export interface CredentialResolution {
  value: string;
  revision: string;
  expiresAt?: string;
}

export interface CredentialVault {
  /** Verify an exact grant synchronously when preparing an approval. Never marks a credential used. */
  previewLogin?(ref: string, scope: CredentialScope, field: "username" | "password"): { label: string; revision: string };
  onRevoke?(listener: (ref: string) => void): () => void;
  listMetadata(principal: Readonly<ApplicationSubject>): Promise<readonly CredentialMetadata[]>;
  resolve(ref: string, scope: CredentialScope): Promise<CredentialResolution>;
  redactValues?(refs: readonly string[], scope: CredentialScope): Promise<readonly string[]>;
}

export interface VaultAdministration {
  listMetadata(owner: ApplicationSubject): Promise<readonly VaultMetadata[]>;
  create(owner: ApplicationSubject, entry: VaultInput): VaultRevision;
  rotate(owner: ApplicationSubject, ref: VaultRevision, value: string): VaultRevision;
  bind(owner: ApplicationSubject, ref: VaultRevision, botId: string): VaultRevision;
  delete(owner: ApplicationSubject, id: string, revision: string): void;
}
export const vaultServices = Object.freeze({
  secrets: pluginService<CredentialVault>("credential-vault"),
  admin: pluginService<VaultAdministration>("vault-administration"),
});

/** Register the exact value used, even if a key rotates before the upstream replies. */
export async function resolveCredential(vault: CredentialVault, ref: string, scope: CredentialScope) {
  try {
    scope.signal.throwIfAborted();
    const { value, revision, expiresAt } = await vault.resolve(ref, scope);
    function read() {
      if (scope.signal.aborted || typeof value !== "string" || !value || !revision
        || (expiresAt !== undefined && !(Date.parse(expiresAt) > Date.now()))) throw new Error("Credential unavailable");
      return value;
    }
    read();
    const aliases = await vault.redactValues?.([ref], scope) ?? [];
    return { revision, expiresAt, read, redact: secretRedactor([read(), ...aliases]) };
  } catch {
    throw new Error("Credential unavailable");
  }
}
