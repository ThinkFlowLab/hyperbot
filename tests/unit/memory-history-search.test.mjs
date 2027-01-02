import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { localAdmin } from "../../packages/persistence/dist/access.js";
import { Store } from "../../packages/persistence/dist/store.js";
import { sessionSearchPlugin } from "../../packages/session-search/dist/index.js";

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
  const before = seed(recent, "The award ceremony was in April.");
  const anchor = seed(recent, "Bicycle ride 0");
  const after = seed(recent, "I won it in the final week.");
  for (let i = 1; i < 16; ++i) seed(recent, "Bicycle ride " + i);
  const early = seed(chat(bot.id), "Marigold 花园");
  for (let i = 0; i < 125; ++i) seed(recent, "Marigold 花园 " + i);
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
  const around = { session: recent.id, around: anchor, limit: 2 };
  assert.ok(offered.find(x => x.binding === "search_sessions").definition.parameters.properties.around);
  assert.ok(!(await call({ session: recent.id })).turns.some(t => t.id === anchor));
  const neighbors = await call(around);
  assert.deepEqual(neighbors.turns.map(t => t.id), [anchor, before]);
  assert.equal(neighbors.next_offset, 2);
  assert.equal((await call({ ...around, offset: neighbors.next_offset })).turns[0].id, after);
  for (const bad of [{ around: anchor }, { ...around, session: old.id }, { ...around, around: secret },
    { ...around, query: "ride" }, { ...around, scope: "current" }, { ...around, until: "2020-01-01" }])
    assert.deepEqual((await call(bad)).turns, []);
  const query = "bicycle";
  const page = await call({ query });
  for (const q of ["Marigold", "花园"]) {
    const ids = new Set();
    let offset = 0;
    do {
      const result = await call({ query: q, offset });
      for (const turn of result.turns) ids.add(turn.id);
      offset = result.next_offset;
    } while (offset !== undefined);
    assert.equal(ids.size, 126);
    assert(ids.has(early));
  }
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
  assert.deepEqual((await call({ ...around, offset: 2 })).turns, []);
  assert.deepEqual((await call({ id: first }, "read_session_turn")).turns, []);
});

test("conversation search streams newest readable hits without sorting the entire FTS result", t => {
  const store = new Store(":memory:");
  t.after(() => store.close());
  const bot = store.createBot("Guide", "Assist.");
  const chat = () => store.createConversation(bot.id, localAdmin.userId).id;
  const allowed = chat(), hidden = chat();
  const post = (conversationId, text) => store.conversations.insert({
    conversationId, text, authorId: localAdmin.userId, authorName: "Owner", authorKind: "user",
  }).id;
  post(allowed, "Sunrise 计划 old");
  const second = post(allowed, "Sunrise 计划 middle");
  const first = post(allowed, "Sunrise 计划 latest");
  post(hidden, "Sunrise 计划 hidden");
  post(hidden, "Sunrise 计划 hidden again");
  const cached = store.db.cached.bind(store.db);
  let sql;
  store.db.cached = query => {
    if (query.includes("chat_fts MATCH")) sql = query;
    return cached(query);
  };
  for (const q of ["sunri", "计划"]) {
    const checked = [];
    const hits = store.searchConversationMessages(q, localAdmin, id => {
      checked.push(id);
      return id === allowed;
    }, 2);
    assert.deepEqual(hits.map(hit => hit.messageId), [first, second]);
    assert.deepEqual(checked, [hidden, allowed]);
  }
  const plan = store.db.prepare("EXPLAIN QUERY PLAN " + sql).all().map(row => row.detail);
  assert.doesNotMatch(plan.join("\n"), /TEMP B-TREE FOR ORDER BY/);
});

