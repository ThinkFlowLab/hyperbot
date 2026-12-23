import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { BotMemorySearch } from "../../packages/execution/dist/memory-search.js";
import { localAdmin } from "../../packages/persistence/dist/access.js";
import { activateHyperbotProfile } from "../../packages/platform/dist/index.js";
import { recallMemories, semanticHits } from "../../packages/memory/dist/index.js";
import { startFakeModel, modelReply } from "../../tests/support/openai.mjs";
import { launchStack } from "../../tests/support/process.mjs";

const profile = fileURLToPath(new URL("./profile.json", import.meta.url));
const standalone = fileURLToPath(new URL("./standalone.json", import.meta.url));

test("Jiuwen isolates snapshots and returns only current authorized revisions", async t => {
  const { host, execution } = await activateHyperbotProfile({ profile, database: ":memory:",
    worker: { url: "http://127.0.0.1:1", token: randomUUID() } });
  t.after(() => host.close());
  const { store, memories, retriever } = execution;
  const a = store.createBot("Travel", "Assist").id;
  const b = store.createBot("Review", "Assist").id;
  const first = memories.addMemory(a, "出差通常乘坐高铁。");
  const second = memories.addMemory(b, "高铁优先选过道。");
  const shared = memories.addMemory(a, "高铁票需存档。", { visibility: "shared" });
  const source = { kind: "manual", userId: "owner", runId: null, actionId: null };
  const group = memories.addMemory(a, "高铁报销流程", { visibility: "shared" }, { ...source, groupId: "one" });
  const lookup = (botId, groupId) => retriever.semanticCandidates({ botId, groupId, query: "高铁",
    visibility: groupId ? "shared" : undefined, signal: AbortSignal.timeout(3000) });
  const refs = (...notes) => notes.map(({ id, version }) => ({ id, version }));
  const [privateA, privateB, one, two] = await Promise.all([lookup(a), lookup(b), lookup(a,"one"), lookup(a,"two")]);
  assert.deepEqual(new Set(privateA), new Set(refs(first, shared)));
  assert.deepEqual(privateB, refs(second));
  assert.deepEqual(new Set(one), new Set(refs(group, shared)));
  assert.deepEqual(two, refs(shared));
  const pending = semanticHits(retriever, memories, { botId: a, runId: randomUUID() }, "高铁", undefined, t.signal);
  memories.updateMemory(a, first.id, { text: "改坐轮船。", expectedVersion: 1 });
  memories.deleteMemory(a, shared.id);
  assert.deepEqual(await pending, []);
  assert.deepEqual(await lookup(a), []);
  const revised = memories.updateMemory(a, first.id, { text: "乘高铁选后排。", expectedVersion: 2 });
  assert.deepEqual(await lookup(a), refs(revised));
  await assert.rejects(retriever.semanticCandidates({ botId: a, query: "高铁", signal: AbortSignal.abort() }),
    { name: "AbortError" });
});

test("profile injects notes through the real Agent Core worker and respects opt-out", async t => {
  const seen = [];
  const model = await startFakeModel(t, (body, response) => {
    const input = body.messages.findLast(m => m.role === "user").content;
    seen.push(input.startsWith("{") ? JSON.parse(input).bot_notes ?? [] : []);
    modelReply(response, body, { role: "assistant", content: "OK" }, { id: randomUUID(), model: "fixture" });
  });
  const { client } = await launchStack(t, { profile, database: ":memory:", model: { ...model, name: "fixture" } });
  const { id } = await client.createBot("Trip", "Help with travel.");
  const note = await client.addMemory(id, "我养了一只猫。");
  async function ask() {
    const conversation = await client.createConversation(id);
    const run = await client.sendMessage(conversation.id, "猫的名字是什么？", randomUUID());
    assert.equal((await client.waitForRun(run.id, undefined, AbortSignal.timeout(12000))).state, "succeeded");
    return client.runContext(run.id);
  }
  assert.equal((await ask()).memoryRecall.strategy.id, "jiuwen-memory-hybrid");
  assert.deepEqual(seen.at(-1), [note.text]);
  await client.setMemoryUse(id, false);
  await ask();
  assert.deepEqual(seen.at(-1), []);
});

test("standalone selects archived tags, respects pins and survives an aborted lookup without BM25", async t => {
  const { host, execution } = await activateHyperbotProfile({ profile: standalone, database: ":memory:",
    worker: { url: "http://127.0.0.1:1", token: randomUUID() } });
  t.after(() => host.close());
  const { store, memories, retriever } = execution;
  assert.equal(retriever.implementation.id, "jiuwen-memory");
  const botId = store.createBot("Archive", "Assist").id;
  const old = memories.addMemory(botId, "Archive entry", { tags: ["topic14x"] });
  for (let i = 0; i < 180; i++) memories.addMemory(botId, "Unrelated note " + i);
  const pin = memories.addMemory(botId, "Policy", { pinned: true });
  const query = "topic14x";
  const abort = new AbortController();
  const first = retriever.semanticCandidates({ botId, query: "policy", signal: abort.signal });
  await new Promise(resolve => setImmediate(resolve));
  abort.abort();
  const current = semanticHits(retriever, memories, { botId, runId: randomUUID() }, query, undefined, t.signal);
  await assert.rejects(first, { name: "AbortError" });
  const selected = await recallMemories(retriever, query, memories.recallCandidates(botId, query, 100), t.signal, await current);
  assert.deepEqual([...selected.values()], [pin.id, old.id]);

  const conversation = store.createConversation(botId, localAdmin.userId);
  const { run } = store.enqueue(botId, conversation.id, "Find the archive", randomUUID(), localAdmin);
  store.claim();
  const scope = store.toolScope(run.id);
  const tool = new BotMemorySearch(store, memories, retriever);
  const offer = tool.definitions(scope).find(t => t.definition.name === "search_bot_memory");
  const result = await tool.execute(offer, { query }, { ...scope, signal: t.signal });
  assert.deepEqual(JSON.parse(result.content).matches.map(hit => hit.id), [old.id]);
  const offline = new BotMemorySearch(store, memories, { ...retriever, semanticCandidates: async () => [] });
  const pinned = await offline.execute(offer, { query: "policy" }, { ...scope, signal: t.signal });
  assert.deepEqual(JSON.parse(pinned.content).matches.map(hit => hit.id), [pin.id]);
  store.setMemoryEnabled(botId, false);
  assert.deepEqual(tool.definitions(scope), []);
});

test("missing optional interpreter rolls back startup", async () => {
  const prior = process.env.HYPERBOT_JIUWEN_PYTHON;
  try {
    process.env.HYPERBOT_JIUWEN_PYTHON = fileURLToPath(new URL("./absent-python", import.meta.url));
    await assert.rejects(activateHyperbotProfile({ profile, database: ":memory:",
      worker: { url: "http://127.0.0.1:1", token: randomUUID() } }), /Cannot start JiuwenMemory/);
  } finally {
    if (prior === undefined) delete process.env.HYPERBOT_JIUWEN_PYTHON;
    else process.env.HYPERBOT_JIUWEN_PYTHON = prior;
  }
});
