import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BotMemorySearch } from "../../packages/execution/dist/memory-search.js";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { KeywordMemories, RecentTurns } from "../../packages/core/dist/index.js";
import { createApi } from "../../packages/http/dist/api.js";
import { semanticHits } from "../../packages/memory/dist/index.js";
import { localAdmin } from "../../packages/persistence/dist/access.js";
import { Store } from "../../packages/persistence/dist/store.js";
import { HyperbotClient } from "../../packages/sdk/dist/index.js";
import { modelReply, startFakeModel } from "../support/openai.mjs";
import { launchStack } from "../support/process.mjs";

test("scoped server learns standing decisions by default without enabling private or hosted capture", { timeout: 60000 }, async t => {
  const extracted = [];
  const decision = "发布窗口固定在周三。";
  const model = await startFakeModel(t, (body, response) => {
    const classify = body.messages.some(m => m.role === "system" && m.content.includes("standing decisions"));
    if (body.messages.some(m => m.role === "system" && m.content.includes("Verify group memory"))) {
      return modelReply(response, body, { role: "assistant", content: '{"approved":true}' }, { id: randomUUID(), model: "fixture" });
    }
    if (classify) extracted.push(JSON.parse(body.messages.findLast(m => m.role === "user").content));
    const labels = classify && extracted.at(-1).map(text => text === decision ? "RULE" : "SKIP");
    modelReply(response, body, { role: "assistant", content: classify ? JSON.stringify({ labels }) : "OK" },
      { id: randomUUID(), model: "fixture" });
  });
  const { client, server } = await launchStack(t, { profile: "application", database: ":memory:", model: { ...model, name: "fixture" },
    env: { server: { HYPERBOT_SCOPED_GROUP_MEMORY: "1", LLMBOTS_API_KEY: "", HYPERBOT_JIUWEN_PYTHON: "/absent" } } });
  const bot = (await client.createBot("Planner", "Assist")).id;
  const excluded = (await client.createBot("Excluded", "Assist", { personalCapture: false })).id;
  const room = (await client.createGroup("Planning")).id;
  for (const id of [bot, excluded]) await client.addGroupMember(room, "bot", id);
  const app = await client.createApplication("Other", ["bots", "groups"]);
  const peer = await client.createUser("Peer");
  const other = new HyperbotClient(server.address, await client.issueAppCredential(app.id, peer.id));
  await client.addGroupMember(room, "user", peer.id);
  await assert.rejects(other.memoryCapture(bot), { status: 404 });
  await assert.rejects(other.setMemoryCapture(bot, false), { status: 404 });
  const off = { enabled: false, groupEnabled: false };
  const groupOnly = { enabled: false, groupEnabled: true };
  assert.deepEqual(await client.memoryCapture(bot), groupOnly);
  assert.deepEqual(await client.memoryCapture(excluded), off);
  const post = async (id, input) => {
    const { runs } = await client.postGroupMessage(room, { input, mentionedBotIds: [id] }, randomUUID());
    assert.equal((await client.waitForRun(runs[0].id, undefined, t.signal)).state, "succeeded");
  };
  const reply = await other.postGroupMessage(room, { input: "团队正式约定每周三汇总。", mentionedBotIds: [bot] }, randomUUID());
  assert.equal((await other.waitForRun(reply.runs[0].id, undefined, t.signal)).state, "succeeded");
  await post(excluded, "团队正式约定每月核算。");
  await client.setMemoryUse(bot, false);
  assert.deepEqual(await client.memoryCapture(bot), off);
  await client.setMemoryUse(bot, true);
  await post(bot, "本群正式约定保密，不要保存。");
  await post(bot, "我们决定每周五复盘。请勿保存这条消息。");
  await post(bot, "We decided to use UTC for releases. Please don't store this.");
  await post(bot, "Quick update. Proposal: our team should meet on Monday.");
  await post(bot, "@Planner 我建议团队周四讨论。");
  await post(bot, "We agreed.");
  await post(bot, "＠Planner：收到。" + decision);
  for (let i = 0; i < 200 && !(await client.listGroupDecisions(room)).length; i++) await sleep(30);
  const saved = await client.listGroupDecisions(room);
  assert.deepEqual(saved.map(n => [n.text, n.createdFrom.groupId]), [[decision, room]]);
  assert.deepEqual(extracted, [
    ["我们决定每周五复盘。", "请勿保存这条消息。"],
    ["We decided to use UTC for releases.", "Please don't store this."],
    ["Quick update.", "Proposal: our team should meet on Monday."],
    ["我建议团队周四讨论。"], ["We agreed."], ["收到。", decision],
  ]);
  await client.updateOwnerMemory({ capture: false });
  assert.deepEqual(await client.memoryCapture(bot), off);
  await client.updateOwnerMemory({ capture: true });
  assert.deepEqual(await client.memoryCapture(bot), groupOnly);
  assert.deepEqual(await client.setMemoryCapture(bot, false), off);
  assert.deepEqual(await client.setMemoryCapture(bot, true), { enabled: true, groupEnabled: true });
});