test("private search returns each matching request or reply once across the sparse lookup threshold", t => {
  const store = new Store(":memory:");
  t.after(() => store.close());
  const bot = store.createBot("Guide", "Assist.");
  const chat = () => store.createConversation(bot.id, localAdmin.userId).id;
  const older = chat(), active = chat();
  function seed(input, output) {
    const { run } = store.enqueue(bot.id, older, input, randomUUID(), localAdmin);
    const lease = store.claim();
    store.finish(run.id, "succeeded", output, null);
    store.releaseRunLease(lease);
    return run.id;
  }
  const both = seed("Mercury 交付", "Mercury 交付");
  const reply = seed("Question", "Mercury 交付");
  const request = seed("Mercury 交付", "Answer");
  const { run } = store.enqueue(bot.id, active, "Recall", randomUUID(), localAdmin);
  store.claim();
  const find = (query, extra = {}) => store.previousTurns(run.id, { query, candidates: true, ...extra }).map(t => t.id);
  for (let count = 4; count <= 129; count++) {
    if ([4, 128, 129].includes(count)) {
      for (const query of ["mercury", "交付"]) {
        assert.deepEqual(find(query), [request, reply, both]);
        assert.deepEqual(find(query, { session: active }), []);
        assert.deepEqual(find(query, { current: true }), []);
      }
    }
    if (count < 129) store.conversations.insert({ conversationId: active, text: "Mercury 交付",
      authorId: localAdmin.userId, authorName: "Owner", authorKind: "user" });
  }
  assert.deepEqual(find("absent"), []);
});

test("alternate searches reserve room for late hits even after a broad query overflows", async t => {
  const { search } = await import("../../packages/session-search/dist/rank.js");
  const rows = Array.from({ length: 1000 }, (_, i) => ({
    id: String(i), session: String(i), input: i === 1 ? "blue amber" : "blue", output: "",
  }));
  const calls = [];
  const page = await search((_, { query }) => {
    calls.push(query);
    if (query === "blue") return [...rows, { ...rows[0], id: "overflow" }];
    if (query === "duplicate") return [rows[0]];
    return [{ ...rows[0], id: query, session: query, input: query }];
  }, undefined, "run", { query: "blue", alternates: ["duplicate", "extra", "amber"] }, t.signal);
  assert.deepEqual(calls, ["blue", "duplicate", "extra", "amber"]);
  assert.ok(page.turns.some(t => t.id === "amber"));
  assert.match(page.guidance, /Narrow/);
  assert.equal(page.turns[0].id, "1");
  assert.equal(page.next_offset, 12);
});

test("partial search shares the rank window, reapplies filters and pages fresh evidence", async t => {
  const { search } = await import("../../packages/session-search/dist/rank.js");
  const filter = { session: "chat", query: "blue lantern", since: "2026-01-01", until: "2026-04-01" };
  const rows = Array.from({ length: 140 }, (_, i) => ({
    id: String(i), session: filter.session, input: "blue", output: String(i),
  }));
  let ranked, revoked = false;
  const find = (run, options) => {
    assert.equal(run, "run");
    assert.deepEqual(options, { ...filter, query: options.query, candidates: true });
    if (options.query === filter.query || revoked) return [];
    if (options.query === "lantern") return [{ ...rows[0], id: "lamp", input: "lantern", output: ranked ? "new" : "old" }];
    return ranked ? rows.slice(1) : rows;
  };
  const runtime = { async rankMemory(query, docs) {
    assert.equal(query, filter.query);
    assert.equal(docs.length, 100);
    assert.ok(docs[1].startsWith("lantern"));
    ranked = true;
    return [0, 0, -1, 500, 1, 1, 2, 3, 4, 5, 6, 7, 8];
  } };
  const page = offset => {
    ranked = false;
    return search(find, runtime, "run", filter, t.signal, offset, 3);
  };
  const first = await page(0);
  assert.equal(first.match, "related");
  assert.equal(first.turns[0].output, "new");
  assert.deepEqual(first.turns.map(t => t.id), ["lamp", "1", "2"]);
  assert.equal(first.next_offset, 3);
  const second = await page(first.next_offset);
  assert.deepEqual(second.turns.map(t => t.id), ["3", "4", "5"]);
  const last = await page(second.next_offset);
  assert.deepEqual(last.turns.map(t => t.id), ["6", "7"]);
  assert.equal(last.next_offset, undefined);
  revoked = true;
  assert.deepEqual((await page(3)).turns, []);
});

