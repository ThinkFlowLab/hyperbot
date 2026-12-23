import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { Store } from "../packages/persistence/dist/store.js";
import { localAdmin } from "../packages/persistence/dist/access.js";
import { testDirectory } from "./support/process.mjs";

test("exact owner approval rules are bounded, isolated, deduplicated and revocable after restart", async t => {
  const file = (await testDirectory(t, "hb-rules-")) + "/store.db";
  let store = new Store(file);
  t.after(() => store.close());
  const scope = { botId: store.createBot("Builder", "Build").id, userId: localAdmin.userId, appId: null };
  const sibling = { ...scope, botId: store.createBot("Reader", "Read").id };
  const app = { ...scope, appId: randomUUID() };
  const rule = { tool: "build", fingerprint: "a".repeat(64), effect: "never_ask" };
  assert.deepEqual(store.approvalRules.read(scope), { mode: undefined, rules: [] });
  assert.throws(() => store.approvalRules.add({ ...scope, userId: randomUUID() }, rule));
  assert.throws(() => store.approvalRules.add(scope, { ...rule, fingerprint: "free text" }));
  assert.throws(() => store.approvalRules.add(scope, { ...rule, effect: "always" }));
  assert.throws(() => store.approvalRules.setMode(scope, "always"));
  store.approvalRules.setMode(scope, "manual");
  const saved = store.approvalRules.add(scope, rule);
  assert.deepEqual(store.approvalRules.add(scope, rule), saved);
  store.close();
  store = new Store(file);
  assert.deepEqual(store.approvalRules.read(scope), { mode: "manual", rules: [saved] });
  for (const other of [sibling, app]) {
    assert.deepEqual(store.approvalRules.read(other), { mode: undefined, rules: [] });
    assert.equal(store.approvalRules.remove(other, saved.id), false);
  }
  assert(store.approvalRules.remove(scope, saved.id));
  for (let i = 0; i < 64; ++i) store.approvalRules.add(scope, { ...rule, tool: "unit" + i });
  assert.throws(() => store.approvalRules.add(scope, rule), /limit/);
});
