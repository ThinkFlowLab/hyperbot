import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { KeywordMemories, RecentTurns } from "../../packages/core/dist/index.js";
import { createApi } from "../../packages/http/dist/api.js";
import { AgentCoreMemoryRecall } from "../../packages/agent-core/dist/index.js";
import { groupHits, resolveNote } from "../../packages/execution/dist/group-memory.js";
import { BotMemorySearch } from "../../packages/execution/dist/memory-search.js";
import { searchCandidates } from "../../packages/memory/dist/index.js";
import { Store } from "../../packages/persistence/dist/store.js";
import { localAdmin } from "../../packages/persistence/dist/access.js";
import { modelReply, startFakeModel } from "../support/openai.mjs";
import { HyperbotClient } from "../../packages/sdk/dist/index.js";
import { launchStack } from "../support/process.mjs";

const { userId } = localAdmin;

test("native peer search scopes grants before ranking and rechecks revisions at delivery", async t => {
  const store = new Store(":memory:");
  t.after(() => store.close());
  const [a, b, botId] = ["A", "B", "Reader"].map(name => store.createBot(name, "Assist").id);
  const [room, other] = ["one", "two"].map(name => store.groups.create(name, userId).id);
  for (const id of [room, other]) for (const bot of [a, b, botId]) store.groups.addMember(id, "bot", bot);
  const source = { kind: "manual", groupId: room, userId, runId: null, actionId: null };
  const shared = { visibility: "shared" };
  const target = store.addMemory(a, "Kestrel incident owner Dana", { ...shared, tags: ["helpdesk"] }, source);
  const extra = store.addMemory(b, "Kestrel runbook in binder seven", shared, source);
  store.addMemory(a, "Kestrel private");
  store.addMemory(b, "Kestrel unscoped", shared);
  store.addMemory(b, "Kestrel closed", shared, { ...source, fact: { key: "owner", state: "ended" } });
  for (let i = 0; i < 145; i++) {
    store.addMemory(a, "Kestrel incident owner other room " + i, shared, { ...source, groupId: other });
    store.addMemory(b, "Filing request " + i, shared, source);
  }
  const retriever = new AgentCoreMemoryRecall({});
  const { dispatch } = store.postGroup(room, "Kestrel", [botId], null, randomUUID(), localAdmin);
  store.claim();
  const scope = store.toolScope(dispatch.runs[0].id);
  const lookup = (query, s = scope) => groupHits(store, store, retriever, s, query, t.signal);
  const unavailable = { searchGroupMemories() { throw new Error("offline"); } };
  assert.deepEqual(await groupHits(store, unavailable, retriever, scope, "Kestrel", t.signal), []);
  await assert.rejects(groupHits(store, unavailable, retriever, scope, "Kestrel", AbortSignal.abort()), { name: "AbortError" });
  const tool = new BotMemorySearch(store, store, retriever);
  const offer = tool.definitions(scope).find(t => t.definition.name === "search_bot_memory");
  const result = await tool.execute(offer, { query: "Kestrel" }, { ...scope, signal: t.signal });
  assert.deepEqual(new Set(result.memoryReferences.map(r => r.text)), new Set([target.text, extra.text]));
  assert.equal((await lookup("helpdesk"))[0].text, target.text);
  assert.deepEqual(await lookup("Kestrel", { ...scope, groupId: null }), []);
  assert.deepEqual(await lookup("Kestrel", { ...scope, userId: "unknown" }), []);
  assert.deepEqual(await lookup("Kestrel", { ...scope, triggerSource: "hook" }), []);
  assert.deepEqual(await lookup("Kestrel", { ...scope, hostExecution: {} }), []);
  assert.deepEqual(store.listMemories(botId), []);
  const ref = result.memoryReferences.find(r => r.text === target.text);
  const validate = () => resolveNote(store, store, retriever, scope, ref.id);
  assert.equal(validate().length, 1);
  const pending = lookup("helpdesk");
  store.groups.removeMember(room, "bot", a);
  assert.deepEqual(await pending, []);
  assert.deepEqual(validate(), []);
  store.groups.addMember(room, "bot", a);
  store.setMemoryEnabled(botId, false);
  assert.deepEqual(validate(), []);
  store.setMemoryEnabled(botId, true);
  store.setMemoryEnabled(a, false);
  assert.deepEqual(await lookup("helpdesk"), []);
  store.setMemoryEnabled(a, true);
  assert.equal(validate().length, 1);
  store.updateMemory(a, target.id, { expectedVersion: 1, text: "Kestrel contact Morgan" }, source);
  assert.deepEqual(validate(), []);
  assert.equal((await lookup("Morgan"))[0].version, 2);
  store.deleteMemory(a, target.id);
  assert.deepEqual(await lookup("Morgan"), []);
});