test("history pagination preserves literal matches within the inline and candidate budgets", async () => {
  const { historyPage } = await import("../../packages/session-search/dist/history-page.js");
  const matches = Array.from({ length: 1001 }, (_, i) => ({
    id: String(i), session: String(i % 3), input: "Aster " + "x".repeat(300), output: "y".repeat(300),
  }));
  const ids = [];
  let offset = 0;
  do {
    const page = historyPage(matches, "aster", offset, false, 100);
    assert.ok(JSON.stringify(page).length <= 48_000);
    assert.match(page.guidance, /Narrow/);
    assert.ok(page.turns.length > 0);
    ids.push(...page.turns.map(t => t.id));
    offset = page.next_offset;
  } while (offset !== undefined);
  assert.equal(ids.length, 1000);
  assert.equal(new Set(ids).size, 1000);
  assert.ok(!ids.includes("1000"));
  const duplicate = { ...matches[0], id: "another" };
  const page = historyPage([matches[0], duplicate, matches[1]], "aster", 0, false, 2);
  assert.deepEqual(page.turns.map(t => t.id), ["0", "1"]);
});

test("prior chat previews keep later sessions and matching evidence within the inline budget", async () => {
  const { historyPage } = await import("../../packages/session-search/dist/history-page.js");
  const matches = Array.from({ length: 14 }, (_, i) => ({
    id: String(i), session: "chat-" + i, at: "2026-03-16T00:00:00.000Z",
    input: "Delivery " + "x".repeat(250), output: "y".repeat(285) + " #" + String(i).padStart(2, "0"),
  }));
  const page = historyPage(matches, "delivery", 0, false, 50);
  assert.ok(JSON.stringify(page).length <= 48_000);
  assert.deepEqual(page.turns[10], matches[10]);
  assert.equal(page.next_offset, undefined);
  assert.deepEqual(page.turns, matches);
});

test("optional history ranking preserves the authorized page and excludes stale turns", async t => {
  const { sessionRanker } = await import("../../packages/session-search/dist/index.js");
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
  const { search } = await import("../../packages/session-search/dist/rank.js");
  const matches = ["a","b"].map(id => ({ id, input: "blue", output: id, session: id }));
  let authorized = matches;
  const controller = new AbortController();
  const ask = rank => search(() => authorized, undefined, "run", { query: "blue" }, controller.signal, 0, 12, rank);
  assert.deepEqual((await ask(async () => [])).turns, matches);
  assert.deepEqual((await ask(async () => { authorized = []; throw new Error("offline"); })).turns, []);
  authorized = matches;
  await assert.rejects(ask(async () => { controller.abort(); return [1]; }), { name: "AbortError" });
});

