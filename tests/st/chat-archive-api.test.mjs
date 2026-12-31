import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { join } from "node:path";
import { createApi } from "../../packages/http/dist/api.js";
import { Store } from "../../packages/persistence/dist/store.js";
import { localOwnerId } from "../../packages/persistence/dist/access.js";
import { KeywordMemories, RecentTurns } from "../../packages/core/dist/index.js";
import { HyperbotClient } from "../../packages/sdk/dist/index.js";
import { testDirectory } from "../support/process.mjs";

test("the archive contract rejects applications and preserves removal across restarts", async t => {
  const database = join(await testDirectory(t, "chat-archives-"), "state.sqlite");
  const token = randomUUID();
  async function start(legacy = false) {
    const store = new Store(database);
    if (legacy) { store.archiveChat = undefined; store.disbandGroup = undefined; }
    const app = createApi({ store, token, memories: store, retriever: new KeywordMemories(), compressor: new RecentTurns(),
      runtime: { async execute({ runId }) { return { protocol: 1, runId, output: "Done" }; } } });
    t.after(() => app.close());
    const address = await app.listen({ port: 0, host: "127.0.0.1" });
    return { store, client: new HyperbotClient(address, token), address, app };
  }
  const { client, store, address, app } = await start();
  const application = store.access.createApplication("Limited", ["bots", "groups"]);
  const scoped = new HyperbotClient(address, store.access.issueCredential(application.id, localOwnerId).token);
  const supported = async sdk => (await sdk.capabilities()).features.includes("private-chat-archive");
  const canDisband = async sdk => (await sdk.capabilities()).features.includes("group-disband");
  assert(await supported(client));
  assert(await canDisband(client));
  assert(!await supported(scoped));
  assert(!await canDisband(scoped));
  const bot = await client.createBot("Archive me", "Help.", { idempotencyKey: "create-bot" });
  const keeper = await client.createBot("Keeper", "Stay intact.");
  const create = () => client.createConversation(bot.id, "create-chat");
  const chat = await create();
  await assert.rejects(scoped.deleteBot(bot.id), { status: 403 });
  await assert.rejects(scoped.deleteConversation(chat.id), { status: 403 });
  const group = await client.createGroup("Group");
  await assert.rejects(scoped.deleteGroup(group.id), { status: 403 });
  await assert.rejects(client.deleteConversation(group.id), { status: 404 });
  await client.addGroupMember(group.id, "bot", bot.id);
  await client.addGroupMember(group.id, "bot", keeper.id);
  const post = (conversationId, text) => store.conversations.insert({ conversationId, text, authorId: localOwnerId,
    authorName: "Owner", authorKind: "user" });
  const firstHit = post(chat.id, "Sapphire 糯米蛋糕");
  post(group.id, "Sapphire 生日蛋糕");
  const peer = store.access.createUser("Peer");
  const privateBot = store.createBot("Private", "Assist.", peer.id);
  post(store.createConversation(privateBot.id, peer.id).id, "Sapphire private");
  const otherApp = store.access.createApplication("Other", ["bots"]);
  post(store.createConversation(keeper.id, localOwnerId, otherApp.id).id, "Sapphire hidden");
  assert.deepEqual((await scoped.searchConversations("sapphire", 2)).map(h => h.conversationId), [group.id, chat.id]);
  assert.equal((await client.searchConversations("糯米"))[0].messageId, firstHit.id);
  assert.deepEqual((await client.searchConversations("蛋糕", 1)).map(h => h.kind), ["group"]);
  await assert.rejects(client.searchConversations(" "), { status: 400 });
  await assert.rejects(client.searchConversations("test", 51), { status: 400 });
  const receipt = await client.deleteConversation(chat.id);
  assert.deepEqual(receipt, { id: chat.id, kind: "conversation", archivedAt: new Date(receipt.archivedAt).toISOString() });
  await assert.rejects(client.conversationChat(chat.id), { status: 404 });
  await assert.rejects(client.sendMessage(chat.id, "Hello", randomUUID()), { status: 404 });
  await assert.rejects(create(), { status: 409, code: "idempotency_conflict" });
  assert.deepEqual(await client.listConversations(bot.id), []);
  const next = await client.createConversation(bot.id, undefined, { reuseExisting: true });
  assert.notEqual(next.id, chat.id);
  // Deleting a bot removes it from groups without breaking those groups
  assert.deepEqual(await client.searchConversations("糯米"), []);
  const botReceipt = await client.deleteBot(bot.id);
  assert.deepEqual(botReceipt, { id: bot.id, kind: "bot", archivedAt: new Date(botReceipt.archivedAt).toISOString() });
  assert.deepEqual((await client.listGroupMembers(group.id)).filter(m => m.kind === "bot").map(m => m.id), [keeper.id]);
  // Disbanding the group archives it while keeping member bots intact
  const groupReceipt = await client.deleteGroup(group.id);
  assert.deepEqual(await client.searchConversations("Sapphire"), []);
  assert.deepEqual(groupReceipt, { id: group.id, kind: "group", archivedAt: new Date(groupReceipt.archivedAt).toISOString() });
  assert.deepEqual(await client.listGroups(), []);
  await assert.rejects(client.groupChat(group.id), { status: 404 });
  await assert.rejects(client.postGroupMessage(group.id, "Hello", [keeper.id], randomUUID()), { status: 404 });
  await assert.rejects(client.deleteGroup(group.id), { status: 404 });
  assert.equal((await client.getBot(keeper.id)).id, keeper.id);
  await app.close();
  const reopened = (await start()).client;
  assert.deepEqual((await reopened.listBots()).map(b => b.id), [keeper.id]);
  assert.deepEqual(await reopened.listGroups(), []);
  await assert.rejects(reopened.deleteBot(bot.id), { status: 404 });
  await assert.rejects(reopened.getBot(bot.id), { status: 404 });
  await assert.rejects(reopened.deleteGroup(group.id), { status: 404 });
  await assert.rejects(reopened.groupChat(group.id), { status: 404 });
  await assert.rejects(reopened.conversationChat(next.id), { status: 404 });
  await assert.rejects(reopened.createBot("Archive me", "Help.", { idempotencyKey: "create-bot" }), { status: 409 });
  const legacy = (await start(true)).client;
  assert(!await supported(legacy));
  assert(!await canDisband(legacy));
  await assert.rejects(legacy.deleteBot(bot.id), { status: 503 });
  await assert.rejects(legacy.deleteGroup(group.id), { status: 503 });
});