test("ambiguous subsets abstain, shared subjects and exact broad queries remain searchable", async t => {
  const retriever = new AgentCoreMemoryRecall({});
  const notes = ["Vega rotation Monday", "Deneb rotation Friday"].map(text => ({ text, tags: [], botId: "a" }));
  const rank = query => retriever.rankGroup({ query, notes, signal: t.signal });
  assert.deepEqual(await rank("Sirius rotation"), []);
  assert.deepEqual(await rank("which rotation"), [0, 1]);
  assert.equal((await rank("When is the Deneb rotation?"))[0], 1);
  assert.deepEqual(await rank("lunch"), []);
});

test("application uses only the native Worker for opt-in decisions and peer recall", { timeout: 60000 }, async t => {
  const record = "团队正式约定每周三进行清水项目复盘。";
  const english = "We decided to use UTC for all release schedules.";
  const seen = [], extracted = [], reviews = [];
  const suggestion = "我提议，白鹭项目的审批人统一由宋工负责。";
  const approval = "大家一致同意，正式按刚才的方案执行。";
  const model = await startFakeModel(t, (body, response) => {
    const input = body.messages.findLast(m => m.role === "user").content;
    const classify = body.messages.some(m => m.role === "system" && m.content.includes("standing decisions"));
    // Agent Core checks the new decision against the existing one before writing.
    if (body.messages.length === 1 && input.includes(english) && input.includes("related_infos")) {
      return modelReply(response, body, { role: "assistant", content: JSON.stringify([
        { info_id: "new", info_text: english, result: "none", related_infos: {} },
      ]) }, { id: randomUUID(), model: "fixture" });
    }
    if (body.messages.some(m => m.role === "system" && (m.content.includes("PROPOSAL") || m.content.includes("adoptPrevious")))) {
      const review = JSON.parse(input);
      reviews.push(review);
      const decision = Array.isArray(review)
        ? { chain: [...review.slice(0, -2).map(() => "OLDER"), "PROPOSAL", "FINAL"] }
        : { adoptPrevious: true };
      return modelReply(response, body, { role: "assistant", content: JSON.stringify(decision) },
        { id: randomUUID(), model: "fixture" });
    }
    if (classify) {
      const statements = JSON.parse(input);
      const labels = statements.map(text => text === approval ? "ADOPT" : [record, english].includes(text) ? "RULE" : "SKIP");
      extracted.push(statements);
      return modelReply(response, body, { role: "assistant", content: JSON.stringify({ labels }) },
        { id: randomUUID(), model: "fixture" });
    }
    if (body.messages.some(m => m.role === "system" && m.content.includes("Verify group memory"))) {
      return modelReply(response, body, { role: "assistant", content: '{"approved":true,"aliases":{"0":["总结会","密钥","bad!"]}}' },
        { id: randomUUID(), model: "fixture" });
    }
    seen.push(input.startsWith("{") ? JSON.parse(input).bot_notes : []);
    modelReply(response, body, { role: "assistant", content: "OK" }, { id: randomUUID(), model: "fixture" });
  });
  const { client, server } = await launchStack(t, { profile: "application", database: ":memory:", model: { ...model, name: "fixture" },
    env: { server: { LLMBOTS_API_KEY: "", HYPERBOT_JIUWEN_PYTHON: "/absent", HYPERBOT_JIUWEN_BGE_PATH: "/absent" } } });
  const a = (await client.createBot("Planner", "Assist")).id;
  const b = (await client.createBot("Reviewer", "Assist")).id;
  const room = (await client.createGroup("Planning")).id;
  for (const id of [a, b]) await client.addGroupMember(room, "bot", id);
  const post = async (input, bot, key = randomUUID()) => {
    const { runs } = await client.postGroupMessage(room, { input, mentionedBotIds: bot ? [bot] : [] }, key);
    assert.equal((await client.waitForRun(runs[0].id, undefined, t.signal)).state, "succeeded");
  };
  await post("团队正式约定每月核算。", a);
  await client.setMemoryCapture(a, true);
  await post("本群正式约定保密，不要保存。", a);
  const key = randomUUID();
  await post(record, a, key);
  await post(record, a, key);
  for (let i = 0; i < 200 && !(await client.listMemories(a)).length; i++) await sleep(30);
  const saved = await client.listMemories(a);
  assert.equal(saved.length, 1);
  assert.equal(saved[0].createdFrom.groupId, room);
  assert.equal(saved[0].visibility, "shared");
  assert.deepEqual(saved[0].tags, ["captured", "总结会"]);
  assert.deepEqual(extracted, [[record]]);
  await post("清水项目复盘", b);
  assert.deepEqual(seen.at(-1), [record]);
  await client.removeGroupMember(room, "bot", a);
  const [decision] = await client.listGroupDecisions(room);
  const user = await client.createUser("Peer");
  const app = await client.createApplication("Group reader", ["groups"]);
  const peer = new HyperbotClient(server.address, await client.issueAppCredential(app.id, user.id));
  await client.addGroupMember(room, "user", user.id);
  await assert.rejects(peer.listGroupDecisions(room), { status: 404 });
  await assert.rejects(peer.deleteGroupDecision(room, decision.id, 1), { status: 404 });
  assert.equal(decision.id, saved[0].id);
  const other = (await client.createGroup("Other")).id;
  await assert.rejects(client.deleteGroupDecision(other, decision.id, 1), { status: 404 });
  await assert.rejects(client.deleteGroupDecision(room, decision.id, 2), { status: 409 });
  await post("清水项目复盘", b);
  assert.deepEqual(seen.at(-1), [record]);
  await client.deleteGroupDecision(room, decision.id, 1);
  assert.deepEqual(await client.listGroupDecisions(room), []);
  assert.deepEqual(await client.listMemories(b), []);

  // Two distinct humans. The proposing member can neither adopt nor revoke.
  await client.setMemoryCapture(b, true);
  const proposal = await peer.postGroupMessage(room, {
    input: suggestion, mentionedBotIds: [b],
  }, randomUUID());
  await peer.waitForRun(proposal.runs[0].id, undefined, t.signal);
  assert.deepEqual(await client.listGroupDecisions(room), []);
  await post(approval, b);
  for (let i = 0; i < 200 && !(await client.listGroupDecisions(room)).length; i++) await sleep(30);
  const [adopted] = await client.listGroupDecisions(room);
  assert.equal(adopted.text, suggestion + "\n" + approval);
  assert.equal(reviews.length, 1);
  const review = reviews[0];
  assert.deepEqual(Array.isArray(review) ? review.slice(-2) : [...review.history, review.current], [suggestion, approval]);
  assert.equal(adopted.createdFrom.evidenceIds.length, 2);
  assert.equal(adopted.createdFrom.evidenceIds[0], proposal.message.id);

  // The recorder can leave before another Bot needs the decision.
  await post(english);
  for (let i = 0; i < 200 && (await client.listGroupDecisions(room)).length < 2; i++) await sleep(30);
  assert.deepEqual((await client.listGroupDecisions(room)).filter(note => note.text === english).map(note => note.botId), [b]);
  await client.removeGroupMember(room, "bot", b);
  await client.addGroupMember(room, "bot", a);
  await post("release schedules", a);
  assert.ok(seen.at(-1).includes(english));

  // Exact same query, same recorder, different audiences.
  await client.addGroupMember(other, "bot", b);
  const query = "release schedules";
  const separate = await client.postGroupMessage(other, { input: query, mentionedBotIds: [b] }, randomUUID());
  assert.equal((await client.waitForRun(separate.runs[0].id, undefined, t.signal)).state, "succeeded");
  assert.deepEqual(seen.at(-1), []);
  const personal = await client.sendMessage((await client.createConversation(b)).id, query, randomUUID());
  assert.equal((await client.waitForRun(personal.id, undefined, t.signal)).state, "succeeded");
  assert.deepEqual(seen.at(-1), []);
});