test("same-room group history search reaches beyond 32 messages with speaker attribution, alternates RRF, as_of recency and strict isolation", async t => {
  const store = new Store(":memory:");
  t.after(() => store.close());
  const { userId } = localAdmin;
  const bot = store.createBot("Analyst", "Assist.");
  const peer = store.createBot("OpsBot", "Assist.");
  const otherUser = store.access.createUser("OtherMember");
  const room = store.groups.create("LaunchRoom", userId);
  const otherRoom = store.groups.create("SecretRoom", userId);
  store.groups.addMember(room.id, "bot", bot.id);
  store.groups.addMember(room.id, "bot", peer.id);
  store.groups.addMember(otherRoom.id, "bot", bot.id);
  store.groups.addMember(otherRoom.id, "user", otherUser.id);

  // Seed private conversation + other room messages that must NEVER leak into LaunchRoom.
  const priv = store.createConversation(bot.id, userId);
  const privRun = store.enqueue(bot.id, priv.id, "Private secret zebra token", randomUUID(), localAdmin).run;
  const privLease = store.claim();
  store.finish(privRun.id, "succeeded", "Private zebra noted.", null);
  store.releaseRunLease(privLease);
  store.groups.insert(otherRoom.id, "user", userId, "Owner", "Other room zebra launch checklist", [], null, null);

  // Seed 42 messages in LaunchRoom (> 32-message context cliff) with distinct speakers, reply link, and long clipped message.
  const longDetail = "部署回滚手册核心步骤: " + "第一步检查数据库连接池状态。".repeat(25) + " TAIL_MARKER_99";
  const earlyHuman = store.groups.insert(room.id, "user", userId, "Alice", "Early status update: zebra launch checklist signed off by finance.", [], null, null);
  const earlyBot = store.groups.insert(room.id, "bot", peer.id, "OpsBot", longDetail, [], null, null, "chat", [], earlyHuman.id);
  const earlyMay = store.groups.insert(room.id, "user", userId, "Alice", "Staging quota is 500 req/s for Project Mercury.", [], null, null);
  const midJune = store.groups.insert(room.id, "bot", peer.id, "OpsBot", "Staging quota is 800 req/s for Project Mercury.", [], null, null);
  // Set deterministic timestamps to test soft as_of recency without hard-dropping older turns.
  store.db.prepare("UPDATE messages SET at = ? WHERE id = ?").run("2026-05-01T10:00:00.000Z", earlyMay.id);
  store.db.prepare("UPDATE messages SET at = ? WHERE id = ?").run("2026-06-15T10:00:00.000Z", midJune.id);
  for (let i = 0; i < 40; i++) {
    store.groups.insert(room.id, "user", userId, "Alice", "Routine standup filler message #" + i, [], null, null);
  }

  // Triggering message at sequence > 44, plus a message posted AFTER the trigger.
  const { dispatch } = store.postGroup(room.id, "What was our earlier zebra checklist and rollback guide?", [bot.id], null, randomUUID(), localAdmin);
  const runId = dispatch.runs[0].id;
  store.claim();
  const afterTrigger = store.groups.insert(room.id, "user", userId, "Alice", "Post-trigger zebra note that must stay hidden", [], null, null);

  let provider;
  sessionSearchPlugin.activate({
    require: () => store,
    get: () => undefined,
    contribute: (_s, p) => { provider = p; },
  });

  const scope = store.toolScope(runId);
  const defs = provider.definitions(scope);
  const searchTool = defs.find(d => d.definition.name === "search_sessions");
  const readTool = defs.find(d => d.definition.name === "read_session_turn");
  assert.ok(searchTool && readTool);

  const callSearch = async args => JSON.parse((await provider.execute(searchTool, args, { runId, signal: t.signal })).content);
  const callRead = async args => JSON.parse((await provider.execute(readTool, args, { runId, signal: t.signal })).content);

  // 1. Recall message beyond the 32-message cliff with accurate speaker attribution and zero leaks.
  const zebra = await callSearch({ query: "zebra" });
  assert.equal(zebra.turns.length, 1);
  assert.equal(zebra.turns[0].id, earlyHuman.id);
  assert.equal(zebra.turns[0].authorKind, "user");
  assert.equal(zebra.turns[0].authorName, "Alice");
  assert.ok(!zebra.turns.some(m => m.id === afterTrigger.id));

  // 2. Bilingual / synonym alternates RRF finds Chinese rollback guide & preserves replyToMessageId + clipping + pagination.
  const rollback = await callSearch({
    query: "how to revert deployment",
    alternates: ["部署回滚", "rollback manual"],
  });
  assert.equal(rollback.turns[0].id, earlyBot.id);
  assert.equal(rollback.turns[0].authorKind, "bot");
  assert.equal(rollback.turns[0].authorName, "OpsBot");
  assert.equal(rollback.turns[0].replyToMessageId, earlyHuman.id);
  assert.equal(rollback.turns[0].clipped, true);

  const fullRead = await callRead({ id: earlyBot.id, offset: 0 });
  assert.equal(fullRead.turns.length, 1);
  assert.match(fullRead.turns[0].text, /TAIL_MARKER_99/);
  assert.equal(fullRead.turns[0].authorKind, "bot");
  assert.equal(fullRead.turns[0].authorName, "OpsBot");

  // 3. Soft as_of recency prefers on-or-before as_of without hard-dropping older relevant messages.
  const asOfMay = await callSearch({ query: "Project Mercury", as_of: "2026-05-10" });
  assert.equal(asOfMay.turns.length, 2);
  assert.equal(asOfMay.turns[0].id, earlyMay.id);
  const asOfJune = await callSearch({ query: "Project Mercury", as_of: "2026-06-20" });
  assert.equal(asOfJune.turns.length, 2);
  assert.equal(asOfJune.turns[0].id, midJune.id);

  // 4. scope: "other" is denied in group mode; searching never auto-captures memories.
  assert.deepEqual((await callSearch({ query: "zebra", scope: "other" })).turns, []);
  assert.deepEqual(store.listMemories(bot.id), []);

  // 5. Isolation: non-member user, triggerSource, hostExecution, disabled memory cannot see tools.
  assert.deepEqual(provider.definitions({ ...scope, userId: otherUser.id }), []);
  assert.deepEqual(provider.definitions({ ...scope, triggerSource: "schedule" }), []);
  assert.deepEqual(provider.definitions({ ...scope, hostExecution: {} }), []);
  store.setMemoryEnabled(bot.id, false);
  assert.deepEqual(provider.definitions(scope), []);
  assert.deepEqual((await callSearch({ query: "zebra" })).turns, []);
  store.setMemoryEnabled(bot.id, true);

  // 6. Membership revocation before a follow-up read denies access immediately.
  store.groups.removeMember(room.id, "bot", bot.id);
  assert.deepEqual((await callRead({ id: earlyBot.id })).turns, []);
  assert.deepEqual((await callSearch({ query: "zebra" })).turns, []);
});

