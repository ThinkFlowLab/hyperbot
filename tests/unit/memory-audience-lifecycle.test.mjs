import assert from "node:assert/strict";
import test from "node:test";
import { Store } from "../../packages/persistence/dist/store.js";
import { semanticHits } from "../../packages/memory/dist/index.js";

test("group and lifecycle filters precede ranking, cache lookup and result delivery", async t => {
  const store = new Store(":memory:");
  t.after(() => store.close());
  const { id } = store.createBot("Guide", "Assist.");
  const source = { kind: "manual", userId: null, runId: null, actionId: null };
  const shared = { visibility: "shared", pinned: true };
  const a = store.addMemory(id, "Aqueduct plans", shared, { ...source, groupId: "a" });
  for (let i = 0; i < 260; i++) store.addMemory(id, "Aqueduct " + i, shared, { ...source, groupId: "b" });
  const fact = { key: "place", state: "planned", effectiveAt: "2099-01-01T00:00:00.000Z" };
  const plan = store.addMemory(id, "Aqueduct location", shared, { ...source, fact });
  assert.deepEqual(store.searchMemories(id, "Aqueduct", "shared", "a").map(m => m.id), [a.id]);
  assert.deepEqual(store.recallCandidates(id, "Aqueduct", 1, "shared", "a").map(m => m.id), [a.id]);
  assert.deepEqual(store.searchMemories(id, "Aqueduct"), []);
  const provider = { async semanticCandidates() { return [a, plan]; } };
  const hits = groupId => semanticHits(provider, store, { runId: "test", botId: id, groupId }, "Aqueduct",
    groupId ? "shared" : undefined, new AbortController().signal);
  assert.deepEqual((await hits("a")).map(m => m.id), [a.id]);
  assert.deepEqual(await hits("b"), []);
  assert.deepEqual(await hits(), []);
  store.deleteMemory(id, a.id);
  assert.deepEqual(await hits("a"), []);
  const legacy = store.addMemory(id, "Aqueduct archive", shared);
  assert.deepEqual(store.searchMemories(id, "archive", "shared", "a").map(m => m.id), [legacy.id]);
});