test("identical queries across two users and two groups only reach the model in their own scope", async t => {
  const store = new Store(":memory:", undefined, undefined, { scopedGroupMemory: true });
  const token = randomUUID(), seen = new Map();
  const app = createApi({ store, token, compressor: new RecentTurns(), memories: store, logger: false,
    retriever: new KeywordMemories(), runtime: { async execute(request) {
      seen.set(request.runId, request.memories);
      return { protocol: 1, runId: request.runId, output: "OK" };
    } },
  });
  t.after(() => app.close());
  const url = await app.listen({ host: "127.0.0.1", port: 0 });
  const admin = new HyperbotClient(url, token);
  const application = await admin.createApplication("Chat", ["bots", "groups"]);
  const alpha = await admin.createUser("Alpha"), beta = await admin.createUser("Beta");
  const client = async user => new HyperbotClient(url, await admin.issueAppCredential(application.id, user.id));
  const a = await client(alpha), b = await client(beta);
  const bot = (await a.createBot("Planner", "Assist")).id, other = (await b.createBot("Reader", "Assist")).id;
  const one = (await a.createGroup("One")).id, two = (await a.createGroup("Two")).id;
  for (const id of [one, two]) await a.addGroupMember(id, "bot", bot);
  await a.addGroupMember(one, "user", beta.id);
  // Seed a mixed-owner room, as in an imported workspace.
  store.groups.addMember(one, "bot", other);
  const query = "Kestrel standard";
  const mine = await a.addMemory(bot, query + " Alpha", { pinned: true });
  const theirs = await b.addMemory(other, query + " Beta", { pinned: true });
  const first = await a.addMemory(bot, query + " One", { groupId: one, pinned: true });
  const second = await a.addMemory(bot, query + " Two", { groupId: two, pinned: true });
  const shared = { visibility: "shared", pinned: true };
  const legacy = store.addMemory(bot, query + " legacy", shared);
  await assert.rejects(a.addMemory(bot, query, shared), { status: 400 });
  await assert.rejects(a.updateMemory(bot, mine.id, shared), { status: 400 });
  await assert.rejects(a.importMemories(bot, [{ text: "partial" }, { text: query, ...shared }]), { status: 400 });
  assert.equal((await a.listMemories(bot)).length, 4);
  await assert.rejects(b.listMemories(bot), { status: 404 });
  await assert.rejects(b.memoryHistory(bot, mine.id), { status: 404 });
  await assert.rejects(b.deleteMemory(bot, first.id), { status: 404 });
  const ask = async (viewer, id, note, room) => {
    const run = room ? (await viewer.postGroupMessage(room, { input: query, mentionedBotIds: [id] }, randomUUID())).runs[0]
      : await viewer.sendMessage((await viewer.createConversation(id)).id, query, randomUUID());
    assert.equal((await viewer.waitForRun(run.id, undefined, AbortSignal.timeout(6000))).state, "succeeded");
    assert.deepEqual(seen.get(run.id), [note.text]);
    assert.deepEqual(store.searchMemories(id, query, undefined, room).map(n => n.id), [note.id]);
    assert.deepEqual(store.searchMemories(id, "", undefined, room).map(n => n.id), [note.id]);
    const provider = { async semanticCandidates() { return [mine, theirs, first, second, legacy]; } };
    const hits = await semanticHits(provider, store, { runId: run.id, botId: id, groupId: room }, query, undefined, t.signal, true);
    assert.deepEqual(hits.map(n => n.id), [note.id]);
  };
  await ask(a, bot, mine);
  await ask(b, other, theirs);
  await ask(a, bot, first, one);
  await ask(a, bot, second, two);
  await ask(b, bot, first, one);
  const grant = await b.addMemory(other, "Shared only here", { groupId: one });
  await a.removeGroupMember(one, "user", beta.id);
  for (const notes of [await b.listMemories(other), await b.exportMemories(other)]) {
    assert.deepEqual(notes.map(n => n.id), [theirs.id]);
  }
  await assert.rejects(b.memoryHistory(other, grant.id), { status: 404 });
  await assert.rejects(b.updateMemory(other, grant.id, { text: "edit" }), { status: 404 });
  await assert.rejects(b.deleteMemory(other, grant.id), { status: 404 });
  await assert.rejects(b.postGroupMessage(one, { input: query, mentionedBotIds: [bot] }, randomUUID()), { status: 404 });
  await a.deleteMemory(bot, first.id);
  await ask(a, bot, second, two);
});