test("group evidence excludes secrets and unsafe history without guessing intent", async () => {
  const { groupEvidence, eligibleStatements } = await import("../../packages/persistence/dist/memory-eligibility.js");
  const now = new Date();
  const msg = (id, text, fields) => ({ id, text, authorId: "owner", authorKind: "user", groupId: "room",
    at: now.toISOString(), ...fields });
  const approve = msg("c", "大家一致同意，正式按刚才的方案执行。");
  const propose = msg("a", "我提议，白鹭项目的审批人统一由宋工负责。", { authorId: "peer" });
  const prior = (...prev) => groupEvidence(approve, prev, id => id !== "gone");
  for (const text of ["我们决定每周五复盘。", "Für die Freigabe gilt das Vier-Augen-Prinzip.", propose.text,
    "Have we decided to use UTC?", "我建议我们决定以后每周五复盘。", "暂时就这样"]) {
    assert.deepEqual(eligibleStatements(text, true), [text]);
  }
  for (const text of ["We decided to use UTC. Do not save this.", "我们决定保密，不要保存。"]) {
    assert.deepEqual(eligibleStatements(text, true), []);
  }
  assert.deepEqual(prior(msg("b", "没问题。"), msg("reply", "无关内容", { authorKind: "bot" }), propose),
    [{ id: "b", text: "没问题。" }, { id: "a", text: propose.text }]);
  for (const fields of [{ authorId: "gone" }, { groupId: "other" }, { authorSubjectKind: "service" },
    { at: new Date(+now - 901000).toISOString() }, { artifacts: [{}] }, { replyTo: {} }, { source: "webhook" },
    { text: "建议团队使用保密方案。" }, { text: "我提议，团队停止记录，不要保存。" }, { text: "建议团队改用密码。" }]) {
    assert.deepEqual(prior({ ...propose, ...fields }, propose), []);
  }
  assert.equal(prior(...Array(7).fill(propose)).length, 4);
});