test("long private and group previews preserve UTF-16 clipping and details page by code point", t => {
  const store = new Store(":memory:");
  t.after(() => store.close());
  const owner = localAdmin.userId;
  const bot = store.createBot("Archive", "Help.");
  const older = store.createConversation(bot.id, owner);
  const current = store.createConversation(bot.id, owner);
  const group = store.groups.create("Archive", owner);
  store.groups.addMember(group.id, "bot", bot.id);
  const input = "👋界".repeat(2000) + " needle " + "👩‍🔧".repeat(900);
  const output = "a".repeat(3999) + "🚀" + "b".repeat(4000);
  const prior = store.enqueue(bot.id, older.id, input, randomUUID()).run;
  const lease = store.claim();
  store.finish(prior.id, "succeeded", output, null);
  store.releaseRunLease(lease);
  const active = store.enqueue(bot.id, current.id, "Recall", randomUUID()).run;
  store.claim();
  const post = store.conversations.insert({ conversationId: group.id, authorKind: "user", authorId: owner, authorName: "Owner", text: input });
  const room = store.postGroup(group.id, "Recall", [bot.id], null, randomUUID(), localAdmin).dispatch.runs[0];
  assert.equal(store.claim().id, room.id);

  const filter = { query: "needle", candidates: true };
  const [turn] = store.previousTurns(active.id, filter);
  const [message] = store.previousGroupMessages(room.id, filter);
  const start = input.indexOf("needle") - 80;
  assert.equal(turn.input, input.slice(start, start + 320));
  assert.equal(message.text, turn.input);
  assert.equal(turn.output, output.slice(0, 320));
  assert.equal(message.clipped, true);
  assert.equal(turn.clipped, true);
  for (const offset of [0, 3999, 4000, 7999, 8000, 64000]) {
    const [detail] = store.previousTurns(active.id, { id: prior.id, offset });
    const [entry] = store.previousGroupMessages(room.id, { id: post.id, offset });
    const page = text => Array.from(text).slice(offset, offset + 4000).join("");
    assert.equal(detail.input, page(input));
    assert.equal(detail.output, page(output));
    assert.equal(entry.text, page(input));
    assert.equal(detail.next_offset, offset < 4000 ? offset + 4000 : undefined);
    assert.equal(entry.next_offset, Array.from(input).length > offset + 4000 ? offset + 4000 : undefined);
  }
  assert.deepEqual(store.previousGroupMessages(room.id, { id: prior.id }), []);
  assert.deepEqual(store.previousTurns(active.id, { id: post.id }), []);
});

