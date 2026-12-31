import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { localAdmin } from "../../packages/persistence/dist/access.js";
import { Store } from "../../packages/persistence/dist/store.js";

test("the Bot can recover a missing original after compaction within the current private chat", { timeout: 35000 }, async t => {
  const { answer, modelTurn, nativeProduct } = await import("../../apps/chat/test/advanced-product-native-fixture.mjs");
  let chat, first, foreign, helpers = 0;
  const { client } = await nativeProduct(t, body => {
    if (body.messages.some(m => m.role === "system" && m.content.includes("Respond with TEXT ONLY"))) {
      helpers++;
      return answer("<summary>Discussed the migration.</summary>");
    }
    const { call, results } = modelTurn(body);
    if (!results.length) {
      assert.doesNotMatch(JSON.stringify(body.messages), /ZX-199/);
      return call("find", "search_sessions", { query: "Marlin", scope: "current" });
    }
    const turns = JSON.parse(results.at(-1).content).turns;
    if (results.length === 1) {
      assert.deepEqual(turns.map(turn => turn.id), [first]);
      return call("denied", "read_session_turn", { id: foreign, scope: "current" });
    }
    if (results.length === 2) {
      assert.deepEqual(turns, []);
      return call("open", "read_session_turn", { id: first, scope: "current" });
    }
    if (results.length === 3) {
      assert.equal(turns[0].next_offset, 4000);
      return call("page", "read_session_turn", { id: first, scope: "current", offset: turns[0].next_offset });
    }
    assert.match(turns[0].output, /🧭ZX-199$/);
    return answer("ZX-199");
  }, { configure({ database }) {
    const store = new Store(database);
    try {
      const bot = store.createBot("Guide", "Check prior messages.");
      chat = store.createConversation(bot.id, localAdmin.userId);
      function seed(id, input, output) {
        const { run } = store.enqueue(bot.id, id, input, randomUUID(), localAdmin);
        const lease = store.claim();
        store.finish(run.id, "succeeded", output, null);
        store.releaseRunLease(lease);
        return run.id;
      }
      foreign = seed(store.createConversation(bot.id, localAdmin.userId).id, "Marlin", "Unrelated");
      first = seed(chat.id, "Marlin", "x".repeat(4000) + "🧭ZX-199");
      for (let i = 0; i < 6; i++) seed(chat.id, "Update " + i, "y".repeat(4900));
    } finally { store.close(); }
  } });
  const run = await client.sendMessage(chat.id, "Recover the reference for Marlin from this chat", randomUUID());
  const final = await client.waitForRun(run.id, undefined, t.signal);
  assert.equal(final.output, "ZX-199", final.error);
  assert.equal(helpers, 1);
});

test("prior chat search ranks a phrase miss without widening identity or explicit scope", { timeout: 35000 }, async t => {
  const { answer, modelTurn, nativeProduct } = await import("../../apps/chat/test/advanced-product-native-fixture.mjs");
  let chat, first;
  const { client } = await nativeProduct(t, body => {
    const { call, results } = modelTurn(body);
    const query = "sapphire inventory";
    if (!results.length) return call("now", "search_sessions", { query, scope: "current" });
    const data = JSON.parse(results.at(-1).content);
    if (results.length === 1) {
      assert.deepEqual(data.turns, []);
      return call("old", "search_sessions", { query, until: "2000-01-01" });
    }
    if (results.length === 2) {
      assert.deepEqual(data.turns, []);
      return call("other", "search_sessions", { query });
    }
    assert.deepEqual(data.turns.map(turn => turn.id), [first]);
    assert.equal(data.match, "related");
    assert.match(data.guidance, /Verify/);
    return answer("Recovered");
  }, { configure({ database }) {
    const store = new Store(database);
    try {
      function seed(bot) {
        const c = store.createConversation(bot.id, localAdmin.userId);
        const { run } = store.enqueue(bot.id, c.id, "sapphire stock inventory", randomUUID(), localAdmin);
        const lease = store.claim();
        store.finish(run.id, "succeeded", "Stock count confirmed.", null);
        store.releaseRunLease(lease);
        return run.id;
      }
      const bot = store.createBot("Guide", "Assist.");
      seed(store.createBot("Other", "Assist."));
      first = seed(bot);
      chat = store.createConversation(bot.id, localAdmin.userId);
    } finally { store.close(); }
  } });
  const run = await client.sendMessage(chat.id, "Find the stock count", randomUUID());
  assert.equal((await client.waitForRun(run.id)).output, "Recovered");
});