test("only owner decisions survive recorder exit and cross-Bot corrections preserve the journal", async t => {
  const { createMemoryCaptureRunner } = await import("../../packages/execution/dist/index.js");
  const store = new Store(":memory:");
  const [a, b, reader] = ["A", "B", "Reader"].map(name => store.createBot(name, "Assist").id);
  const groupId = store.groups.create("Team", userId).id;
  for (const bot of [a, b, reader]) store.groups.addMember(groupId, "bot", bot);
  store.setMemoryCapture(a, true);
  store.setMemoryCapture(b, true);
  const retriever = new AgentCoreMemoryRecall({});
  const scope = { userId, groupId, botId: reader };
  const lookup = () => groupHits(store, store, retriever, scope, "Falcon", t.signal);
  const initial = "Our team agreed to hold Falcon reviews on Monday.";
  const change = "Our team agreed to change Falcon reviews to Friday.";
  const failures = [];
  const runner = createMemoryCaptureRunner(store, store, {
    id: "proposal", version: "1", extract: () => [], extractGroup: text => [text],
    reviewGroup: async (text, prior) => {
      assert.equal(prior.length, 1);
      return { kind: "replace", index: 0 };
    },
  })({ report(run) { failures.push(run); } });
  t.after(async () => { await runner.stop(); store.close(); });
  runner.start();
  async function post(bot, input) {
    const { dispatch } = store.postGroup(groupId, input, [bot], null, randomUUID(), localAdmin);
    const claim = store.claim();
    const id = dispatch.runs[0].id;
    store.finish(id, "succeeded", "OK", null);
    store.releaseRunLease(claim);
    for (let i = 0; i < 100 && store.db.get("SELECT 1 FROM memory_capture_jobs"); i++) await sleep(15);
    assert.deepEqual(failures, []);
    return id;
  }
  const created = await post(a, initial);
  const [original] = store.groupDecisions(groupId);
  assert.equal(original.createdFrom.runId, created);
  assert.equal(original.createdFrom.ownership, "group");
  const ref = (await lookup())[0].id;
  store.groups.removeMember(groupId, "bot", a);
  store.setMemoryEnabled(a, false);
  assert.equal((await lookup())[0].text, initial);
  const updated = await post(b, change);
  assert.deepEqual(resolveNote(store, store, retriever, scope, ref), []);
  assert.equal(store.groupDecisions(groupId).length, 1);
  const [current] = store.groupDecisions(groupId);
  assert.equal(current.id, original.id);
  assert.equal(current.version, 2);
  assert.equal(current.updatedFrom.runId, updated);
  assert.equal((await lookup())[0].text, change);
  store.groups.removeMember(groupId, "bot", reader);
  assert.deepEqual(await lookup(), []);
  store.groups.addMember(groupId, "bot", reader);
  assert.equal(store.listMemories(b).length, 0);
  assert.equal(store.listMemories(reader).length, 0);
  assert.equal(store.deleteMemoryIfVersion(a, original.id, 1), "conflict");
  assert.equal(store.deleteMemoryIfVersion(a, original.id, 2), true);
  await post(b, initial);
  await post(b, change);
  assert.deepEqual(await lookup(), []);
  assert.deepEqual(store.groupDecisions(groupId), []);
});

