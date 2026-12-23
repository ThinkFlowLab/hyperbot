import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { localAdmin } from "../packages/persistence/dist/access.js";
import { Store } from "../packages/persistence/dist/store.js";
import { sessionSearchPlugin } from "../packages/session-search/dist/index.js";

test("private history surfaces older sessions, scopes follow-ups and rechecks access on every page", async t => {
  const store = new Store(":memory:");
  t.after(() => store.close());
  const bot = store.createBot("Guide", "Assist.");
  const chat = id => store.createConversation(id, localAdmin.userId);
  const old = chat(bot.id), recent = chat(bot.id), other = chat(store.createBot("Other", "Assist.").id);
  function seed(c, text) {
    const { run } = store.enqueue(c.botId, c.id, text, randomUUID(), localAdmin);
    const lease = store.claim();
    store.finish(run.id, "succeeded", "Noted.", null);
    store.releaseRunLease(lease);
    return run.id;
  }
  const first = seed(old, "My bicycle, a blue bicycle, was bought in May. 自行车通勤。");
  const secret = seed(other, "My bicycle is private.");
  for (let i = 0; i < 16; ++i) seed(recent, "Bicycle ride " + i);
  const { run } = store.enqueue(bot.id, chat(bot.id).id, "Which bike?", randomUUID(), localAdmin);
  store.claim();
  let provider;
  sessionSearchPlugin.activate({ require: () => store, get: () => undefined, contribute: (_, p) => { provider = p; } });
  const scope = store.toolScope(run.id);
  for (const disabled of [{ groupId: "group" }, { hostExecution: true }, { triggerSource: "hook" }])
    assert.deepEqual(provider.definitions({ ...scope, ...disabled }), []);
  const offered = provider.definitions(scope);
  async function call(args, name = "search_sessions") {
    const tool = offered.find(x => x.binding === name);
    return JSON.parse((await provider.execute(tool, args, { runId: run.id, signal: new AbortController().signal })).content);
  }
  const query = "bicycle";
  const page = await call({ query });
  assert.equal(page.turns[0].id, first);
  assert.equal(page.turns[0].session, old.id);
  assert.equal(page.turns.length, 12);
  assert.equal(page.next_offset, 12);
  assert.ok(Number.isFinite(Date.parse(page.turns[0].at)));
  const single = await call({ query, limit: 1 });
  assert.equal(single.turns.length, 1);
  assert.equal(single.next_offset, 1);
  assert.equal((await call({ query, limit: 50 })).turns.length, 17);
  const next = { query, offset: page.next_offset };
  const full = [...page.turns, ...(await call(next)).turns];
  assert.equal(full.length, 17);
  assert.equal(new Set(full.map(x => x.id)).size, 17);
  assert.ok(!full.some(x => x.id === secret));
  assert.deepEqual((await call({ session: old.id })).turns.map(x => x.id), [first]);
  assert.deepEqual((await call({ query, session: other.id })).turns, []);
  assert.deepEqual((await call({ id: secret }, "read_session_turn")).turns, []);
  assert.equal((await call({ query: "通勤" })).turns[0].id, first);
  assert.deepEqual((await call({ query: 'bicycle" OR "May' })).turns, []);
  store.setMemoryEnabled(bot.id, false);
  assert.deepEqual(provider.definitions(scope), []);
  assert.deepEqual((await call(next)).turns, []);
  assert.deepEqual((await call({ id: first }, "read_session_turn")).turns, []);
});

test("history pagination preserves literal matches within the inline and candidate budgets", async () => {
  const { historyPage } = await import("../packages/session-search/dist/history-page.js");
  const matches = Array.from({ length: 101 }, (_, i) => ({
    id: String(i), session: String(i % 3), input: "Aster " + "x".repeat(300), output: "y".repeat(300),
  }));
  const ids = [];
  let offset = 0;
  do {
    const page = historyPage(matches, "aster", offset, false, 100);
    assert.ok(JSON.stringify(page).length <= 8192);
    assert.match(page.guidance, /Narrow/);
    assert.ok(page.turns.length > 0);
    ids.push(...page.turns.map(t => t.id));
    offset = page.next_offset;
  } while (offset !== undefined);
  assert.equal(ids.length, 100);
  assert.equal(new Set(ids).size, 100);
  assert.ok(!ids.includes("100"));
  const duplicate = { ...matches[0], id: "another" };
  const page = historyPage([matches[0], duplicate, matches[1]], "aster", 0, false, 2);
  assert.deepEqual(page.turns.map(t => t.id), ["0", "1"]);
});

