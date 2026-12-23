import type { FastifyInstance } from "fastify";
import type { VaultInput, VaultMetadata, VaultRevision } from "@hyperbot/contracts";
import type { VaultAdministration } from "@hyperbot/core";
import type { RuntimeStore } from "@hyperbot/persistence";
import { field, isObject, issue } from "./http.js";

// Project responses explicitly, including for third-party administration providers.
function receipt({ id, revision }: VaultRevision) { return { id, revision }; }
function metadata(entry: VaultMetadata): VaultMetadata {
  const { label, kind, botId, origin, boundCapabilities, updatedAt, lastUsedAt, expiresAt } = entry;
  return { ...receipt(entry), label, kind, botId, origin, boundCapabilities, updatedAt, lastUsedAt, expiresAt };
}

export function registerVaultApi(app: FastifyInstance, store: RuntimeStore, vault: VaultAdministration) {
  app.register(async router => {
    router.addHook("onRequest", async ({ principal }, reply) => {
      if (principal.appId !== null || !store.access.isHuman(principal.userId)) return issue(reply, 403, "owner_required");
    });
    router.setErrorHandler((_error, _request, reply) => issue(reply, 400, "invalid_credential_request"));
    router.get("/entries", async ({ principal }, reply) => {
      try { return (await vault.listMetadata(principal)).map(metadata); }
      catch { return issue(reply, 503, "vault_unavailable"); }
    });
    router.post<{ Body: VaultInput }>("/entries", { bodyLimit: 16384 }, async ({ principal, body }, reply) => {
      if (!isObject(body) || (body.botId !== null && (typeof body.botId !== "string" || !store.ownsBot(body.botId, principal.userId)))) {
        return issue(reply, 400, "invalid_credential_request");
      }
      const { label, kind, value, origin, username, capability, botId, expiresAt } = body;
      try { return receipt(vault.create(principal, { label, kind, value, origin, username, capability, botId, expiresAt })); }
      catch { return issue(reply, 400, "invalid_credential_request"); }
    });
    type Entry = { Params: { id: string } };
    router.post<Entry>("/entries/:id/rotate", { bodyLimit: 16384 }, async ({ principal, params, body }, reply) => {
      const revision = field(body, "revision", 128);
      if (!revision || !isObject(body) || typeof body.value !== "string") return issue(reply, 400, "invalid_credential_request");
      try { return receipt(vault.rotate(principal, { id: params.id, revision }, body.value)); }
      catch { return issue(reply, 409, "credential_unavailable"); }
    });
    router.post<Entry>("/entries/:id/bind", async ({ principal, params, body }, reply) => {
      const revision = field(body, "revision", 128), botId = field(body, "botId", 128);
      if (!revision || !botId || !store.ownsBot(botId, principal.userId)) return issue(reply, 400, "invalid_credential_request");
      try { return receipt(vault.bind(principal, { id: params.id, revision }, botId)); }
      catch { return issue(reply, 409, "credential_unavailable"); }
    });
    router.delete<Entry>("/entries/:id", async ({ principal, params, headers }, reply) => {
      const revision = field(headers, "x-vault-revision", 128);
      if (!revision) return issue(reply, 400, "invalid_credential_request");
      try { vault.delete(principal, params.id, revision); }
      catch { return issue(reply, 409, "credential_unavailable"); }
      return reply.code(204).send();
    });
  }, { prefix: "/v1/vault" });
}