test("late or unauthorized replacements cannot supersede a newer decision", t => {
  const store = new Store(":memory:");
  t.after(() => store.close());
  const a = store.createBot("A", "Assist").id;
  const b = store.createBot("B", "Assist").id;
  const room = store.groups.create("Team", userId).id;
  const other = store.groups.create("Other", userId).id;
  for (const id of [room, other]) for (const bot of [a, b]) store.groups.addMember(id, "bot", bot);
  const run = (bot, groupId = room) => {
    const { dispatch } = store.postGroup(groupId, "Our team agreed to review.", [bot], null, randomUUID(), localAdmin);
    const claim = store.claim();
    const runId = dispatch.runs[0].id;
    store.finish(runId, "succeeded", "OK", null);
    store.releaseRunLease(claim);
    return { kind: "agent", ownership: "group", groupId, userId, runId, actionId: null };
  };
  const delayed = run(b);
  store.reconcileCapturedMemories(a, [{ text: "Our team agreed on Friday." }], run(a));
  const [record] = store.groupDecisions(room);
  const replace = (source, version = 1, id = record.id) => store.reconcileCapturedMemories(b, [{
    text: "Our team agreed on Sunday.", replace: { id, version },
  }], source);
  replace(delayed);
  replace(run(b, other));
  replace({ ...run(b), userId: "other" });
  replace(run(b), 2);
  assert.deepEqual(store.groupDecisions(room), [record]);
  store.updateMemory(a, record.id, { pinned: true }, { kind: "manual", userId, actionId: null, runId: null });
  replace(run(b), 2);
  assert.equal(store.groupDecisions(room)[0].text, record.text);
  assert.deepEqual(store.groupDecisions(other), []);
});

test("embedded hosts without a memory adapter omit room decision routes", async t => {
  const store = new Store(":memory:");
  const app = createApi({ store, token: randomUUID(), runtime: {}, logger: false,
    compressor: new RecentTurns(), retriever: new KeywordMemories() });
  t.after(() => app.close());
  await app.ready();
  assert.equal(app.hasRoute({ method: "GET", url: "/v1/groups/:id/decisions" }), false);
  assert.equal(app.hasRoute({ method: "DELETE", url: "/v1/groups/:id/decisions/:decisionId" }), false);
});

