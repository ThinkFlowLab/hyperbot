import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { vaultServices } from "../../packages/core/dist/index.js";
import { activatePlugins } from "../../packages/runtime/dist/index.js";
import { LocalVault, vaultPlugin } from "../../packages/vault/dist/index.js";
import { testDirectory } from "../support/process.mjs";

test("the optional encrypted store binds a revision to the owner, application, origin and exact grant", async t => {
  const file = (await testDirectory(t, "hb-vault-")) + "/vault.sqlite";
  const key = randomBytes(32).toString("base64"), owner = { userId: "owner", appId: "app" };
  const entry = { label: "Example", value: "private-fixture", botId: "bot", origin: "https://example.test",
    kind: "login", username: "hidden-user", capability: "computer_browser_fill_secret" };
  const scope = { principal: owner, botId: entry.botId, origin: entry.origin, capability: entry.capability, signal: new AbortController().signal };
  assert.throws(() => new LocalVault(file, ""), /unavailable/);
  const local = new LocalVault(file, key);
  assert.throws(() => local.create(owner, { ...entry, origin: "https://example.test/path" }));
  const { id, revision } = local.create(owner, entry);
  assert.throws(() => local.delete(owner, id, "old"));
  local.close();
  assert.doesNotMatch((await readFile(file)).toString(), /private-fixture|hidden-user/);
  assert.throws(() => new LocalVault(file, randomBytes(32).toString("base64")), /unavailable/);
  const host = await activatePlugins([vaultPlugin(file, key)]);
  const vault = host.require(vaultServices.secrets);
  assert.equal((await vault.resolve(id, scope)).value, entry.value);
  assert.doesNotMatch(JSON.stringify(await vault.listMetadata(owner)), /private-fixture|hidden-user/);
  for (const change of [{ principal: { ...owner, appId: null } }, { principal: { ...owner, userId: "other" } },
    { botId: null }, { origin: "https://other.test" }, { capability: "mcp.example" }, { signal: AbortSignal.abort() }]) {
    await assert.rejects(vault.resolve(id, { ...scope, ...change }), /unavailable/);
  }
  const db = new DatabaseSync(file);
  db.exec("UPDATE vault_v1 SET payload=zeroblob(55)");
  db.close();
  await assert.rejects(vault.resolve(id, scope), /unavailable/);
  vault.delete(owner, id, revision);
  assert.deepEqual(await vault.listMetadata(owner), []);
  await host.close();
});

test("host administration rotates and moves an exact grant with optimistic concurrency", async t => {
  const file = (await testDirectory(t, "hb-revisions-")) + "/vault.sqlite";
  const host = await activatePlugins([vaultPlugin(file, randomBytes(32).toString("base64"))]);
  t.after(() => host.close());
  const admin = host.require(vaultServices.admin);
  const vault = host.require(vaultServices.secrets);
  const principal = { userId: "owner", appId: null };
  const entry = { label: "service", kind: "authorization", origin: "https://api.example.test",
    value: "Bearer initial-value", capability: "mcp.service", botId: null };
  const revoked = [];
  vault.onRevoke(() => { throw new Error("listener failure"); });
  const unsubscribe = vault.onRevoke(id => revoked.push(id));
  const ref = admin.create(principal, entry);
  const { origin, capability } = entry;
  const scope = { principal, origin, capability, botId: null, signal: new AbortController().signal };
  assert.equal(admin.resolve, undefined);
  assert.equal((await vault.resolve(ref.id, scope)).value, entry.value);
  assert.throws(() => admin.rotate({ ...principal, appId: "app" }, ref, "invalid"));
  assert.throws(() => admin.rotate(principal, ref, "invalid\nheader"));
  const next = admin.rotate(principal, ref, "Bearer replacement-value");
  assert.notEqual(next.revision, ref.revision);
  assert.equal((await vault.resolve(ref.id, scope)).value, "Bearer replacement-value");
  assert.throws(() => admin.rotate(principal, ref, "stale"));
  assert.throws(() => admin.bind(principal, ref, "bot"));
  assert.deepEqual(revoked, []);
  const bound = admin.bind(principal, next, "bot");
  assert.deepEqual(revoked, [ref.id]);
  await assert.rejects(vault.resolve(ref.id, scope));
  assert.equal((await vault.resolve(ref.id, { ...scope, botId: "bot" })).revision, bound.revision);
  assert.throws(() => admin.delete(principal, ref.id, next.revision));
  assert.doesNotMatch(JSON.stringify(await admin.listMetadata(principal)), /initial-value|replacement-value/);
  assert.doesNotMatch((await readFile(file)).toString(), /initial-value|replacement-value/);
  admin.delete(principal, bound.id, bound.revision);
  assert.deepEqual(revoked, [ref.id, ref.id]);
  unsubscribe();
  await assert.rejects(vault.resolve(ref.id, { ...scope, botId: "bot" }));
});