test("history ranking is optional and cannot override literal results or swallow cancellation", async () => {
  const { search } = await import("../../packages/session-search/dist/rank.js");
  const ac = new AbortController();
  const hit = { id: "1", input: "blue", output: "sky" };
  const filter = { query: "blue sky" };
  const rankMemory = async () => { throw new Error("offline"); };
  const find = (_, f) => f.query === "blue" ? [hit] : [];
  assert.deepEqual(await search(find, undefined, "run", filter, ac.signal), { turns: [] });
  assert.deepEqual(await search(find, { rankMemory }, "run", filter, ac.signal), { turns: [] });
  assert.deepEqual(await search(() => [hit], { rankMemory }, "run", filter, ac.signal), { turns: [hit] });
  let revoked = false;
  const delayed = await search((run, f) => revoked ? [] : find(run, f), {
    rankMemory: async () => { revoked = true; return [0]; },
  }, "run", filter, ac.signal);
  assert.deepEqual(delayed.turns, []);
  await assert.rejects(search(find, { rankMemory: async () => { ac.abort(); return [0]; } },
    "run", filter, ac.signal), { name: "AbortError" });
});

test("private history search can follow a dated hit to a correction and its full source", { timeout: 35000 }, async t => {
  const { answer, modelTurn, nativeProduct } = await import("../../apps/chat/test/advanced-product-native-fixture.mjs");
  let chat, prior, correction;
  const { client } = await nativeProduct(t, body => {
    const { call, results } = modelTurn(body);
    if (!results.length) return call("find", "search_sessions", { query: "Orchid" });
    const { turns } = JSON.parse(results.at(-1).content);
    if (results.length === 1) {
      assert.equal(turns.length, 1);
      assert.equal(turns[0].session, prior.id);
      assert.ok(Number.isFinite(Date.parse(turns[0].at)));
      return call("inspect", "search_sessions", { session: turns[0].session });
    }
    if (results.length === 2) {
      assert.equal(turns.length, 2);
      assert.equal(turns[0].id, correction);
      assert.equal(turns[0].clipped, true);
      assert.ok(!turns[0].input.includes("14 crates"));
      return call("source", "read_session_turn", { id: turns[0].id });
    }
    assert.equal(turns[0].id, correction);
    assert.match(turns[0].input, /14 crates/);
    return answer("14 crates");
  }, { configure({ database }) {
    const store = new Store(database);
    try {
      const bot = store.createBot("Guide", "Assist.");
      prior = store.createConversation(bot.id, localAdmin.userId);
      function add(text) {
        const { run } = store.enqueue(bot.id, prior.id, text, randomUUID(), localAdmin);
        const lease = store.claim();
        store.finish(run.id, "succeeded", "Noted.", null);
        store.releaseRunLease(lease);
        return run.id;
      }
      add("Yesterday we planned to ship 18 crates to Orchid.");
      correction = add("Correction. " + "Packing notes. ".repeat(30) + "We shipped only 14 crates.");
      chat = store.createConversation(bot.id, localAdmin.userId);
    } finally { store.close(); }
  } });
  const run = await client.sendMessage(chat.id, "How much was actually shipped?", randomUUID());
  assert.equal((await client.waitForRun(run.id, undefined, t.signal)).output, "14 crates");
});

test("paste-ready copies recover all three original comments after the draft leaves raw history", { timeout: 35000 }, async t => {
  const { answer, modelTurn, nativeProduct } = await import("../../apps/chat/test/advanced-product-native-fixture.mjs");
  const original = [
    "1. Which production paths call merge_offload_pair?",
    "2. Does a partial role override drop sibling fields?",
    "3. The old parser raises ValueError. Does ConfigError subclass it?",
  ].join("\n");
  let chat, first, summaries = 0, reads = 0;
  const { client } = await nativeProduct(t, body => {
    const system = body.messages.filter(m => m.role === "system").map(m => m.content).join("\n");
    if (system.includes("Respond with TEXT ONLY")) {
      summaries++;
      return answer("<summary>Discussed three Northstar review notes.</summary>");
    }
    const { call, results } = modelTurn(body);
    if (!results.length) {
      assert.doesNotMatch(JSON.stringify(body.messages), /merge_offload_pair|ConfigError/);
      assert.match(system, /paste-ready.*read_session_turn.*scope=current.*cannot verify/);
      return call("locate", "search_sessions", { query: "Northstar", scope: "current" });
    }
    const [turn] = JSON.parse(results.at(-1).content).turns;
    assert.equal(turn.id, first);
    if (results.length === 1) return call("original", "read_session_turn", { id: turn.id, scope: "current" });
    reads++;
    return answer(turn.output);
  }, { configure({ database }) {
    const store = new Store(database);
    try {
      const bot = store.createBot("Guide", "Help with reviews.");
      chat = store.createConversation(bot.id, localAdmin.userId);
      for (let i = 0; i < 8; i++) {
        const { run } = store.enqueue(bot.id, chat.id, i ? "Update " + i : "Draft Northstar comments", randomUUID(), localAdmin);
        const lease = store.claim();
        store.finish(run.id, "succeeded", i ? "y".repeat(4900) : original, null);
        store.releaseRunLease(lease);
        if (!i) first = run.id;
      }
    } finally { store.close(); }
  } });
  const run = await client.sendMessage(chat.id, "Give me paste-ready copies of the three Northstar comments. Same content.", randomUUID());
  const final = await client.waitForRun(run.id, undefined, t.signal);
  assert.equal(final.output, original, final.error);
  assert.equal(reads, 1);
  assert(summaries > 0);
});
