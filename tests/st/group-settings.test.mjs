import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import test from "node:test";
import { KeywordMemories, RecentTurns } from "../../packages/core/dist/index.js";
import { createApi } from "../../packages/http/dist/api.js";
import { HyperbotClient } from "../../packages/sdk/dist/index.js";
import { localAdmin } from "../../packages/persistence/dist/access.js";
import { Store } from "../../packages/persistence/dist/store.js";
import { testDirectory } from "../support/process.mjs";

const { userId } = localAdmin;

test("renaming preserves the original automatic-team request, membership, history and event compatibility", async t => {
  const file = join(await testDirectory(t, "group-settings-"), "room.db");
  const store = new Store(file);
  const bot = store.createBot("Guide", "Assist");
  const room = store.createAutomaticTeam("Planning", bot.id, "create", localAdmin);
  store.postGroup(room.id, "First message", [bot.id], null, randomUUID(), localAdmin);
  const history = store.groups.messages(room.id);
  const members = store.groups.members(room.id);
  const events = store.groups.eventsAfter(room.id, 0);
  assert.ok(history.length);
  const edit = { name: "Strategy" };
  assert.equal(store.updateGroupSettings(room.id, "outsider", edit), undefined);
  assert.deepEqual(store.groupSettings(room.id), room);
  const updated = { ...room, ...edit };
  assert.deepEqual(store.updateGroupSettings(room.id, userId, edit), updated);
  assert.deepEqual(store.updateGroupSettings(room.id, userId, edit), updated);
  assert.deepEqual(store.groups.eventsAfter(room.id, 0), events);
  const changes = store.groups.eventsAfter(room.id, 0, false, undefined, true).filter(e => e.type === "group.settings.changed");
  assert.deepEqual(changes.map(e => e.name), [edit.name]);
  store.close();

  const reopened = new Store(file);
  t.after(() => reopened.close());
  assert.deepEqual(reopened.groupSettings(room.id), updated);
  assert.deepEqual(reopened.groups.list(userId).map(row => ({ ...row })), [updated]);
  assert.deepEqual(reopened.groups.messages(room.id), history);
  assert.deepEqual(reopened.groups.members(room.id), members);
  assert.deepEqual(reopened.createAutomaticTeam("Planning", bot.id, "create", localAdmin), updated);
  assert.equal(reopened.createAutomaticTeam(edit.name, bot.id, "create", localAdmin), "conflict");
});

test("pausing learning cancels extraction and excludes turns and proposals from the pause", t => {
  const store = new Store(":memory:", undefined, undefined, { scopedGroupMemory: true });
  t.after(() => store.close());
  store.configureMemoryCapture({ id: "capture", version: "1" }, true);
  const bot = store.createBot("Guide", "Assist");
  const rooms = ["Design", "Planning"].map(name => store.groups.create(name, userId).id);
  const [room, other] = rooms;
  for (const id of rooms) store.groups.addMember(id, "bot", bot.id);
  const send = (id, text) => store.postGroup(id, text, [bot.id], null, randomUUID(), localAdmin).dispatch.runs[0].id;
  function finish(id) {
    const lease = store.claim();
    store.finish(id, "succeeded", "OK", null);
    store.releaseRunLease(lease);
    return store.memoryCaptureSource(id);
  }
  const learning = learningEnabled => store.updateGroupSettings(room, userId, { learningEnabled });
  const first = send(room, "团队正式约定每周三进行清水项目复盘。");
  assert.equal(finish(first).groupId, room);
  const job = store.claimMemoryCapture();
  assert.equal(job.runId, first);
  assert.equal(learning(false).learningEnabled, false);
  assert.equal(store.ownsMemoryCapture(job), false);
  assert.equal(finish(send(room, "Do not retain this.")), undefined);
  assert.equal(finish(send(other, "Keep this.")).groupId, other);
  const proposal = send(room, "我提议，白鹭项目的审批人统一由宋工负责。");
  assert.equal(learning(true).learningEnabled, true);
  assert.equal(finish(proposal), undefined);
  assert.equal(store.memoryCaptureSource(first), undefined);
  const approval = "大家一致同意，正式按刚才的方案执行。";
  assert.equal(finish(send(room, approval)).message, approval);
  store.setMemoryCapture(bot.id, false);
  assert.equal(finish(send(room, "Skip this too.")), undefined);
});

test("the SDK can rename without a memory provider and rejects unavailable edits atomically", async t => {
  const store = new Store(":memory:");
  const token = randomUUID();
  const app = createApi({ store, token, compressor: new RecentTurns(), retriever: new KeywordMemories(), logger: false,
    runtime: { async execute({ runId }) { return { protocol: 1, runId, output: "OK" }; } } });
  t.after(() => app.close());
  const baseUrl = await app.listen({ host: "127.0.0.1", port: 0 });
  const client = new HyperbotClient(baseUrl, token);
  const { features } = await client.capabilities();
  assert.ok(features.includes("group-settings"));
  assert.ok(!features.includes("group-decisions"));
  const room = await client.createGroup("Planning");
  await assert.rejects(client.updateGroupSettings(room.id, { name: "Partial", learningEnabled: false }), { status: 503 });
  assert.deepEqual(await client.groupSettings(room.id), room);
  const name = "Roadmap & milestones";
  assert.deepEqual(await client.updateGroupSettings(room.id, { name: "  " + name + "  " }), { ...room, name });
  assert.equal((await client.groupChat(room.id)).groupName, name);
  assert.deepEqual((await client.groupChat(room.id)).messages, []);
});

