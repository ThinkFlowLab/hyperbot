import type { ToolDefinition } from "@hyperbot/contracts";
import { resolveCredential, type CredentialVault, type ToolContext, type ToolScope } from "@hyperbot/core";
import type { RuntimeStore } from "@hyperbot/persistence";

export const loginTool = {
  name: "computer_browser_fill_secret", version: "1", effect: "write",
  description: "Ask the private owner to approve filling a login on their trusted HTTPS page. Use only a vault ID, never a secret. Omit approval metadata.",
  parameters: { type: "object", additionalProperties: false, required: ["tab_id", "expected_url", "name", "secret_id", "field"],
    properties: {
      tab_id: { type: "string", pattern: "^[a-f0-9]{32}$" },
      expected_url: { type: "string", maxLength: 2048, pattern: "^https://" },
      name: { type: "string", minLength: 1, maxLength: 200 },
      secret_id: { type: "string", pattern: "^[a-f0-9-]{36}$" },
      field: { enum: ["username", "password"] },
      approval: { type: "object", properties: { label: { type: "string" }, revision: { type: "string" } },
        required: ["label", "revision"], additionalProperties: false },
    } },
} satisfies ToolDefinition;

export function privateLogin(store: RuntimeStore, scope: ToolScope) {
  return scope.appId === null && !scope.groupId && !scope.hostExecution && !scope.triggerSource
    && !store.specialist(scope.runId) && !store.isTeamDraft(scope.runId) && store.access.isHuman(scope.userId)
    && store.ownsBot(scope.botId, scope.userId) && store.access.canUse(scope, "computers")
    && store.tools.enabled(scope.botId).has(loginTool.name);
}

type Args = Record<string, unknown>;

function target(args: Args, scope: ToolScope, signal: AbortSignal) {
  const { field, secret_id, expected_url, name, tab_id } = args;
  if ((field !== "username" && field !== "password") || typeof secret_id !== "string" || typeof name !== "string"
    || !name.trim() || typeof tab_id !== "string" || typeof expected_url !== "string") return;
  const url = URL.parse(expected_url);
  if (!url || url.protocol !== "https:" || url.username || url.password || url.href !== expected_url) return;
  return { field, secret_id, expected_url, name, tab_id, request: {
    principal: { userId: scope.userId, appId: scope.appId }, botId: scope.botId,
    capability: loginTool.name, origin: url.origin, signal,
  } } as const;
}

/** Never accept approval metadata from model input. The stored preview pins the exact grant. */
export function bindLogin(store: RuntimeStore, vault: CredentialVault, args: Args, scope: ToolScope) {
  try {
    const input = target(args, scope, new AbortController().signal);
    if (!input || "approval" in args || !privateLogin(store, scope)) return;
    const metadata = vault.previewLogin?.(input.secret_id, input.request, input.field);
    if (metadata?.label && metadata.revision) return { ...args, approval: { label: metadata.label, revision: metadata.revision } };
  } catch { /* Deny before creating a card. */ }
}

export async function dispatchLogin(store: RuntimeStore, vault: CredentialVault, args: Args, scope: ToolContext,
  send: (request: { name: string; tab_id: string; expected_url: string; origin: string; field: "username" | "password"; value: string },
    signal: AbortSignal) => Promise<boolean>) {
  const abort = new AbortController();
  const signal = AbortSignal.any([scope.signal, abort.signal]);
  let unsubscribe;
  try {
    const input = target(args, scope, signal);
    const approval = args.approval as { revision?: string; label?: string } | undefined;
    if (!input || !approval?.revision || !approval.label || !privateLogin(store, scope)) return false;
    const { request, secret_id, field, name, tab_id, expected_url } = input;
    const { origin } = request;
    const revision = approval.revision;
    function authorized() {
      const action = store.actions.get(scope.callId);
      return action?.status === "approved" && action.resolvedBy === scope.userId && action.runId === scope.runId
        && action.botId === scope.botId && action.toolName === loginTool.name && action.parameters.label === approval?.label
        && action.parameters.field === field && action.parameters.origin === origin && store.canExecute(scope.runId)
        && privateLogin(store, scope) && vault.previewLogin?.(secret_id, request, field).revision === revision;
    }
    unsubscribe = vault.onRevoke?.(id => { if (id === secret_id) abort.abort(); });
    if (!authorized()) return false;
    const secret = await resolveCredential(vault, secret_id, { ...request, login: { field, revision } });
    if (secret.revision !== revision || !authorized()) return false;
    return await send({ name, tab_id, expected_url, origin, field, value: secret.read() }, signal) === true && !signal.aborted;
  } catch { return false; }
  finally { unsubscribe?.(); }
}