test("distinct-term coverage bucketing prevents a long CJK compound from outranking multi-entity matches", async t => {
  const store = new Store(":memory:");
  t.after(() => store.close());
  const botId = store.createBot("Indexer", "Assist").id;
  const singleLong = store.addMemory(botId, "数据库备份恢复策略文档已归档在共享目录");
  const multiEntity = store.addMemory(botId, "数据库备份由王工负责巡检");
  const entries = store.listMemories(botId, 20);
  const candidates = searchCandidates("数据库备份恢复策略 王工", entries, botId, false);
  assert.equal(candidates[0].id, multiEntity.id);
  assert.equal(candidates[1].id, singleLong.id);

  const retriever = new AgentCoreMemoryRecall({});
  const notes = [
    { botId: "a", text: "数据库备份恢复策略文档已归档在共享目录", tags: [] },
    { botId: "b", text: "数据库备份由王工负责巡检", tags: [] },
  ];
  const ranked = await retriever.rankGroup({ query: "数据库备份恢复策略 王工", notes, signal: t.signal });
  assert.equal(ranked[0], 1);
});

test("search_bot_memory alternates RRF fuses bilingual paraphrases and enforces audience and version checks", async t => {
  const store = new Store(":memory:");
  t.after(() => store.close());
  const [writer, reader] = ["Writer", "Reader"].map(name => store.createBot(name, "Assist").id);
  const [room, other] = ["North", "South"].map(name => store.groups.create(name, userId).id);
  for (const id of [room, other]) for (const b of [writer, reader]) store.groups.addMember(id, "bot", b);
  const source = { kind: "manual", groupId: room, userId, runId: null, actionId: null };
  const freeze = store.addMemory(writer, "远航移动端的版本冻结时间为每周五下午四点。", { visibility: "shared" }, source);
  const backup = store.addMemory(writer, "Database backups are kept for 30 days.", { visibility: "shared" }, source);
  store.addMemory(writer, "远航移动端的版本冻结时间为每周三下午四点。", { visibility: "shared" }, { ...source, groupId: other });
  store.addMemory(writer, "Private code freeze note", { visibility: "private" });

  const retriever = new AgentCoreMemoryRecall({});
  const { dispatch } = store.postGroup(room, "check", [reader], null, randomUUID(), localAdmin);
  store.claim();
  const scope = store.toolScope(dispatch.runs[0].id);
  const tool = new BotMemorySearch(store, store, retriever);
  const offer = tool.definitions(scope).find(d => d.definition.name === "search_bot_memory");

  // Single-wording paraphrase misses without alternates; RRF with alternates recovers it with zero cross-room leaks.
  const miss = await tool.execute(offer, { query: "哪天开始不让再合并新功能？" }, { ...scope, signal: t.signal });
  assert.deepEqual(JSON.parse(miss.content).matches, []);
  const hitZh = await tool.execute(offer, {
    query: "哪天开始不让再合并新功能？",
    alternates: ["版本冻结", "code freeze"],
  }, { ...scope, signal: t.signal });
  assert.deepEqual(JSON.parse(hitZh.content).matches.map(m => m.text), [freeze.text]);

  // EN <-> ZH cross-language alternate recalls English note.
  const hitEn = await tool.execute(offer, {
    query: "数据最多能恢复到几天前？",
    alternates: ["database backups kept", "backup retention"],
  }, { ...scope, signal: t.signal });
  assert.deepEqual(JSON.parse(hitEn.content).matches.map(m => m.text), [backup.text]);

  // Input validation rejects >6 alternates, empty items, or overlong items.
  await assert.rejects(tool.execute(offer, { query: "freeze", alternates: ["a", "b", "c", "d", "e", "f", "g"] }, { ...scope, signal: t.signal }));
  await assert.rejects(tool.execute(offer, { query: "freeze", alternates: ["   "] }, { ...scope, signal: t.signal }));
  await assert.rejects(tool.execute(offer, { query: "freeze", alternates: ["x".repeat(129)] }, { ...scope, signal: t.signal }));

  // Mid-search version update invalidates stale ranking before delivery.
  const mutating = {
    ...retriever,
    async rankGroup(input) {
      const idx = await retriever.rankGroup(input);
      if (store.findMemories(writer, freeze.id)[0]?.version === 1) {
        store.updateMemory(writer, freeze.id, { expectedVersion: 1, text: "远航移动端的版本冻结时间为每周四下午两点。" }, source);
      }
      return idx;
    },
  };
  const staleTool = new BotMemorySearch(store, store, mutating);
  const stale = await staleTool.execute(offer, { query: "封版", alternates: ["版本冻结"] }, { ...scope, signal: t.signal });
  assert.deepEqual(JSON.parse(stale.content).matches, []);
});

