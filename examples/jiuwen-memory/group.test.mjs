import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { activateHyperbotProfile } from "../../packages/platform/dist/index.js";
import { BotMemorySearch } from "../../packages/execution/dist/memory-search.js";
import { groupHits, resolveNote } from "../../packages/execution/dist/group-memory.js";
import { localAdmin } from "../../packages/persistence/dist/access.js";
import { launchStack } from "../../tests/support/process.mjs";
import { startFakeModel, modelReply } from "../../tests/support/openai.mjs";

const profile = fileURLToPath(new URL("./group.json", import.meta.url));
const query = "蓝鲸项目的评审安排";
const decision = "蓝鲸项目固定每周三下午四点开评审会";

test("the receiving Bot gets a group decision only in its original room", async t => {
  const calls = [];
  const model = await startFakeModel(t, (body, response) => {
    const input = body.messages.findLast(m => m.role === "user").content;
    calls.push(input.startsWith("{") ? JSON.parse(input).bot_notes ?? [] : []);
    modelReply(response, body, { role: "assistant", content: "OK" }, { id: randomUUID(), model: "fixture" });
  });
  const { client } = await launchStack(t, { profile, database: ":memory:", model: { ...model, name: "fixture" } });
  const a = (await client.createBot("Planner", "Record project decisions")).id;
  const b = (await client.createBot("Reviewer", "Review documents")).id;
  const room = (await client.createGroup("Planning")).id;
  const other = (await client.createGroup("Unrelated")).id;
  for (const id of [room, other]) for (const bot of [a, b]) await client.addGroupMember(id, "bot", bot);
  await client.addMemory(a, "蓝鲸项目个人密码提示");
  await client.addMemory(a, "蓝鲸项目通用建议", { visibility: "shared" });
  const note = await client.addMemory(a, decision, { groupId: room });
  async function ask(groupId) {
    const run = groupId ? (await client.postGroupMessage(groupId, { input: query, mentionedBotIds: [b] }, randomUUID())).runs[0]
      : await client.sendMessage((await client.createConversation(b)).id, query, randomUUID());
    assert.equal(run.botId, b);
    assert.equal((await client.waitForRun(run.id, undefined, AbortSignal.timeout(15000))).state, "succeeded");
    return calls.at(-1);
  }
  assert.deepEqual(await ask(room), [decision]);
  assert.deepEqual(await client.listMemories(b), []);
  assert.deepEqual(await ask(other), []);
  assert.deepEqual(await ask(null), []);
  await client.setMemoryUse(a, false);
  assert.deepEqual(await ask(room), []);
  await client.setMemoryUse(a, true);
  await client.removeGroupMember(room, "bot", a);
  assert.deepEqual(await ask(room), []);
  await client.addGroupMember(room, "bot", a);
  const updated = "蓝鲸项目评审调整到周五。";
  await client.updateMemory(a, note.id, { text: updated, expectedVersion: 1 });
  assert.deepEqual(await ask(room), [updated]);
  await client.deleteMemory(a, note.id, 2);
  assert.deepEqual(await ask(room), []);
});

test("collective search rechecks source versions, membership, opt-out and group grants", async t => {
  const { host, execution } = await activateHyperbotProfile({ profile, database: ":memory:",
    worker: { url: "http://127.0.0.1:1", token: randomUUID() } });
  t.after(() => host.close());
  const { store, memories, retriever } = execution;
  const a = store.createBot("Planner", "Assist").id;
  const b = store.createBot("Reviewer", "Assist").id;
  const room = store.groups.create("Team", localAdmin.userId).id;
  for (const bot of [a,b]) store.groups.addMember(room, "bot", bot);
  const source = { kind: "manual", userId: localAdmin.userId, runId: null, actionId: null, groupId: room };
  const n = memories.addMemory(a, decision, { visibility: "shared" }, source);
  const { dispatch } = store.postGroup(room, query, [b], null, randomUUID(), localAdmin);
  store.claim();
  const scope = store.toolScope(dispatch.runs[0].id);
  const tool = new BotMemorySearch(store, memories, retriever);
  const offer = tool.definitions(scope).find(t => t.definition.name === "search_bot_memory");
  const result = await tool.execute(offer, { query }, { ...scope, signal: t.signal });
  const [ref] = result.memoryReferences;
  assert.equal(ref.text, decision);
  const validate = () => resolveNote(store, memories, retriever, scope, ref.id);
  assert.equal(validate().length, 1);
  assert.deepEqual(resolveNote(store, memories, {}, scope, ref.id), []);
  assert.deepEqual(await groupHits(store, memories, retriever, scope, "北极光", t.signal), []);
  store.setMemoryEnabled(b, false);
  assert.deepEqual(validate(), []);
  store.setMemoryEnabled(b, true);
  const pending = groupHits(store, memories, retriever, scope, query, t.signal);
  store.groups.removeMember(room, "bot", b);
  assert.deepEqual(await pending, []);
  assert.deepEqual(validate(), []);
  store.groups.addMember(room, "bot", b);
  assert.equal(validate().length, 1);
  memories.updateMemory(a, n.id, { text: "蓝鲸项目取消。", expectedVersion: 1 }, source);
  assert.deepEqual(validate(), []);
});