test("history balances the strongest matches with different sessions before paging", async () => {
  const { historyPage } = await import("../../packages/session-search/dist/history-page.js");
  const rows = ["a", "a", "a", "b", "c", "d", "e"].map((session, i) => ({
    id: String(i), session, input: "Orchid ".repeat(7 - i), output: "",
  }));
  const page = (offset, limit, scoped = false) => historyPage(rows, "orchid", offset, scoped, limit);
  assert.deepEqual(page(0, 3).turns.map(t => t.id), ["0", "3", "1"]);
  const full = page(0, 20).turns;
  assert.equal(new Set(full.map(t => t.id)).size, rows.length);
  assert.deepEqual(page(0, 2).turns.concat(page(2, 5).turns), full);
  assert.deepEqual(page(0, 20, true).turns, rows);
});

test("partial recall keeps alternate anchors in a bounded shared Core query and rechecks scope", async t => {
  const { search } = await import("../../packages/session-search/dist/rank.js");
  const opts = { session: "prior", query: "blue sky above the mountain and distant cabin",
    alternates: ["amber lantern", "paper notes"], since: "2026-03-01" };
  let refreshed = false, observed;
  const lookup = (run, filter) => {
    assert.equal(run, "run");
    assert.equal(filter.session, opts.session);
    assert.equal(filter.since, opts.since);
    const id = filter.query;
    if (!["blue", "amber", "paper"].includes(id) || (id === "blue" && refreshed)) return [];
    return [{ id, input: id, output: refreshed ? "current" : "old", session: "prior" }];
  };
  const page = await search(lookup, { async rankMemory(query, docs) {
    observed = [query.split(" "), docs];
    refreshed = true;
    return [0, 1, 2];
  } }, "run", opts, t.signal);
  assert.equal(page.match, "related");
  assert.deepEqual(observed[0].slice(0, 3), ["blue", "amber", "paper"]);
  assert.ok(observed[0].length <= 6);
  assert.equal(observed[1].length, 3);
  assert.deepEqual(page.turns.map(t => [t.id, t.output]), [["amber", "current"], ["paper", "current"]]);
});

test("partial recall can use alternate-only phrases without expanding timeline or detail requests", async t => {
  const { search } = await import("../../packages/session-search/dist/rank.js");
  let ranked = 0;
  const lookup = (_, { query }) => query === "amber" ? [{ id: "a", input: query, output: "color" }] : [];
  const runtime = { async rankMemory() { ranked++; return [0]; } };
  const page = await search(lookup, runtime, "run", { alternates: ["amber lantern"] }, t.signal);
  assert.equal(page.turns[0].id, "a");
  for (const filter of [{ session: "prior" }, { tool: "read", query: "amber lantern" },
    { session: "prior", around: "a" }, { query: "amber" }]) {
    await search(lookup, runtime, "run", filter, t.signal);
  }
  assert.equal(ranked, 1);
});

test("related history uses Core bigrams for an unspaced phrase", async t => {
  const { search } = await import("../../packages/session-search/dist/rank.js");
  const lookup = (_, { query }) => query === "图书" ? [{ id: "book", input: query, output: "借阅" }] : [];
  const page = await search(lookup, { async rankMemory(query) {
    assert.ok(query.split(" ").includes("图书"));
    return [0];
  } }, "run", { query: "上海图书馆" }, t.signal);
  assert.equal(page.match, "related");
  assert.equal(page.turns[0].id, "book");
});
