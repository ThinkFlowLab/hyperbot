import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { KeywordMemories, RecentTurns } from "../../packages/core/dist/index.js";
import { createApi } from "../../packages/http/dist/api.js";
import { FeatureSwitches } from "../../packages/persistence/dist/features.js";
import { Store } from "../../packages/persistence/dist/store.js";
import { HyperbotClient } from "../../packages/sdk/dist/index.js";
import { harnessHost } from "../support/local-harness.mjs";
import { modelReply, startFakeModel } from "../support/openai.mjs";
import { stop } from "../support/process.mjs";

const wait = (client, run) => client.waitForRun(run.id, undefined, AbortSignal.timeout(30000));

async function send(client, bot, input, group) {
  const run = group
    ? (await client.postGroupMessage(group.id, { input, mentionedBotIds: [bot.id] }, randomUUID())).runs[0]
    : await client.sendMessage((await client.createConversation(bot.id)).id, input, randomUUID());
  const done = await wait(client, run);
  assert.equal(done.state, "succeeded", done.error);
  return done;
}

async function probe(client, bot, group) {
  const run = await send(client, bot, "probe Orion", group);
  return JSON.parse(run.output).sort();
}

test("a local Bot remembers across private chats and restart, honors owner controls and forgets edited or deleted facts", async t => {
  const { start } = await harnessHost(t);
  const first = await start();
  const bot = await first.client.createBot("Tea", "Help", { harnessId: "codex" });
  const other = await first.client.createBot("Copy", "Help", { harnessId: "codex" });
  const created = await send(first.client, bot, "记住：Orion jasmine");
  assert.equal(created.output, "Saved to private memory.");
  const [note] = await first.client.listMemories(bot.id);
  assert.equal(note.createdFrom.runId, created.id);
  assert.equal(note.visibility, "private");
  await stop(first.child);
  const { client, address } = await start();
  const recalled = await send(client, bot, "probe Orion");
  assert.deepEqual(JSON.parse(recalled.output), ["Orion jasmine"]);
  assert.equal((await client.runContext(recalled.id)).memoryRecall.selectedCount, 1);
  assert.deepEqual(await probe(client, other), []);
  const user = await client.createUser("Visitor");
  const app = await client.createApplication("Reader", ["bots", "groups"]);
  const stranger = new HyperbotClient(address, await client.issueAppCredential(app.id, user.id));
  await assert.rejects(stranger.listGroups({ botId: bot.id }), { status: 404 });
  await assert.rejects(stranger.listMemories(bot.id), { status: 404 });
  await assert.rejects(stranger.updateMemory(bot.id, note.id, { text: "new" }), { status: 404 });
  await assert.rejects(stranger.deleteMemory(bot.id, note.id), { status: 404 });

  const edit = await client.updateMemory(bot.id, note.id, { text: "Orion mint", expectedVersion: note.version, pinned: true });
  await assert.rejects(client.deleteMemory(bot.id, note.id, note.version), { code: "memory_version_conflict" });
  assert.deepEqual(await probe(client, bot), ["Orion mint"]);
  await client.setMemoryUse(bot.id, false);
  assert.deepEqual(await probe(client, bot), []);
  assert.equal((await client.listMemories(bot.id)).length, 1);
  await client.setMemoryUse(bot.id, true);
  assert.deepEqual(await probe(client, bot), ["Orion mint"]);
  await client.deleteMemory(bot.id, note.id, edit.version);
  assert.deepEqual(await probe(client, bot), []);
  await send(client, bot, "remember: Orion peach");
  assert.equal((await send(client, bot, "忘掉：Orion peach")).output, "Memory deleted.");
  assert.deepEqual(await client.listMemories(bot.id), []);
});

