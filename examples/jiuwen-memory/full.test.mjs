import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { activateHyperbotProfile } from "../../packages/platform/dist/index.js";
import { BotMemorySearch } from "../../packages/execution/dist/memory-search.js";
import { groupHits, resolveNote } from "../../packages/execution/dist/group-memory.js";
import { createMemoryCaptureRunner } from "../../packages/execution/dist/index.js";
import { Store } from "../../packages/persistence/dist/index.js";
import { localAdmin } from "../../packages/persistence/dist/access.js";
import { eligibleStatements } from "../../packages/persistence/dist/memory-eligibility.js";
import { testDirectory } from "../../tests/support/process.mjs";

const { userId } = localAdmin;
const decision = "蓝鲸协作群正式约定，所有小组每周三下午四点参加联席评审。";
const change = "蓝鲸协作群正式约定，所有小组联席评审统一改为每周五。";
const query = "蓝鲸联席评审";
const profile = fileURLToPath(new URL("./full.json", import.meta.url));

test("persistent SDK, native round trip, edit, membership, expiry and deletion", async t => {
  // No capture jobs or network calls in this test.
  process.env.LLMBOTS_API_KEY = "fixture";
  process.env.HYPERBOT_PERSONAL_MEMORY = process.env.HYPERBOT_GROUP_MEMORY = "jiuwen";
  delete process.env.HYPERBOT_JIUWEN_BGE_PATH;
  let active;
  t.after(() => active?.host.close());
  const database = join(await testDirectory(t, "jiuwen-reopen-"), "test.sqlite");
  const worker = { url: "http://127.0.0.1:1", token: randomUUID() };
  async function open(mode = profile) {
    await active?.host.close();
    active = await activateHyperbotProfile({ profile: mode, database, worker });
    return active.execution.store;
  }
  let store = await open();
  const a = store.createBot("Planner", "Assist").id;
  const b = store.createBot("Reviewer", "Assist").id;
  const room = store.groups.create("Team", userId).id;
  for (const id of [a, b]) store.groups.addMember(room, "bot", id);
  const scope = { botId: b, userId, groupId: room };
  const lookup = (s = scope) => groupHits(store, store, active.execution.retriever, s, query, t.signal);
  const find = (botId = a) => active.execution.retriever.semanticCandidates({ botId, query, signal: t.signal });
  const personal = store.addMemory(a, "蓝鲸联席评审前我喝茶。");
  const shared = store.addMemory(a, decision, { visibility: "shared" },
    { kind: "manual", userId, groupId: room, runId: null, actionId: null });
  assert.deepEqual((await find()).map(r => r.id), [personal.id]);
  assert.deepEqual(await find(b), []);
  const [ref] = await lookup();
  assert.equal(ref.text, decision);
  const manifest = async () => JSON.parse(await readFile(database + ".jiuwen/manifest.json", "utf8"));
  const units = (await manifest()).notes[shared.id].units;
  store = await open();
  assert.equal((await lookup())[0].text, decision);
  assert.deepEqual((await manifest()).notes[shared.id].units, units);
  store.groups.removeMember(room, "bot", a);
  assert.deepEqual(await lookup(), []);
  store.groups.addMember(room, "bot", a);
  store.setMemoryEnabled(b, false);
  assert.deepEqual(await lookup(), []);
  store.setMemoryEnabled(b, true);
  store = await open("application");
  assert.equal((await lookup())[0].text, decision);
  assert.equal(store.findMemories(a, personal.id)[0].text, personal.text);
  store.updateMemory(a, shared.id, { expectedVersion: 1, text: change });
  store.deleteMemory(a, personal.id);
  store = await open();
  assert.deepEqual(resolveNote(store, store, active.execution.retriever, scope, ref.id), []);
  assert.equal((await lookup())[0].text, change);
  assert.deepEqual(await find(), []);
  const expires = new Date(Date.now() + 500).toISOString();
  const short = store.addExpiringMemory(a, "蓝鲸联席评审通知", expires);
  assert.equal((await find())[0].id, short.id);
  await sleep(550);
  assert.deepEqual(await find(), []);
  store.deleteMemory(a, shared.id);
  assert.deepEqual(await lookup(), []);
  assert.deepEqual((await manifest()).notes, {});

  const pin = store.addMemory(a, "Kestrel policy", { pinned: true });
  const conversation = store.createConversation(a, userId);
  const { run } = store.enqueue(a, conversation.id, "Find the policy", randomUUID(), localAdmin);
  store.claim();
  const context = store.toolScope(run.id);
  const tool = new BotMemorySearch(store, store, { ...active.execution.retriever, semanticCandidates: async () => [] });
  const offer = tool.definitions(context).find(t => t.definition.name === "search_bot_memory");
  const result = await tool.execute(offer, { query: "Kestrel" }, { ...context, signal: t.signal });
  assert.deepEqual(JSON.parse(result.content).matches.map(hit => hit.id), [pin.id]);
});

test("collective capture grounds statements, scopes corrections and rechecks access after extraction", async t => {
  const store = new Store(":memory:");
  const a = store.createBot("Planner", "Assist").id;
  const rooms = ["one", "two"].map(name => store.groups.create(name, userId).id);
  for (const room of rooms) store.groups.addMember(room, "bot", a);
  const [one, two] = rooms;
  let calls = 0, revoked = false;
  const runner = createMemoryCaptureRunner(store, store, {
    id: "fixture", version: "1",
    extract() { throw new Error("Personal capture called for a group"); },
    extractGroup(text) {
      if (text === "我喜欢喝咖啡。" || text === "团队的安排是什么？") return [];
      calls++;
      if (revoked) store.groups.removeMember(one, "bot", a);
      return [text, "invented"];
    },
    async reviewGroup(text, previous) {
      assert.deepEqual(previous, [decision]);
      return { kind: "replace", index: 0 };
    },
  })({ report() { assert.fail("capture failed"); } });
  t.after(async () => { await runner.stop(); store.close(); });
  const post = (group, input, key = randomUUID()) => {
    const { dispatch, created } = store.postGroup(group, input, [a], null, key, localAdmin);
    if (!created) return;
    const lease = store.claim();
    store.finish(dispatch.runs[0].id, "succeeded", "OK", null);
    store.releaseRunLease(lease);
  };
  post(one, decision);
  assert.equal(store.claimMemoryCapture(), undefined);
  store.setMemoryCapture(a, true);
  for (const text of ["本群的口令是测试。", "本群正式约定不保存，这句保密。"]) {
    assert.deepEqual(eligibleStatements(text, true), []);
    post(one, text);
  }
  assert.equal(store.claimMemoryCapture(), undefined);
  for (const text of ["我喜欢喝咖啡。", "团队的安排是什么？"]) {
    assert.deepEqual(eligibleStatements(text, true), [text]);
    post(one, text);
  }
  const key = randomUUID();
  post(one, decision, key);
  post(one, decision, key);
  post(two, decision);
  post(one, change);
  runner.start();
  for (let i = 0; i < 100 && calls < 3; i++) await sleep(20);
  assert.equal(calls, 3);
  const notes = store.listMemories(a);
  assert.equal(notes.length, 2);
  assert.equal(notes.find(n => n.createdFrom.groupId === one).text, change);
  assert.equal(notes.find(n => n.createdFrom.groupId === two).text, decision);
  assert.ok(notes.every(n => n.visibility === "shared"));
  revoked = true;
  post(one, "所有小组正式约定每月汇报。");
  for (let i = 0; i < 100 && calls < 4; i++) await sleep(20);
  assert.equal(calls, 4);
  assert.deepEqual(store.listMemories(a), notes);
});
