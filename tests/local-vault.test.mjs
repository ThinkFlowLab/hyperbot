import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { vaultServices } from "../packages/core/dist/index.js";
import { activatePlugins } from "../packages/runtime/dist/index.js";
import { LocalVault, vaultPlugin } from "../packages/vault/dist/index.js";
import { testDirectory } from "./support/process.mjs";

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
