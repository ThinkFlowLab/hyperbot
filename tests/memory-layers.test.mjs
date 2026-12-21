import assert from "node:assert/strict";
import test from "node:test";
import { KeywordMemories, RecentTurns } from "../packages/core/dist/index.js";
import { createApi } from "../packages/http/dist/api.js";
import { Store } from "../packages/persistence/dist/store.js";
import { HyperbotClient } from "../packages/sdk/dist/index.js";

async function open(t) {
  const store = new Store(":memory:");
  const token = "memory-lifecycle-owner-token";
  const app = createApi({ store, token, runtime: { async execute({ runId }) { return { protocol: 1, runId, output: "OK" }; } }, memories: store, compressor: new RecentTurns(), retriever: new KeywordMemories() });
  t.after(() => app.close());
  const base = await app.listen({ host: "127.0.0.1", port: 0 });
  const owner = new HyperbotClient(base, token);
  const { id } = await owner.createBot("Analyst", "Review documents");
  return { store, owner, id };
}

test("a profile derives live sources, separates plans from facts and retracts obsolete revisions", async t => {
  const { store, owner, id } = await open(t);
  const fact = { key: "Office", state: "planned", effectiveAt: "2099-01-01T00:00:00.000Z" };
  const a = await owner.addMemory(id, "Lisbon office", { tags: ["Travel"], pinned: true, fact });
  const b = await owner.addMemory(id, "Travel by train", { tags: ["travel"] });
  await assert.rejects(owner.addMemory(id, "duplicate", { fact: { ...fact, key: "office" } }), { status: 409 });
  await assert.rejects(owner.addMemory(id, "future", { fact: { ...fact, state: "current" } }), { status: 400 });
  const initial = await owner.memoryProfile(id);
  assert.equal(initial.facts[0].fact.state, "planned");
  assert.deepEqual(initial.preferences, []);
  assert.deepEqual(store.searchMemories(id, "Lisbon"), []);
  const current = { ...fact, state: "current", effectiveAt: "2024-01-02T00:00:00.000Z" };
  await owner.updateMemory(id, a.id, { expectedVersion: 1, fact: current });
  const now = await owner.memoryProfile(id);
  assert.equal(now.preferences[0].version, 2);
  assert.equal(now.observations[0].topic, "travel");
  assert.deepEqual(now.observations[0].sources.map(s => s.id).sort(), [a.id, b.id].sort());
  assert.equal(store.searchMemories(id, "Lisbon")[0].id, a.id);
  await assert.rejects(owner.updateMemory(id, a.id, { text: "Berlin office" }), { status: 400 });
  await assert.rejects(owner.updateMemory(id, a.id, { expectedVersion: 1, fact: current }), { status: 409 });
  await assert.rejects(owner.updateMemory(id, a.id, { expectedVersion: 2, fact: { ...current, effectiveAt: "2020-01-01T00:00:00.000Z" } }), { status: 400 });
  await owner.updateMemory(id, a.id, { expectedVersion: 2, fact: { ...current, state: "ended" } });
  assert.deepEqual((await owner.memoryProfile(id)).observations, []);
  assert.deepEqual(store.recallCandidates(id, "Lisbon", 1).map(n => n.id), [b.id]);
  assert.deepEqual((await owner.memoryHistory(id, a.id)).map(r => r.source.fact.state), ["planned", "current", "ended"]);
  await owner.deleteMemory(id, a.id, 3);
  assert.deepEqual((await owner.memoryProfile(id)).facts, []);
});

test("group grants apply before search limits and cannot cross groups, private chats or caches", async t => {
  const { store, owner, id } = await open(t);
  const a = (await owner.createGroup("One")).id, b = (await owner.createGroup("Two")).id;
  await owner.addGroupMember(a, "bot", id);
  await assert.rejects(owner.addMemory(id, "news", { groupId: b }), { status: 400 });
  await assert.rejects(owner.memoryProfile(id, b), { status: 404 });
  await owner.addGroupMember(b, "bot", id);
  const n = await owner.addMemory(id, "Aqueduct planning", { groupId: a, pinned: true });
  assert.equal(n.visibility, "shared");
  await assert.rejects(owner.updateMemory(id, n.id, { visibility: "private" }), { status: 400 });
  await assert.rejects(owner.updateMemory(id, n.id, { groupId: b, text: "reassigned" }), { status: 400 });
  assert.equal((await owner.memoryProfile(id, a)).preferences[0].id, n.id);
  assert.deepEqual((await owner.memoryProfile(id, b)).preferences, []);
  assert.deepEqual((await owner.memoryProfile(id)).preferences, []);
});

test("topic evidence counts distinct authorized conversations and follows revision provenance", async t => {
  const { owner, id } = await open(t);
  const a = await owner.createConversation(id), b = await owner.createConversation(id);
  async function remember(chat, text) {
    const run = await owner.sendMessage(chat.id, text, crypto.randomUUID());
    assert.equal((await owner.waitForRun(run.id, undefined, AbortSignal.timeout(5000))).state, "succeeded");
    return owner.addMemory(id, text, { tags: ["format"], sourceRunId: run.id });
  }
  await remember(a, "Keep summaries brief.");
  await remember(a, "Use a table.");
  const observations = async () => (await owner.memoryProfile(id)).observations;
  assert.equal((await observations())[0].conversations, 1);
  const third = await remember(b, "Use headings.");
  assert.equal((await observations())[0].conversations, 2);
  await owner.deleteMemory(id, third.id);
  assert.equal((await observations())[0].conversations, 1);
});
