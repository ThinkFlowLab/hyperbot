import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { localAdmin, localWorkspaceId } from "../../packages/persistence/dist/access.js";
import { Store } from "../../packages/persistence/dist/store.js";

test("private archives enforce ownership, clean up bot dependencies, and keep groups intact", t => {
  const store = new Store(":memory:");
  t.after(() => store.close());
  const peer = store.access.createUser("Peer");
  const app = store.access.createApplication("Shared app", ["bots"]);
  const create = () => store.createBotOnce("Owner", "Help", localAdmin, null, [], "original", true);
  const { bot } = create();
  const helper = store.createBot("Helper", "Assist");
  const chat = store.createConversation(bot.id, localAdmin.userId);
  const remove = () => store.archiveChat("bot", bot.id, localAdmin);
  for (const [kind, id] of [["bot", bot.id], ["conversation", chat.id]]) {
    assert.equal(store.archiveChat(kind, id, { ...localAdmin, userId: peer.id }), "not_found");
    assert.equal(store.archiveChat(kind, id, { ...localAdmin, scopes: [] }), "forbidden");
    assert.equal(store.archiveChat(kind, id, { ...localAdmin, appId: app.id }), "forbidden");
  }
  const group = store.groups.create("Team", localAdmin.userId);
  store.groups.addMember(group.id, "bot", bot.id);
  store.groups.addMember(group.id, "bot", helper.id);
  assert.equal(store.archiveChat("conversation", group.id, localAdmin), "not_found");
  store.workspaces.shareBot(localWorkspaceId, bot.id, app.id, peer.id);
  const schedule = store.schedules.create({
    botId: bot.id, conversationId: chat.id, name: "Daily", instruction: "Summarize",
    startAtLocal: "2026-11-28T09:00", timeZone: "UTC", cadence: "daily",
  }, localAdmin, Date.UTC(2026, 10, 28, 9));
  assert.equal(store.archiveChat("conversation", chat.id, localAdmin), "in_use");
  const activeRun = store.enqueue(bot.id, chat.id, "Working", randomUUID()).run;
  const claimed = store.claim();
  const deleted = remove();
  assert.equal(deleted.kind, "bot");
  assert.deepEqual(deleted.stopped.map(item => item.runId), [activeRun.id]);
  store.releaseRunLease(claimed);
  assert.equal(store.getRun(activeRun.id).state, "failed");
  assert.equal(Boolean(store.schedules.get(schedule.id).enabled), false);
  assert.deepEqual(store.workspaces.botShares(bot.id), []);
  assert.deepEqual(store.groups.botIds(group.id), [helper.id]);
  assert.equal(store.groups.get(group.id)?.id, group.id);
  assert.equal(remove(), "not_found");
  assert.equal(create(), "conflict");
  assert.deepEqual(store.visibleBots(localAdmin).map(b => b.id), [helper.id]);
  assert.equal(store.getConversation(chat.id, localAdmin.userId), undefined);
  assert.equal(store.getBot(bot.id), undefined);
  assert.equal(store.enqueue(bot.id, null, "new", randomUUID()), undefined);
});

test("disbanding a group enforces ownership, stops active runs, disables automations, and preserves member bots", t => {
  const store = new Store(":memory:");
  t.after(() => store.close());
  const peer = store.access.createUser("Peer");
  const app = store.access.createApplication("Shared app", ["groups"]);
  const bot = store.createBot("Member", "Help");
  const group = store.groups.create("Project room", localAdmin.userId);
  store.groups.addMember(group.id, "bot", bot.id);
  store.groups.addMember(group.id, "user", peer.id);
  assert.equal(store.disbandGroup(group.id, { ...localAdmin, userId: peer.id }), "not_found");
  assert.equal(store.disbandGroup(group.id, { ...localAdmin, scopes: ["bots"] }), "forbidden");
  assert.equal(store.disbandGroup(group.id, { ...localAdmin, appId: app.id }), "forbidden");
  const schedule = store.schedules.create({
    botId: bot.id, groupId: group.id, name: "Standup", instruction: "Post standup",
    startAtLocal: "2026-11-28T09:00", timeZone: "UTC", cadence: "daily",
  }, localAdmin, Date.UTC(2026, 10, 28, 9));
  const posted = store.postGroup(group.id, "Status check", [bot.id], null, randomUUID(), localAdmin);
  assert(!("error" in posted));
  const groupRun = posted.dispatch.runs[0];
  const claimed = store.claim();
  const disbanded = store.disbandGroup(group.id, localAdmin);
  assert.equal(disbanded.kind, "group");
  assert.equal(disbanded.id, group.id);
  assert.deepEqual(disbanded.stopped.map(item => item.runId), [groupRun.id]);
  store.releaseRunLease(claimed);
  assert.equal(store.getRun(groupRun.id).state, "failed");
  assert.equal(Boolean(store.schedules.get(schedule.id).enabled), false);
  assert.equal(store.groups.get(group.id), undefined);
  assert.deepEqual(store.groups.list(localAdmin.userId), []);
  assert.deepEqual(store.groups.list(peer.id), []);
  assert.equal(store.groups.hasMember(group.id, "user", localAdmin.userId), false);
  assert.equal(store.disbandGroup(group.id, localAdmin), "not_found");
  // Member bot remains intact and usable in private chats
  assert.equal(store.getBot(bot.id)?.id, bot.id);
  const privateChat = store.createConversation(bot.id, localAdmin.userId);
  assert.ok(store.enqueue(bot.id, privateChat.id, "Still here", randomUUID()));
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
  assert.equal(erase(), "in_use");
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