test("only the owner's first routed Bot can learn an unmentioned decision and paused turns stay excluded", t => {
  const store = new Store(":memory:", undefined, undefined, { scopedGroupMemory: true,
    messageRouter: { route: ({ memberBotIds }) => [...memberBotIds].reverse() } });
  t.after(() => store.close());
  store.configureMemoryCapture({ id: "capture", version: "1" }, true);
  const room = store.groups.create("Release", userId).id;
  for (const name of ["A", "B"]) store.groups.addMember(room, "bot", store.createBot(name, "Assist").id);
  const input = "我们决定每周五复盘。";
  const send = (mentions = []) => {
    const { dispatch } = store.postGroup(room, input, mentions, null, randomUUID(), localAdmin);
    const sources = [];
    for (const run of dispatch.runs) {
      const lease = store.claim();
      assert.equal(lease.id, run.id);
      store.finish(run.id, "succeeded", "OK", null);
      store.releaseRunLease(lease);
      const source = store.memoryCaptureSource(run.id);
      if (source) sources.push(source.botId);
    }
    return sources;
  };
  const ids = store.groups.members(room).filter(m => m.kind === "bot").map(m => m.id);
  const routed = ids.at(-1);
  assert.deepEqual(send(), [routed]);
  assert.deepEqual(send(ids), [ids[0]]);
  store.updateGroupSettings(room, userId, { learningEnabled: false });
  assert.deepEqual(send(), []);
  store.updateGroupSettings(room, userId, { learningEnabled: true });
  store.setMemoryCapture(routed, false);
  assert.deepEqual(send(), []);
});

test("SDK roles and reply policy are room scoped, validated and durable", async t => {
  const file = join(await testDirectory(t, "group-replies-"), "state.db");
  const token = randomUUID();
  const store = new Store(file);
  const api = createApi({ store, token, compressor: new RecentTurns(), retriever: new KeywordMemories(), logger: false,
    runtime: { async execute({ runId }) { return { protocol: 1, runId, output: "OK" }; } } });
  const sdk = new HyperbotClient(await api.listen({ host: "127.0.0.1", port: 0 }), token);
  const { id } = await sdk.createGroup("Planning");
  const other = await sdk.createGroup("Other");
  const a = await sdk.createBot("Guide", "Private instructions");
  const b = await sdk.createBot("Reviewer", "Check drafts");
  const botRole = { botId: a.id, label: "  Research  " };
  const key = randomUUID();
  const message = { input: "Review", mentionedBotIds: [b.id, a.id], replyMode: "sequential" };
  let initial;
  try {
    await assert.rejects(sdk.updateGroupSettings(id, { mentionsOnly: true, botRole }), { status: 404 });
    assert.equal((await sdk.groupSettings(id)).mentionsOnly, undefined);
    for (const edit of [{ mentionsOnly: 1 }, { botRole: null }, { botRole: { botId: a.id, label: "x".repeat(61) } }])
      await assert.rejects(sdk.updateGroupSettings(id, edit), { status: 400 });
    for (const bot of [a, b]) await sdk.addGroupMember(id, "bot", bot.id);
    await sdk.addGroupMember(other.id, "bot", a.id);
    assert.equal(store.updateGroupSettings(id, "outsider", { mentionsOnly: true, botRole }), undefined);
    await sdk.updateGroupSettings(id, { mentionsOnly: true, botRole });
    assert.equal((await sdk.groupChat(id)).mentionsOnly, true);
    assert.equal((await sdk.listGroupMembers(other.id)).find(m => m.id === a.id).responsibility, undefined);
    await assert.rejects(sdk.postGroupMessage(id, { ...message, replyMode: "unknown" }, key), { status: 400 });
    initial = await sdk.postGroupMessage(id, message, key);
    assert.deepEqual(initial.runs.map(r => r.botId), message.mentionedBotIds);
    for (const run of initial.runs) await sdk.waitForRun(run.id, undefined, AbortSignal.timeout(6000));
    await assert.rejects(sdk.postGroupMessage(id, { ...message, replyMode: "parallel" }, key), { status: 409 });
  } finally { await api.close(); }
  const reopened = new Store(file);
  t.after(() => reopened.close());
  assert.equal(reopened.groupSettings(id).mentionsOnly, true);
  const member = () => reopened.groups.members(id).find(m => m.id === a.id);
  assert.equal(member().responsibility, "Research");
  assert.equal(member().instructions, undefined);
  const replay = reopened.postGroup(id, message.input, message.mentionedBotIds, null, key, localAdmin, [], undefined, "sequential");
  assert.deepEqual(replay.dispatch.runs.map(r => r.id), initial.runs.map(r => r.id));
  reopened.groups.removeMember(id, "bot", a.id);
  reopened.groups.addMember(id, "bot", a.id);
  assert.equal(member().responsibility, undefined);
});