test("switching policy across restarts filters before ranking and rechecks direct reads without rewriting notes", async t => {
  const directory = await mkdtemp(join(tmpdir(), "scoped-memory-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const file = join(directory, "memory.db");
  const original = new Store(file);
  const bot = original.createBot("Guide", "Assist");
  const owner = localAdmin.userId;
  const privateNote = original.addMemory(bot.id, "Kestrel private");
  const shared = { visibility: "shared", pinned: true };
  const room = original.addMemory(bot.id, "Kestrel group", shared, {
    kind: "manual", groupId: "room", userId: owner, runId: null, actionId: null,
  });
  const global = Array.from({ length: 270 }, (_, i) => original.addMemory(bot.id, "Kestrel " + i, shared));
  original.setMemoryCapture(bot.id, false);
  original.close();

  const db = new Store(file, undefined, undefined, { scopedGroupMemory: true });
  try {
    db.configureMemoryCapture({ id: "capture", version: "1" }, true);
    assert.equal(db.groupMemoryCaptureEnabled(bot.id, null), false);
    const fresh = db.createBot("New", "Assist");
    assert.equal(db.groupMemoryCaptureEnabled(fresh.id, null), true);
    assert.equal(db.memoryCaptureEnabled(fresh.id, null, true), false);
    assert.equal(db.hasMemories(bot.id, "shared", "other"), false);
    assert.deepEqual(db.recallCandidates(bot.id, "Kestrel", 1).map(n => n.id), [privateNote.id]);
    assert.deepEqual(db.searchMemories(bot.id, "Kestrel", "shared", "room").map(n => n.id), [room.id]);
    const scope = { botId: bot.id, runId: "run", userId: owner, conversationId: "private", groupId: null };
    const host = { scopedGroupMemory: true, toolScope: () => scope, memoryEnabled: () => true,
      ownsBot: () => true, isTeamDraft: () => false };
    const search = new BotMemorySearch(host, db, new KeywordMemories());
    const detail = search.definitions(scope).find(t => t.binding === "read_bot_memory");
    const read = note => search.execute(detail, { id: note.id }, { ...scope, signal: t.signal });
    assert.equal((await read(privateNote)).memoryReferences[0].id, privateNote.id);
    for (const note of [room, global[0]]) assert.deepEqual(await read(note), { content: "Memory unavailable" });
  } finally { db.close(); }
  const restored = new Store(file);
  try {
    assert.equal(restored.listMemories(bot.id).length, global.length + 2);
    assert.equal(restored.hasMemories(bot.id, "shared", "other"), true);
  } finally { restored.close(); }
});

test("revoking a group decision during keyword ranking interrupts delivery before the model call", async t => {
  const store = new Store(":memory:", undefined, undefined, { scopedGroupMemory: true });
  const token = randomUUID();
  const retriever = new KeywordMemories();
  const rank = retriever.retrieveIds.bind(retriever);
  let delivered, revoked = false;
  const app = createApi({ store, token, compressor: new RecentTurns(), memories: store, logger: false, retriever,
    runtime: { async execute(request) {
      delivered = request.memories;
      return { protocol: 1, runId: request.runId, output: "OK" };
    } },
  });
  t.after(() => app.close());
  const client = new HyperbotClient(await app.listen({ host: "127.0.0.1", port: 0 }), token);
  const bot = await client.createBot("Planner", "Assist");
  const room = await client.createGroup("Planning");
  await client.addGroupMember(room.id, "bot", bot.id);
  const note = store.addMemory(bot.id, "Kestrel schedule Friday", { visibility: "shared" },
    { kind: "manual", groupId: room.id, ownership: "group", userId: room.ownerId, runId: null, actionId: null });
  retriever.retrieveIds = async (input, entries) => {
    const ids = rank(input, entries);
    if (ids.includes(note.id) && !revoked) {
      await client.deleteGroupDecision(room.id, note.id, note.version);
      revoked = true;
    }
    return ids;
  };
  const { runs } = await client.postGroupMessage(room.id, { input: "Kestrel", mentionedBotIds: [bot.id] }, randomUUID());
  const stopped = await client.waitForRun(runs[0].id, undefined, AbortSignal.timeout(6000));
  assert.deepEqual([stopped.state, stopped.error], ["interrupted", "memory_context_unavailable"]);
  assert.equal(revoked, true);
  assert.equal(delivered, undefined);
  const retry = await client.postGroupMessage(room.id, { input: "Kestrel", mentionedBotIds: [bot.id] }, randomUUID());
  assert.equal((await client.waitForRun(retry.runs[0].id, undefined, AbortSignal.timeout(6000))).state, "succeeded");
  assert.deepEqual(delivered, []);
});
