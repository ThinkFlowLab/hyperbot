import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { localAdmin, localWorkspaceId } from "../packages/persistence/dist/access.js";
import { Store } from "../packages/persistence/dist/store.js";

test("private archives enforce ownership and refuse live dependencies without changing shared state", t => {
  const store = new Store(":memory:");
  t.after(() => store.close());
  const peer = store.access.createUser("Peer");
  const app = store.access.createApplication("Shared app", ["bots"]);
  const create = () => store.createBotOnce("Owner", "Help", localAdmin, null, [], "original", true);
  const { bot } = create();
  const chat = store.createConversation(bot.id, localAdmin.userId);
  const remove = () => store.archiveChat("bot", bot.id, localAdmin);
  for (const [kind, id] of [["bot", bot.id], ["conversation", chat.id]]) {
    assert.equal(store.archiveChat(kind, id, { ...localAdmin, userId: peer.id }), "not_found");
    assert.equal(store.archiveChat(kind, id, { ...localAdmin, scopes: [] }), "forbidden");
    assert.equal(store.archiveChat(kind, id, { ...localAdmin, appId: app.id }), "forbidden");
  }
  const group = store.groups.create("Team", localAdmin.userId);
  store.groups.addMember(group.id, "bot", bot.id);
  assert.equal(store.archiveChat("conversation", group.id, localAdmin), "not_found");
  assert.equal(remove(), "in_use");
  store.groups.removeMember(group.id, "bot", bot.id);
  const share = store.workspaces.shareBot(localWorkspaceId, bot.id, app.id, peer.id);
  assert.equal(remove(), "in_use");
  store.workspaces.revokeBotShare(bot.id, share.id);
  const schedule = store.schedules.create({
    botId: bot.id, conversationId: chat.id, name: "Daily", instruction: "Summarize",
    startAtLocal: "2026-11-28T09:00", timeZone: "UTC", cadence: "daily",
  }, localAdmin, Date.UTC(2026, 10, 28, 9));
  assert.equal(remove(), "in_use");
  assert.equal(store.archiveChat("conversation", chat.id, localAdmin), "in_use");
  store.schedules.setEnabled(schedule.id, false);
  assert.equal(remove().kind, "bot");
  assert.equal(remove(), "not_found");
  assert.equal(create(), "conflict");
  assert.deepEqual(store.visibleBots(localAdmin), []);
  assert.equal(store.getConversation(chat.id, localAdmin.userId), undefined);
  assert.equal(store.getBot(bot.id), undefined);
  assert.equal(store.enqueue(bot.id, null, "new", randomUUID()), undefined);
});

test("archiving removes prior turns from recall and reuse but keeps the original run", t => {
  const store = new Store(":memory:");
  t.after(() => store.close());
  const bot = store.createBot("Private", "Help");
  store.configureMemoryCapture({ id: "native", version: "1" });
  store.setMemoryCapture(bot.id, true);
  const chat = store.createConversation(bot.id, localAdmin.userId);
  const erase = () => store.archiveChat("conversation", chat.id, localAdmin);
  const { run } = store.enqueue(bot.id, chat.id, "Longboat", randomUUID());
  assert.equal(erase(), "in_use");
  const first = store.claim();
  assert.equal(store.archiveChat("bot", bot.id, localAdmin), "in_use");
  store.finish(run.id, "succeeded", "Ready", null);
  store.releaseRunLease(first);
  const next = store.createConversation(bot.id, localAdmin.userId);
  const active = store.enqueue(bot.id, next.id, "Follow up", randomUUID()).run;
  store.claim();
  const find = () => store.previousTurns(active.id, { query: "Longboat" });
  assert.equal(find().length, 1);
  assert.equal(erase().id, chat.id);
  assert.equal(store.claimMemoryCapture(), undefined);
  assert.deepEqual(find(), []);
  assert.deepEqual(store.previousTurns(active.id, { id: run.id }), []);
  assert.equal(store.getRun(run.id).output, "Ready");
  assert.deepEqual(store.listConversations(bot.id, localAdmin.userId).map(c => c.id), [next.id]);
  assert.equal(store.enqueue(bot.id, chat.id, "retry", randomUUID()), undefined);
});