test("prior chat previews keep later sessions and matching evidence within the inline budget", async () => {
  const { historyPage } = await import("../packages/session-search/dist/history-page.js");
  const matches = Array.from({ length: 14 }, (_, i) => ({
    id: String(i), session: "chat-" + i, at: "2026-03-16T00:00:00.000Z",
    input: "Delivery " + "x".repeat(250), output: "y".repeat(285) + " #" + String(i).padStart(2, "0"),
  }));
  const page = historyPage(matches, "delivery", 0, false, 50);
  assert.ok(JSON.stringify(page).length <= 8192);
  assert.deepEqual(page.turns[10], matches[10]);
  assert.ok(page.next_offset < matches.length);
  const rest = historyPage(matches, "delivery", page.next_offset, false, 50);
  assert.deepEqual([...page.turns, ...rest.turns], matches);
});

test("optional history ranking preserves the authorized page and excludes stale turns", async t => {
  const { sessionRanker } = await import("../packages/session-search/dist/index.js");
  const store = new Store(":memory:");
  t.after(() => store.close());
  function add(botId, text) {
    const chat = store.createConversation(botId, localAdmin.userId);
    const { run } = store.enqueue(botId, chat.id, text, randomUUID(), localAdmin);
    const lease = store.claim();
    store.finish(run.id, "succeeded", "Noted.", null);
    store.releaseRunLease(lease);
    return run;
  }
  const bot = store.createBot("Guide", "Assist.").id;
  const first = add(bot, "Bicycle trip one");
  const second = add(bot, "Bicycle trip two");
  add(store.createBot("Other", "Assist.").id, "Bicycle trip hidden");
  const chat = store.createConversation(bot, localAdmin.userId);
  const { run } = store.enqueue(bot, chat.id, "Recall trips", randomUUID(), localAdmin);
  store.claim();
  let provider, calls = 0, revoked = false;
  const ranker = async (query, docs, signal, runId) => {
    calls++;
    assert.equal(query, "bicycle");
    assert.equal(runId, run.id);
    assert.deepEqual(docs, ["Bicycle trip two\nNoted.", "Bicycle trip one\nNoted."]);
    if (revoked) store.setMemoryEnabled(bot, false);
    return [1, 200, -1, 1, NaN];
  };
  sessionSearchPlugin.activate({ require: () => store, get: k => k === sessionRanker ? ranker : undefined,
    contribute: (_, p) => { provider = p; } });
  const tool = provider.definitions(store.toolScope(run.id)).find(x => x.binding === "search_sessions");
  const ask = async args => JSON.parse((await provider.execute(tool, args, { runId: run.id, signal: t.signal })).content);
  const page = await ask({ query: "bicycle", limit: 1 });
  assert.equal(page.turns[0].id, first.id);
  const next = await ask({ query: "bicycle", offset: page.next_offset });
  assert.deepEqual(next.turns.map(x => x.id), [second.id]);
  await ask({ session: page.turns[0].session });
  await ask({ query: "bicycle", scope: "current" });
  assert.equal(calls, 2);
  revoked = true;
  assert.deepEqual((await ask({ query: "bicycle" })).turns, []);
  assert.equal(calls, 3);
});

test("failed ranker rechecks access before native fallback and respects cancellation", async () => {
  const { search } = await import("../packages/session-search/dist/rank.js");
  const matches = ["a","b"].map(id => ({ id, input: "blue", output: id, session: id }));
  let authorized = matches;
  const controller = new AbortController();
  const ask = rank => search(() => authorized, undefined, "run", { query: "blue" }, controller.signal, 0, 12, rank);
  assert.deepEqual((await ask(async () => [])).turns, matches);
  assert.deepEqual((await ask(async () => { authorized = []; throw new Error("offline"); })).turns, []);
  authorized = matches;
  await assert.rejects(ask(async () => { controller.abort(); return [1]; }), { name: "AbortError" });
});
