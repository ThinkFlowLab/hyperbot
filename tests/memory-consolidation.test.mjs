import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { localAdmin } from "../packages/persistence/dist/access.js";
import { Store } from "../packages/persistence/dist/store.js";
import { sessionConsolidationPlugin } from "../packages/session-search/dist/index.js";
import { answer, modelTurn, nativeProduct } from "../apps/chat/test/advanced-product-native-fixture.mjs";

function history(store) {
  const bot = store.createBot("Guide", "Assist.");
  const chat = (owner = bot) => store.createConversation(owner.id, localAdmin.userId);
  function seed(conversation, input, at) {
    const { run } = store.enqueue(conversation.botId, conversation.id, input, randomUUID(), localAdmin);
    const lease = store.claim();
    store.finish(run.id, "succeeded", "An assistant guessed the workshop moved to Mars.", null);
    store.releaseRunLease(lease);
    store.db.prepare("UPDATE messages SET at=? WHERE id=(SELECT origin_message_id FROM runs WHERE id=?)").run(at, run.id);
    return run.id;
  }
  const recent = chat();
  const current = seed(recent, "The workshop moved to Lyon.", "2025-02-01T10:00:00.000Z");
  seed(recent, "The workshop has a kiln.", "2025-03-01T10:00:00.000Z");
  const old = seed(chat(), "The studio is in Nice.", "2025-01-01T10:00:00.000Z");
  seed(chat(), "My workshop password is private.", "2025-05-01T10:00:00.000Z");
  seed(chat(store.createBot("Other", "Assist.")), "My studio is in Oslo.", "2025-05-02T10:00:00.000Z");
  return { bot, conversation: chat(), old, current };
}
const params = { topic: "Location changes", terms: ["workshop", "studio"] };
function setup(t) {
  const store = new Store(":memory:");
  t.after(() => store.close());
  const { bot, conversation, old, current } = history(store);
  const { run } = store.enqueue(bot.id, conversation.id, "What changed?", randomUUID(), localAdmin);
  store.claim();
  let provider;
  sessionConsolidationPlugin.activate({ require: () => store, get: () => undefined, contribute: (_, p) => { provider = p; } });
  const context = store.toolContext(run.id, "test", new AbortController().signal);
  const [tool] = provider.definitions(context);
  const call = async (helper, args = params) => JSON.parse((await provider.execute(tool, args,
    { ...context, consolidateMemory: helper })).content);
  return { store, bot, old, current, provider, context, call };
}

test("consolidation only admits independent private sources and leaves no derived note", async t => {
  const { store, bot, old, current, provider, context, call } = setup(t);
  for (const change of [{ groupId: "team" }, { hostExecution: {} }, { userId: "guest" }, { triggerSource: "routine" }]) {
    assert.deepEqual(provider.definitions({ ...context, ...change }), []);
  }
  const result = await call(async (topic, evidence) => {
    assert.equal(topic, params.topic);
    assert.deepEqual(evidence.map(e => e.text), ["The studio is in Nice.", "The workshop moved to Lyon.", "The workshop has a kiln."]);
    return [
      { relation: "change", summary: "Nice to Lyon", sources: [0, 1] },
      { relation: "related", summary: "Only one chat", sources: [1, 2] },
    ];
  });
  assert.equal(result.sessionCount, 2);
  assert.deepEqual(result.observations.map(o => o.summary), ["Nice to Lyon"]);
  assert.deepEqual(result.observations[0].sources.map(i => result.sources[i].id), [old, current]);
  assert.deepEqual(store.listMemories(bot.id), []);
  let calls = 0;
  const one = await call(async () => { calls++; return []; }, { ...params, terms: ["workshop"] });
  assert.equal(one.sessionCount, 1);
  assert.equal(calls, 0);
});

test("source review survives helper failure and revocation suppresses in-flight results", async t => {
  const { call, bot, store } = setup(t);
  const result = await call(async () => { throw new Error("Budget denied"); });
  assert.equal(result.sources.length, 3);
  assert.deepEqual(result.observations, []);
  await assert.rejects(call(async () => {
    store.setMemoryEnabled(bot.id, false);
    return [{ relation: "change", summary: "Stale", sources: [0, 1] }];
  }), /unavailable/);
});

test("Agent Core consolidates once, rejects invented source indices and resumes the same chat", { timeout: 45_000 }, async t => {
  let data, helperCalls = 0, result;
  const { client } = await nativeProduct(t, body => {
    if (body.messages[0].content.startsWith("Organize original user statements")) {
      helperCalls++;
      assert.doesNotMatch(JSON.stringify(body.messages), /Mars|Oslo|password/);
      return { ...answer(JSON.stringify({ observations: [
        { relation: "change", summary: "Moved from Nice to Lyon.", sources: [0, 1] },
        { relation: "conflict", summary: "Invalid source", sources: [0, 8] },
        { relation: "related", summary: "Invalid repetition", sources: [1, 1] },
      ] })), usage: { prompt_tokens: 120, completion_tokens: 35, total_tokens: 155 } };
    }
    const { call, results } = modelTurn(body);
    if (!results.length) return call("observe", "consolidate_sessions", params);
    result = JSON.parse(results.at(-1).content);
    return answer(result.observations?.[0]?.summary ?? "No observation");
  }, { configure({ database }) {
    const store = new Store(database);
    try { data = history(store); } finally { store.close(); }
    return { HYPERBOT_PROFILE: fileURLToPath(new URL("../examples/session-consolidation.profile.json", import.meta.url)) };
  } });
  const run = await client.sendMessage(data.conversation.id, "Where did the workshop move?", randomUUID());
  const done = await client.waitForRun(run.id, undefined, t.signal);
  assert.equal(helperCalls, 1);
  assert.equal(done.output, "Moved from Nice to Lyon.");
  assert.equal(result.observations.length, 1);
  assert.equal(result.sources[0].id, data.old);
  const usage = await client.runUsage(run.id);
  assert.equal(usage.buckets.find(b => b.key === "memory_consolidation")?.measuredCalls, 1);
  assert.ok(!usage.buckets.some(b => b.key === "context_compaction" && b.calls));
});

test("default private chat keeps session search without the optional consolidation tool", { timeout: 45_000 }, async t => {
  let data, tools;
  const { client } = await nativeProduct(t, body => {
    tools = body.tools.map(tool => tool.function.name);
    return answer("Done");
  }, { configure({ database }) {
    const store = new Store(database);
    try { data = history(store); } finally { store.close(); }
  } });
  const run = await client.sendMessage(data.conversation.id, "Where did the workshop move?", randomUUID());
  const done = await client.waitForRun(run.id, undefined, t.signal);
  assert.equal(done.output, "Done");
  assert.ok(tools.includes("search_sessions"));
  assert.ok(!tools.includes("consolidate_sessions"));
});