test("Claude Code sees only the current audience, including group-specific notes and explicit all-group sharing", async t => {
  const { start } = await harnessHost(t);
  const { client } = await start();
  const bot = await client.createBot("Author", "", { harnessId: "claude" });
  await client.updateOwnerMemory({ preference: "Owner-only", preferenceBotIds: [bot.id] });
  await client.addMemory(bot.id, "Personal", { pinned: true });
  assert.deepEqual(await probe(client, bot), ["Owner-only", "Personal"]);
  const one = await client.createGroup("One");
  const two = await client.createGroup("Two");
  assert.deepEqual(await client.listGroups({ botId: bot.id }), []);
  assert.equal((await client.listGroups()).length, 2);
  await assert.rejects(client.listGroups({ botId: randomUUID() }), { code: "bot_not_found" });
  await assert.rejects(client.addMemory(bot.id, "Unbound", { groupId: one.id }), { code: "invalid_memory" });
  for (const group of [one, two]) await client.addGroupMember(group.id, "bot", bot.id);
  assert.deepEqual(await client.listGroups({ botId: bot.id }), [one, two]);
  const note = await client.addMemory(bot.id, "One only", { groupId: one.id, pinned: true });
  await client.addMemory(bot.id, "Two only", { groupId: two.id, pinned: true });
  const shared = await client.addMemory(bot.id, "Public", { visibility: "shared", pinned: true });
  assert.deepEqual(await probe(client, bot, one), ["One only", "Public"]);
  assert.deepEqual(await probe(client, bot, two), ["Public", "Two only"]);
  assert.deepEqual(await probe(client, bot), ["Personal", "Public"]);
  await assert.rejects(client.updateMemory(bot.id, note.id, { visibility: "private" }), { code: "invalid_memory" });
  await client.updateMemory(bot.id, shared.id, { visibility: "private", expectedVersion: shared.version });
  assert.deepEqual(await probe(client, bot, one), ["One only"]);
  await send(client, bot, "remember: Do not save this", one);
  assert.equal((await client.listMemories(bot.id)).length, 4);
  await client.deleteMemory(bot.id, note.id);
  assert.deepEqual(await probe(client, bot, one), []);
  assert.deepEqual(await probe(client, bot, two), ["Two only"]);
  await client.removeGroupMember(two.id, "bot", bot.id);
  assert.deepEqual(await client.listGroups({ botId: bot.id }), [one]);
  await assert.rejects(client.addMemory(bot.id, "Stale", { groupId: two.id }), { code: "invalid_memory" });
});

async function embedded(t, run, options = {}, disabled = "") {
  const token = randomUUID();
  const store = new Store(":memory:", new FeatureSwitches(disabled));
  const app = createApi({ token, store, memories: store, logger: false, compressor: new RecentTurns(),
    retriever: new KeywordMemories(), runtime: { execute() { assert.fail("Unexpected native run"); } },
    localHarnesses: { list: () => [{ id: "codex", name: "Codex", available: true }],
      async run(_scope, _id, turn, signal, checkMemory) {
        checkMemory();
        return run(turn, signal);
      } },
    ...options,
  });
  t.after(() => app.close());
  const client = new HyperbotClient(await app.listen({ host: "127.0.0.1", port: 0 }), token);
  const bot = await client.createBot("Local", "", { harnessId: "codex" });
  return { client, bot, store };
}

test("automatic capture requires local Bot opt-in and excludes group messages and explicit memory commands", async t => {
  const extracted = [];
  const { client, bot, store } = await embedded(t, turn => JSON.stringify(turn.memories), {
    memoryCapture: { id: "fixture", version: "1",
      async extract(text) { extracted.push(text); return text === preference ? [text] : []; },
      async extractGroup(text) { extracted.push(text); return [text]; },
      async reviewGroup() { return []; } },
  });
  const preference = "I always prefer numbered steps for Orion instructions.";
  await client.updateOwnerMemory({ capture: true });
  assert.equal((await client.memoryCapture(bot.id)).enabled, false);
  await send(client, bot, "I always prefer private notes before opt-in.");
  const opted = await client.createBot("Opt in", "", { harnessId: "codex", personalCapture: true });
  assert.equal((await client.memoryCapture(opted.id)).enabled, true);
  assert.equal((await client.setMemoryCapture(bot.id, true)).enabled, true);
  const source = await send(client, bot, preference);
  const until = AbortSignal.timeout(8000);
  while (!(await client.listMemories(bot.id)).length) await sleep(20, undefined, { signal: until });
  const [note] = await client.listMemories(bot.id);
  assert.equal(note.createdFrom.runId, source.id);
  assert.equal(note.visibility, "private");
  assert.deepEqual(await probe(client, bot), [preference]);
  while (store.db.get("SELECT 1 FROM memory_capture_jobs")) await sleep(20, undefined, { signal: until });
  await send(client, bot, "remember: I always prefer tea.");
  const group = await client.createGroup("Room");
  await client.addGroupMember(group.id, "bot", bot.id);
  const groupRun = await send(client, bot, "Our team always uses numbered steps for Orion.", group);
  assert.deepEqual(JSON.parse(groupRun.output), []);
  assert.equal(store.memoryCaptureSource(groupRun.id), undefined);
  await client.updateOwnerMemory({ capture: false });
  assert.equal((await client.memoryCapture(bot.id)).enabled, false);
  assert.deepEqual(extracted, [preference, "probe Orion"]);
  assert.ok(!store.listMemories(bot.id).some(note => note.text === "probe Orion"));
});

