import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { join } from "node:path";
import { createApi } from "../packages/http/dist/api.js";
import { Store } from "../packages/persistence/dist/store.js";
import { localOwnerId } from "../packages/persistence/dist/access.js";
import { KeywordMemories, RecentTurns } from "../packages/core/dist/index.js";
import { HyperbotClient } from "../packages/sdk/dist/index.js";
import { testDirectory } from "./support/process.mjs";

test("the archive contract rejects applications and preserves removal across restarts", async t => {
  const database = join(await testDirectory(t, "chat-archives-"), "state.sqlite");
  const token = randomUUID();
  async function start(legacy = false) {
    const store = new Store(database);
    if (legacy) store.archiveChat = undefined;
    const app = createApi({ store, token, memories: store, retriever: new KeywordMemories(), compressor: new RecentTurns(),
      runtime: { async execute({ runId }) { return { protocol: 1, runId, output: "Done" }; } } });
    t.after(() => app.close());
    const address = await app.listen({ port: 0, host: "127.0.0.1" });
    return { store, client: new HyperbotClient(address, token), address, app };
  }
  const { client, store, address, app } = await start();
  const application = store.access.createApplication("Limited", ["bots"]);
  const scoped = new HyperbotClient(address, store.access.issueCredential(application.id, localOwnerId).token);
  const supported = async sdk => (await sdk.capabilities()).features.includes("private-chat-archive");
  assert(await supported(client));
  assert(!await supported(scoped));
  const bot = await client.createBot("Archive me", "Help.", { idempotencyKey: "create-bot" });
  const create = () => client.createConversation(bot.id, "create-chat");
  const chat = await create();
  await assert.rejects(scoped.deleteBot(bot.id), { status: 403 });
  await assert.rejects(scoped.deleteConversation(chat.id), { status: 403 });
  const group = await client.createGroup("Group");
  await assert.rejects(client.deleteConversation(group.id), { status: 404 });
  await client.addGroupMember(group.id, "bot", bot.id);
  await assert.rejects(client.deleteBot(bot.id), { status: 409, code: "chat_in_use" });
  await client.removeGroupMember(group.id, "bot", bot.id);
  const receipt = await client.deleteConversation(chat.id);
  assert.deepEqual(receipt, { id: chat.id, kind: "conversation", archivedAt: new Date(receipt.archivedAt).toISOString() });
  await assert.rejects(client.conversationChat(chat.id), { status: 404 });
  await assert.rejects(client.sendMessage(chat.id, "Hello", randomUUID()), { status: 404 });
  await assert.rejects(create(), { status: 409, code: "idempotency_conflict" });
  assert.deepEqual(await client.listConversations(bot.id), []);
  const next = await client.createConversation(bot.id, undefined, { reuseExisting: true });
  assert.notEqual(next.id, chat.id);
  assert.equal((await client.deleteBot(bot.id)).kind, "bot");
  await app.close();
  const reopened = (await start()).client;
  assert.deepEqual(await reopened.listBots(), []);
  await assert.rejects(reopened.deleteBot(bot.id), { status: 404 });
  await assert.rejects(reopened.getBot(bot.id), { status: 404 });
  await assert.rejects(reopened.conversationChat(next.id), { status: 404 });
  await assert.rejects(reopened.createBot("Archive me", "Help.", { idempotencyKey: "create-bot" }), { status: 409 });
  const legacy = (await start(true)).client;
  assert(!await supported(legacy));
  await assert.rejects(legacy.deleteBot(bot.id), { status: 503 });
});
