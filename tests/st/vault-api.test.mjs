import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import test from "node:test";
import { KeywordMemories, RecentTurns } from "../../packages/core/dist/index.js";
import { createApi } from "../../packages/http/dist/api.js";
import { localAdmin } from "../../packages/persistence/dist/access.js";
import { Store } from "../../packages/persistence/dist/store.js";
import { HyperbotClient } from "../../packages/sdk/dist/index.js";
import { LocalVault } from "../../packages/vault/dist/index.js";

for (const enabled of [false, true]) {
  test("vault SDK administration is optional, owner-only and write-only, enabled=" + enabled, async t => {
    const store = new Store(":memory:");
    const token = randomUUID();
    const vault = new LocalVault(":memory:", randomBytes(32).toString("base64"));
    const admin = {
      create: (owner, input) => ({ ...vault.create(owner, input), ...input }),
      listMetadata: async owner => (await vault.listMetadata(owner)).map(row => ({ ...row, value: "private-fixture" })),
      rotate: (owner, ref, value) => ({ ...vault.rotate(owner, ref, value), value }),
      bind: vault.bind.bind(vault), delete: vault.delete.bind(vault),
    };
    const server = createApi({ store, token, vaultAdmin: enabled ? admin : undefined,
      compressor: new RecentTurns(), retriever: new KeywordMemories(),
      runtime: { workerId: async () => null, execute: () => assert.fail() } });
    t.after(async () => { await server.close(); vault.close(); });
    const address = await server.listen({ host: "127.0.0.1", port: 0 });
    const client = new HyperbotClient(address, token);
    if (!enabled) {
      await assert.rejects(client.listVaultEntries(), { status: 404 });
      return;
    }
    const app = await client.createApplication("Limited", ["bots"]);
    const limited = new HyperbotClient(address, await client.issueAppCredential(app.id, localAdmin.userId));
    const bot = await client.createBot("Owner", "Test");
    const entry = { label: "Example", origin: "https://example.test", kind: "login", username: "hidden-user",
      value: "private-fixture", botId: bot.id, capability: "computer_browser_fill_secret" };
    await assert.rejects(limited.createVaultEntry(entry), { status: 403 });
    await assert.rejects(client.createVaultEntry({ ...entry, botId: randomUUID() }), { status: 400 });
    const ref = await client.createVaultEntry(entry);
    assert.deepEqual(Object.keys(ref).sort(), ["id", "revision"]);
    await assert.rejects(limited.listVaultEntries(), { status: 403 });
    const next = await client.rotateVaultEntry(ref, "new-fixture");
    await assert.rejects(client.rotateVaultEntry(ref, "private-fixture"), { status: 409, code: "credential_unavailable" });
    const target = await client.createBot("Second", "Test");
    const bound = await client.bindVaultEntry(next, target.id);
    const list = await client.listVaultEntries();
    assert.equal(list[0].botId, target.id);
    assert.doesNotMatch(JSON.stringify({ ref, next, bound, list }), /private-fixture|hidden-user|new-fixture/);
    const reply = await server.inject({ url: "/v1/vault/entries/" + ref.id, headers: { authorization: "Bearer " + token } });
    assert.equal(reply.statusCode, 404);
    await assert.rejects(client.deleteVaultEntry(ref), { status: 409 });
    await client.deleteVaultEntry(bound);
    assert.deepEqual(await client.listVaultEntries(), []);
  });
}