test("the launcher does not inherit the vault key into a Worker or reference app", async t => {
  const { writeFile } = await import("node:fs/promises");
  const { launch } = await import("../../apps/server/dist/child-services.js");
  const file = (await testDirectory(t, "hb-child-")) + "/check.mjs";
  await writeFile(file, "process.exit(process.env.HYPERBOT_VAULT_KEY ? 5 : 0)");
  const original = process.env.HYPERBOT_VAULT_KEY;
  try {
    process.env.HYPERBOT_VAULT_KEY = randomBytes(32).toString("base64");
    assert.equal(await launch(process.execPath, file, {}).exited, 0);
    const plugin = vaultPlugin(":memory:");
    assert.equal(process.env.HYPERBOT_VAULT_KEY, undefined);
    const host = await activatePlugins([plugin]);
    await host.close();
  } finally {
    if (original === undefined) delete process.env.HYPERBOT_VAULT_KEY;
    else process.env.HYPERBOT_VAULT_KEY = original;
  }
});

test("login previews reveal only approval metadata and fail closed across revisions and field kinds", async t => {
  const file = (await testDirectory(t, "hb-login-")) + "/vault.sqlite";
  const vault = new LocalVault(file, randomBytes(32).toString("base64"));
  t.after(() => vault.close());
  const principal = { userId: "owner", appId: null };
  const entry = { label: "Example", value: "private-fixture", botId: "bot", origin: "https://example.test",
    kind: "login", username: "test-user", capability: "computer_browser_fill_secret" };
  const request = { principal, botId: entry.botId, origin: entry.origin, capability: entry.capability, signal: new AbortController().signal };
  const ref = vault.create(principal, entry);
  const preview = (changes = {}, field = "password") => vault.previewLogin(ref.id, { ...request, ...changes }, field);
  assert.deepEqual(preview(), { label: entry.label, revision: ref.revision });
  assert.equal((await vault.listMetadata(principal))[0].lastUsedAt, null);
  for (const change of [{ principal: { ...principal, appId: "app" } }, { botId: "other" },
    { origin: entry.origin + ".other" }, { signal: AbortSignal.abort() }]) assert.throws(() => preview(change));
  const resolve = field => vault.resolve(ref.id, { ...request, login: { field, revision: ref.revision } });
  assert.equal((await resolve("username")).value, entry.username);
  assert.equal((await resolve("password")).value, entry.value);
  await assert.rejects(resolve("text"));
  const next = vault.rotate(principal, ref, "new-fixture");
  await assert.rejects(resolve("password"));
  assert.equal(preview().revision, next.revision);
  vault.bind(principal, next, "other");
  assert.throws(() => preview());
  for (const username of [undefined, entry.value]) {
    const { id } = vault.create(principal, { ...entry, username });
    assert.throws(() => vault.previewLogin(id, request, "username"));
  }
});