test("the recorder uses its original name and only adopts proposals made after group opt-in", t => {
  const store = new Store(":memory:");
  t.after(() => store.close());
  store.configureMemoryCapture({ id: "capture", version: "1" }, true);
  const bot = store.createBot("Release Guide", "Assist").id;
  const room = store.groups.create("Team", userId).id;
  store.groups.addMember(room, "bot", bot);
  function post(input, beforeFinish) {
    store.postGroup(room, input, [bot], null, randomUUID(), localAdmin);
    const lease = store.claim();
    beforeFinish?.();
    store.finish(lease.id, "succeeded", "OK", null);
    store.releaseRunLease(lease);
    const job = store.claimMemoryCapture();
    if (!job) return;
    store.finishMemoryCapture(job);
    return store.memoryCaptureSource(job.runId);
  }
  assert.equal(post("Proposal: our team should move releases to Thursday."), undefined);
  store.setMemoryCapture(bot, true);
  assert.deepEqual(post("@Release Guide Approved.").evidence.history, []);
  const decision = "We decided to use UTC for releases.";
  assert.equal(post("@release guide, " + decision, () => store.updateBot(bot, userId, { name: "Guide" })).message, decision);
  assert.equal(post("@Guidebook We decided to use GMT.").message, "@Guidebook We decided to use GMT.");
  assert.equal(post("We decided to consult @Guide on releases.").message, "We decided to consult @Guide on releases.");
});

test("adoption checks the proposing member again after extraction", { timeout: 8000 }, async t => {
  const { createMemoryCaptureRunner } = await import("../../packages/execution/dist/index.js");
  const store = new Store(":memory:");
  const bot = store.createBot("Planner", "Assist").id;
  const peer = store.access.createUser("Proposer").id;
  const room = store.groups.create("Plans", userId).id;
  store.groups.addMember(room, "bot", bot);
  store.groups.addMember(room, "user", peer);
  store.setMemoryCapture(bot, true);
  const proposal = "How about requiring two signers on every build?";
  const approval = "We unanimously adopt that proposal.";
  const checked = [], failures = [];
  const runner = createMemoryCaptureRunner(store, store, {
    id: "membership", version: "1", extract: () => [],
    extractGroup(text, signal, model, grant, onTags, evidence) {
      checked.push([text, evidence.history]);
      evidence.adopt(0);
      store.groups.removeMember(room, "user", peer);
      return [];
    },
    reviewGroup: async () => ({ kind: "add" }),
  })({ report(run) { failures.push(run); } });
  t.after(async () => { await runner.stop(); store.close(); });
  for (const [author, text] of [[peer, proposal], [userId, approval]]) {
    const { dispatch } = store.postGroup(room, text, [bot], null, randomUUID(), { ...localAdmin, userId: author });
    const claim = store.claim();
    store.finish(dispatch.runs[0].id, "succeeded", "OK", null);
    store.releaseRunLease(claim);
  }
  runner.start();
  for (let i = 0; i < 100 && store.db.get("SELECT 1 FROM memory_capture_jobs"); i++) await sleep(15);
  assert.deepEqual(checked, [[approval, [proposal]]]);
  assert.deepEqual(failures, []);
  assert.deepEqual(store.groupDecisions(room), []);
});