test("a withdrawn note cannot reach the local CLI after ranking or a reply after dispatch", { timeout: 20000 }, async t => {
  const ranking = Promise.withResolvers();
  const resume = Promise.withResolvers();
  const dispatched = Promise.withResolvers();
  const finish = Promise.withResolvers();
  const calls = [];
  const { client, bot } = await embedded(t, async turn => {
    calls.push(turn.memories);
    dispatched.resolve();
    await finish.promise;
    return "stale response";
  }, { retriever: { async retrieve(_query, candidates) {
    ranking.resolve();
    await resume.promise;
    return candidates.map(note => note.text);
  } } });
  const chat = await client.createConversation(bot.id);
  const note = await client.addMemory(bot.id, "Orion terms", { pinned: true });
  const first = await client.sendMessage(chat.id, "Orion", randomUUID());
  await ranking.promise;
  await client.deleteMemory(bot.id, note.id);
  resume.resolve();
  assert.equal((await wait(client, first)).error, "memory_context_unavailable");
  assert.deepEqual(calls, []);
  await client.addMemory(bot.id, "Orion terms updated", { pinned: true });
  const second = await client.sendMessage(chat.id, "Orion", randomUUID());
  await dispatched.promise;
  await client.setMemoryUse(bot.id, false);
  finish.resolve();
  const done = await wait(client, second);
  assert.equal(done.error, "memory_context_unavailable");
  assert.equal(done.output, null);
  assert.deepEqual(calls, [["Orion terms updated"]]);
});

test("a disabled memory plugin keeps local chat working without reading saved notes", async t => {
  const { client, bot, store } = await embedded(t, turn => JSON.stringify(turn.memories), {}, "bot-memory");
  store.addMemory(bot.id, "Orion private", { pinned: true });
  assert.deepEqual(await probe(client, bot), []);
  assert.equal((await send(client, bot, "remember: Orion green")).output, "This deployment has disabled Bot memory.");
  assert.equal(store.listMemories(bot.id).length, 1);
});

test("the native memory Worker extracts a local preference and ranks it for a new CLI chat", async t => {
  const preference = "I always prefer numbered steps for Orion instructions.";
  const requests = [];
  const model = await startFakeModel(t, (body, response) => {
    const input = body.messages.findLast(message => message.role === "user")?.content ?? "";
    requests.push(input);
    const result = input.includes("[HX-1]") ? { user_profile: input.includes(preference) ? ["[HX-1] {Orion}"] : [] }
      : [{ info_id: "new", info_text: preference, result: "none", related_infos: {} }];
    modelReply(response, body, { role: "assistant", content: JSON.stringify(result) },
      { id: randomUUID(), model: "memory-fixture" });
  });
  const { start } = await harnessHost(t, { name: "memory-fixture", url: model.url });
  const { client } = await start();
  const bot = await client.createBot("Guide", "", { harnessId: "claude", personalCapture: true });
  const source = await send(client, bot, preference);
  const until = AbortSignal.timeout(20000);
  while (!(await client.listMemories(bot.id)).length) await sleep(50, undefined, { signal: until });
  const [note] = await client.listMemories(bot.id);
  assert.equal(note.createdFrom.runId, source.id);
  const run = await send(client, bot, "probe Orion");
  assert.deepEqual(JSON.parse(run.output), [preference]);
  const { memoryRecall } = await client.runContext(run.id);
  assert.equal(memoryRecall.strategy.id, "agent-core-bm25");
  assert.equal(memoryRecall.fallback, undefined);
  assert.ok(requests.some(input => input.includes("[HX-1]") && input.includes(preference)));
  while (!requests.some(input => input.includes("[HX-1]") && input.includes("probe Orion"))) {
    await sleep(50, undefined, { signal: until });
  }
  assert.deepEqual((await client.listMemories(bot.id)).map(note => note.text), [preference]);
});
