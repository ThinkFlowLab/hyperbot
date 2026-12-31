import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import test from "node:test";
import { ActionInbox } from "../../packages/persistence/dist/action-inbox.js";
import { LocalVault } from "../../packages/vault/dist/index.js";
import { bindLogin, dispatchLogin, loginTool } from "../../packages/execution/dist/desktop-login.js";
import { testDirectory } from "../support/process.mjs";

test("login authorization rejects fabricated approvals, stale grants and non-private runs", async t => {
  const file = (await testDirectory(t, "hb-login-")) + "/vault.sqlite";
  const vault = new LocalVault(file, randomBytes(32).toString("base64"));
  t.after(() => vault.close());
  const principal = { userId: "owner", appId: null };
  const entry = { label: "Example", value: "private-fixture", botId: "bot", origin: "https://example.test",
    kind: "login", username: "test-user", capability: loginTool.name };
  const ref = vault.create(principal, entry);
  const scope = { ...principal, botId: "bot", callId: "call", runId: "run", signal: new AbortController().signal };
  const actions = new ActionInbox({ get: () => ({ ...scope, status: "approved", resolvedBy: "owner",
    resolvedAt: new Date().toISOString(), expiresAt: Date.now() + 10000, toolName: loginTool.name,
    parameters: JSON.stringify(bound) }) });
  const store = { ownsBot: () => true, specialist: () => undefined, isTeamDraft: () => false,
    canExecute: () => true, actions, tools: { enabled: () => new Set([loginTool.name]) },
    access: { isHuman: () => true, canUse: () => true } };
  const args = { expected_url: entry.origin + "/login", tab_id: "a".repeat(32), name: "Key", field: "password", secret_id: ref.id };
  const bound = bindLogin(store, vault, args, scope);
  assert.deepEqual(bound.approval, { label: entry.label, revision: ref.revision });
  const action = actions.get(scope.callId);
  assert.deepEqual(action.parameters, { field: "password", label: entry.label, origin: entry.origin });
  assert.equal(bindLogin(store, vault, bound, scope), undefined);
  for (const expected_url of ["http://example.test/", "https://example.test.evil/", "https://user@example.test/"]) {
    assert.equal(bindLogin(store, vault, { ...args, expected_url }, scope), undefined);
  }
  let calls = 0;
  const send = async () => { calls++; return true; };
  for (const change of [{ appId: "app" }, { groupId: "group" }, { hostExecution: {} }, { triggerSource: {} },
    { userId: "stranger" }, { signal: AbortSignal.abort() }]) {
    assert.equal(await dispatchLogin(store, vault, bound, { ...scope, ...change }, send), false);
  }
  for (const change of [{ ownsBot: () => false }, { specialist: () => ({}) }, { isTeamDraft: () => true },
    { canExecute: () => false }, { tools: { enabled: () => new Set() } }]) {
    assert.equal(await dispatchLogin({ ...store, ...change }, vault, bound, scope, send), false);
  }
  for (const change of [{ status: "denied" }, { resolvedBy: null }, { resolvedBy: "other" }, { parameters: {} }]) {
    assert.equal(await dispatchLogin({ ...store, actions: { get: () => ({ ...action, ...change }) } }, vault, bound, scope, send), false);
  }
  assert.equal(calls, 0);
  assert.equal((await vault.listMetadata(principal))[0].lastUsedAt, null);
  assert(await dispatchLogin(store, vault, bound, scope, send));
  assert.equal(calls, 1);
  assert.equal(await dispatchLogin(store, vault, bound, scope, async request => { throw Error(request.value); }), false);
  vault.rotate(principal, ref, "replacement");
  assert.equal(await dispatchLogin(store, vault, bound, scope, send), false);
  assert.equal(calls, 1);
});
