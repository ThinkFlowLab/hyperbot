import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { AgentCoreMemoryRecall } from "../packages/agent-core/dist/index.js";
import { groupHits, resolveNote } from "../packages/execution/dist/group-memory.js";
import { BotMemorySearch } from "../packages/execution/dist/memory-search.js";
import { Store } from "../packages/persistence/dist/store.js";
import { localAdmin } from "../packages/persistence/dist/access.js";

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

test("adoption keeps ordered evidence and stops at another subject, unsafe content or a stale proposal", async () => {
  const { confirmedProposal, eligibleStatements } = await import("../packages/persistence/dist/memory-eligibility.js");
  const now = new Date();
  const msg = (id, text, fields) => ({ id, text, authorId: "owner", authorKind: "user", groupId: "room",
    at: now.toISOString(), ...fields });
  const approve = msg("c", "大家一致同意，正式按刚才的方案执行。");
  const propose = msg("a", "我提议，白鹭项目的审批人统一由宋工负责。", { authorId: "peer" });
  const adopt = (...prev) => confirmedProposal(approve, () => prev, id => id !== "gone");
  assert.deepEqual(eligibleStatements(propose.text, true), []);
  assert.deepEqual(adopt(msg("b", "没问题。"), msg("reply", "无关内容", { authorKind: "bot" }), propose), {
    text: "团队正式约定，白鹭项目的审批人统一由宋工负责。", evidenceIds: ["a", "b", "c"],
  });
  assert.equal(confirmedProposal(msg("c", "那就定在周二。"), () =>
    [msg("a", "白鹭项目验收时间定在什么时候？")], () => true).text, "团队正式约定，白鹭项目验收时间 / 那就定在周二。");
  for (const fields of [{ authorId: "gone" }, { groupId: "other" }, { authorSubjectKind: "service" },
    { at: new Date(+now - 901000).toISOString() }, { artifacts: [{}] }, { replyTo: {} }, { source: "webhook" },
    { text: "建议团队使用保密方案。" }, { text: "我提议，团队停止记录，不要保存。" },
    { text: "建议团队改用密码。" }, { text: "建议团队周三或者周四。" }]) {
    assert.equal(adopt({ ...propose, ...fields }), undefined);
  }
  for (const text of ["不同意。", "接下来讨论别的项目。", "建议改成另一个方案。"]) {
    assert.equal(adopt(msg("b", text), propose), undefined);
  }
  assert.equal(confirmedProposal(msg("c", "暂时就这样"), () => [propose], () => true), undefined);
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
