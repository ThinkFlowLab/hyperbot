import assert from "node:assert/strict";
import test from "node:test";
import { resolveCredential, vaultServices } from "../../packages/core/dist/index.js";
import { activatePlugins } from "../../packages/runtime/dist/index.js";

test("the optional vault redacts the value used even across rotation", async t => {
  const absent = await activatePlugins([]);
  assert.equal(absent.get(vaultServices.secrets), undefined);
  await absent.close();
  const controller = new AbortController();
  const scope = { principal: { userId: "owner", appId: null }, botId: "bot", capability: "mcp.example",
    origin: "https://example.test", signal: controller.signal };
  const secret = 'fixture"token';
  let current = { value: secret, revision: "1" };
  const provider = { async resolve(ref, given) {
    if (ref !== "entry" || given !== scope) throw new Error(secret);
    return current;
  }, async listMetadata() { return []; }, async redactValues() { return ["old-fixture"]; } };
  const host = await activatePlugins([{ id: "fixture", version: "1", provides: [vaultServices.secrets],
    activate(context) { context.provide(vaultServices.secrets, provider); } }]);
  t.after(() => host.close());
  const vault = host.require(vaultServices.secrets);
  const first = await resolveCredential(vault, "entry", scope);
  assert.equal(first.read(), secret);
  current = { value: "next-fixture", revision: "2" };
  assert.equal((await resolveCredential(vault, "entry", scope)).revision, "2");
  assert.doesNotMatch(JSON.stringify(first), /fixture/);
  assert.doesNotMatch(first.redact(secret + JSON.stringify(secret) + "old-fixture"), /fixture/);
  const denied = { message: "Credential unavailable" };
  await assert.rejects(resolveCredential(vault, "entry", { ...scope, botId: "other" }), denied);
  for (const expiresAt of ["bad", "2020-01-01T00:00:00Z"]) {
    current = { ...current, expiresAt };
    await assert.rejects(resolveCredential(vault, "entry", scope), denied);
  }
  controller.abort(new Error(secret));
  assert.throws(() => first.read(), denied);
  await assert.rejects(resolveCredential(vault, "entry", scope), denied);
});
