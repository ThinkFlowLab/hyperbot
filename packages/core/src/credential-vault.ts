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
}>;

/** Host memory only. Never serialize a resolution or send it to an agent. */
export interface CredentialResolution {
  value: string;
  revision: string;
  expiresAt?: string;
}

export interface CredentialVault {
  onRevoke?(listener: (ref: string) => void): () => void;
  listMetadata(principal: Readonly<ApplicationSubject>): Promise<readonly CredentialMetadata[]>;
  resolve(ref: string, scope: CredentialScope): Promise<CredentialResolution>;
  redactValues?(refs: readonly string[], scope: CredentialScope): Promise<readonly string[]>;
}

export const vaultServices = Object.freeze({ secrets: pluginService<CredentialVault>("credential-vault") });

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
