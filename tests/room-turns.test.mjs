import assert from "node:assert/strict";
import test from "node:test";
import { groupServices } from "../packages/core/dist/index.js";
import { activatePlugins } from "../packages/runtime/dist/index.js";
import { defaultGroupRouterPlugin } from "../packages/persistence/dist/index.js";
import { localAdmin } from "../packages/persistence/dist/access.js";
import { Store } from "../packages/persistence/dist/store.js";

async function room(t, policy) {
  const host = await activatePlugins([defaultGroupRouterPlugin]);
  const messageRouter = host.require(groupServices.router);
  const store = new Store(":memory:", undefined, undefined, { messageRouter, handoffPolicy: policy });
  t.after(() => { store.close(); return host.close(); });
  const { id } = store.groups.create("Round", localAdmin.userId);
  const bots = ["Atlas", "Reviewer", "Editor"].map(name => store.createBot(name, "Reply in the group."));
  for (const bot of bots) store.groups.addMember(id, "bot", bot.id);
  const post = (text, key = text, quote) => store.postGroup(id, text, [], null, key, localAdmin, [], quote).dispatch;
  const finish = (run, text) => {
    store.finish(run.id, "succeeded", text, null);
    store.releaseRunLease(run);
  };
  return { store, id, bots, post, finish, addresses: messageRouter.addresses };
}

test("explicit SDK recipients can run concurrently without consuming sibling replies", async t => {
  const { store, bots: [a, b], id, finish } = await room(t);
  store.postGroup(id, "Independent reviews", [a.id, b.id], null, "two", localAdmin);
  const first = store.claim(), second = store.claim();
  assert.deepEqual(new Set([first.botId, second.botId]), new Set([a.id, b.id]));
  finish(first, "First response");
  assert.deepEqual(store.historyBefore(second), []);
  finish(second, "Independent response");
});

test("room addresses respect explicit scope, quoted speech, names, email and ambiguity", async t => {
  const { bots, addresses } = await room(t);
  const [a, b, c] = bots.map(bot => bot.id);
  assert.deepEqual(addresses("＠Reviewer，@Atlas @Atlas", bots, "user"), [b, a]);
  assert.deepEqual(addresses("Editor：你觉得呢？", bots, "user"), [c]);
  assert.deepEqual(addresses("@everyone 说两句", bots, "user"), [a, b, c]);
  assert.deepEqual(addresses("大家各自说一下", bots, "user"), [a, b, c]);
  assert.deepEqual(addresses("Could each of you share a thought?", bots, "user"), [a, b, c]);
  assert.deepEqual(addresses("大家好", bots, "user"), []);
  assert.deepEqual(addresses("@Atlas 用 @Reviewer 开头问他", bots, "user"), [a]);
  assert.deepEqual(addresses("@Atlas", [...bots, { id: "another", name: "atlas" }], "user"), []);
  assert.deepEqual(addresses("x@Atlas.net `@Atlas`\n> @Reviewer\n```\n@Editor\n```\n@AtlasPlus", bots, "user"), []);
  assert.deepEqual(addresses("@everyone Hi\nAsk @Atlas\n> @Reviewer\n@Editor, your view?", bots, "bot"), [c]);
});

test("a public invitation relays the draft once, with a stable human dispatch and no late history", async t => {
  const { store, id, bots: [a, b, c], post, finish } = await room(t);
  const start = post("@Atlas 写一首诗");
  const root = store.claim();
  assert.equal(root.botId, a.id);
  assert.equal(store.steerConversation(id, true, localAdmin, "steer", "@Editor 另起一题", [], () => true), undefined);
  finish(root, "故园月明。\n@Reviewer 你怎么看？");
  const reviewer = store.claim();
  assert.equal(reviewer.botId, b.id);
  assert.deepEqual(post("@Atlas 写一首诗").runs.map(r => r.id), [root.id]);
  assert.deepEqual(store.handoffTargets(reviewer.id).bots.map(bot => bot.id), [c.id]);
  const later = post("@Atlas unrelated");
  assert.deepEqual(store.historyBefore(reviewer).map(m => m.value.text), ["故园月明。\n@Reviewer 你怎么看？"]);
  finish(reviewer, "可删第二个字。\n@Editor 请润色\n@Atlas 不要重复");
  const other = store.claim();
  assert.equal(other.id, later.runs[0].id);
  finish(other, "unrelated");
  const editor = store.claim();
  assert.equal(editor.botId, c.id);
  assert.equal(store.historyBefore(editor).length, 2);
  finish(editor, "@Reviewer 谢谢\n@Atlas 好了");
  assert.equal(store.claim(), undefined);
  const messages = store.groupChatPage(id).messages.filter(m => m.replyTo?.messageId === start.message.id);
  assert.deepEqual(messages.map(m => m.authorId), [a.id, b.id, c.id]);
  assert.equal(post("好啊").runs[0].botId, c.id);
  assert.equal(post("再来一句", "quote", messages[0].id).runs[0].botId, a.id);
});

test("broadcast speakers take turns and never wake the same member twice", async t => {
  const { post, store, bots, finish } = await room(t);
  const turn = post("@everyone 大家分别说一下");
  assert.equal(turn.runs.length, bots.length);
  for (const bot of bots) {
    const run = store.claim();
    assert.equal(run.botId, bot.id);
    assert.equal(store.claim(), undefined);
    finish(run, "@Atlas 再来\n@Reviewer 来吧\n@Editor 也来");
  }
  assert.equal(store.claim(), undefined);
});

test("public invitations honor handoff policy at delivery and again at execution", async t => {
  let allowed = false;
  const { post, store, finish } = await room(t, { allows: () => allowed });
  post("@Atlas first");
  finish(store.claim(), "@Reviewer please");
  assert.equal(store.claim(), undefined);
  allowed = true;
  post("@Atlas next");
  finish(store.claim(), "@Reviewer please");
  allowed = false;
  const receiver = store.claim();
  if (receiver) {
    assert.equal(store.toolScope(receiver.id), undefined);
    finish(receiver, "do not publish");
    assert.equal(store.getRun(receiver.id).state, "failed");
  }
});

test("direct invitations in natural speech accept exact member identifiers but not other text", async t => {
  const { bots, addresses } = await room(t);
  const target = bots[2].id;
  for (const text of [
    "请 @Editor 发言", "评论结束。@Editor 定稿。", "有请 ＠Editor，定稿。",
    "@Editor（" + target + "） 请定稿。", "Editor（" + target + "），请定稿。",
  ]) assert.deepEqual(addresses(text, bots, "bot"), [target], text);
  for (const text of [
    "转述 @Editor 的话。", "@Editor（" + bots[0].id + "） 请定稿。",
    "Editor（unknown），请定稿。", "> 请 @Editor 发言", "Example: @Editor hello",
    "Please @everyone reply", "请 @NonMember 回复",
  ]) assert.deepEqual(addresses(text, bots, "bot"), [], text);
});
