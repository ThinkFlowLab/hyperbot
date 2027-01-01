import assert from "node:assert/strict";
import test from "node:test";
import { groupServices } from "../../packages/core/dist/index.js";
import { activatePlugins } from "../../packages/runtime/dist/index.js";
import { defaultGroupRouterPlugin } from "../../packages/persistence/dist/index.js";
import { localAdmin } from "../../packages/persistence/dist/access.js";
import { Store } from "../../packages/persistence/dist/store.js";

async function room(t, policy) {
  const host = await activatePlugins([defaultGroupRouterPlugin]);
  const messageRouter = host.require(groupServices.router);
  const store = new Store(":memory:", undefined, undefined, { messageRouter, handoffPolicy: policy });
  t.after(() => { store.close(); return host.close(); });
  const { id } = store.groups.create("Round", localAdmin.userId);
  const bots = ["Atlas", "Reviewer", "Editor"].map(name => store.createBot(name, "Reply in the group."));
  for (const bot of bots) store.groups.addMember(id, "bot", bot.id);
  const post = (text, key = text, quote, options) => store.postGroup(id, text, [], null, key, localAdmin, [], quote, undefined, options).dispatch;
  const finish = (run, text, ...indices) => {
    if (indices.length) {
      store.tools.createPause(run.id, "invite", [{ interruptId: "i", callId: "c", name: "invite_speakers",
        binding: "handoff:invite", definition: { effect: "handoff", version: "1" },
        parameters: { bot_ids: indices.map(i => bots[i].id), public_reply: text } }], Date.now() + 60_000);
      const [call] = store.tools.calls(store.tools.pause(run.id));
      assert(store.tools.beginCall(call.id));
      if (!store.completeInvitation(run.id, call.id)) store.finish(run.id, "succeeded", text, null);
    } else store.finish(run.id, "succeeded", text, null);
    store.releaseRunLease(run);
  };
  return { store, id, bots, post, finish, addresses: messageRouter.addresses };
}

test("explicit SDK recipients can run concurrently without consuming sibling replies", async t => {
  const { store, bots: [a, b], id, finish } = await room(t);
  store.postGroup(id, "Independent reviews", [a.id, b.id], null, "two", localAdmin);
  const first = store.claim(), second = store.claim();
  assert.deepEqual(new Set([first.botId, second.botId]), new Set([a.id, b.id]));
  finish(first, "@Reviewer First response");
  assert(store.groupChatPage(id).runs.every(entry => !entry.invitationMessageId));
  assert.deepEqual(store.historyBefore(second), []);
  finish(second, "Independent response");
});

test("room addresses respect explicit scope, quoted speech, names, email and ambiguity", async t => {
  const { bots, addresses } = await room(t);
  const [a, b, c] = bots.map(bot => bot.id);
  assert.deepEqual(addresses("＠Reviewer，@Atlas @Atlas", bots, "user"), [b, a]);
  assert.deepEqual(addresses("Editor：你觉得呢？", bots, "user"), []);
  for (const text of ["@everyone 说两句", "Please @everyone review", "Bonjour @all !", "各位 ＠所有人 请确认"]) {
    assert.deepEqual(addresses(text, bots, "user"), [a, b, c], text);
  }
  for (const text of ["Discuss `@everyone`", "说说“@everyone”", "> @everyone", "team@everyone.org"]) {
    assert.deepEqual(addresses(text, bots, "user"), [], text);
  }
  assert.deepEqual(addresses("@Atlas explain @everyone", bots, "user"), [a]);
  assert.deepEqual(addresses("大家各自说一下", bots, "user"), []);
  assert.deepEqual(addresses("Could each of you share a thought?", bots, "user"), []);
  assert.deepEqual(addresses("大家好", bots, "user"), []);
  assert.deepEqual(addresses("Editor，hello", bots, "user"), []);
  assert.deepEqual(addresses("@Atlas 用 @Reviewer 开头问他", bots, "user"), [a]);
  const variants = [...bots, { id: "another", name: "atlas" }];
  for (const author of ["user", "bot"]) {
    assert.deepEqual(addresses("@Atlas", variants, author), [a]);
    assert.deepEqual(addresses("@atlas", variants, author), ["another"]);
    assert.deepEqual(addresses("@ATLAS", variants, author), []);
    if (author === "bot") assert.deepEqual(addresses("@Atlas (another) Hi", variants, author), ["another"]);
    assert.deepEqual(addresses("@Atlas", [...bots, { id: "other", name: "Atlas" }], author), []);
  }
  assert.deepEqual(addresses("x@Atlas.net `@Atlas`\n> @Reviewer\n```\n@Editor\n```\n@AtlasPlus", bots, "user"), []);
  assert.deepEqual(addresses("@everyone Hi\nAsk @Atlas\n> @Reviewer\n@Editor, your view?", bots, "bot"), [c]);
});

test("only the live selector can end an open turn without replying", async t => {
  const { store, id, post, bots: [a, b], finish } = await room(t);
  const op = { operation: "quietRoom" };
  const original = post("Solo una anotación. Que nadie conteste.", "unique");
  const first = store.claim();
  chooseRoom(store, first, [b.id], false);
  assert.equal(store.agentStateOperation({ ...first, leaseId: "expired" }, op), undefined);
  assert.equal(store.agentStateOperation(first, op), true);
  store.releaseRunLease(first);
  assert.equal(store.getRun(first.id).state, "succeeded");
  assert.deepEqual(store.groupChatPage(id).messages.map(m => m.id), [original.message.id]);
  assert.equal(post(original.message.text, "unique").runs[0].id, first.id);
  assert.equal(store.claim(), undefined);
  post("@Atlas ask Reviewer to check");
  const directed = store.claim();
  chooseRoom(store, directed, [b.id], false);
  assert.equal(store.agentStateOperation(directed, op), false);
  finish(directed, "Done");
  const quote = store.groups.replyForRun(id, directed.id);
  for (const text of ["@Atals 请核对。", "＠Reviewre, check.", "@Atals. Check."]) {
    const saved = post(text, text, quote.id);
    assert.deepEqual(saved.message.routing, { kind: "quiet", botIds: [] });
    assert.deepEqual(saved.runs, []);
  }
  const reply = post("Follow up", "follow", quote.id);
  assert.equal(reply.runs[0].botId, a.id);
  const next = store.claim();
  chooseRoom(store, next, [b.id], false);
  assert.equal(store.agentStateOperation(next, op), false);
  finish(next, "Here");
});

test("inline mentions are references until assigned, independent of language", async t => {
  const { store, post, bots: [a, b, c], finish, addresses } = await room(t);
  const members = [a, b, c];
  for (const input of ["@Atlas 只回复确认，不要 @everyone 。", "@Atlas 不要@Reviewer参与。",
    "@Atlas solo tú, sin avisar a @Reviewer.", "@Atlas parler de @Reviewer et de @Editor",
    "@Atlas Please have @Reviewer verify this.", "@Atlas 读例子 'ask @Reviewer here'",
    "@Atlas 発言はあなただけで @Editor には回さないで"]) {
    assert.deepEqual(addresses(input, members, "user"), [a.id], input);
  }
  assert.deepEqual(addresses("@全员 汇报", members, "user"), members.map(m => m.id));
  assert.deepEqual(addresses("**@Reviewer** Hi", members, "user"), [b.id]);
  assert.deepEqual(addresses("@Reviewer/@Atlas Hi", members, "user"), [b.id, a.id]);
  assert.deepEqual(addresses("@Reviewer review. @Atlas edit.", members, "user"), [b.id, a.id]);
  assert.deepEqual(addresses("https://example.org/@Reviewer", members, "user"), []);
  const msg = post("@Atlas 回答，不要@Reviewer参与。");
  assert.deepEqual(msg.runs.map(r => r.botId), [a.id]);
  const lead = store.claim();
  chooseRoom(store, lead, [b.id, c.id], false);
  const key = `pa:${lead.botId}:${store.nativeAgentSessionId(lead)}:hyperbot_room`;
  store.agentStateOperation(lead, { operation: "put", key, data: { encoding: "text", data: "direct" } });
  assert.deepEqual(store.invitationTargets(lead.id), []);
  finish(lead, "@Reviewer join\n@Editor please check", 1, 2);
  assert.equal(store.claim(), undefined);
  post("@Atlas in your reply invite @Reviewer to check the result.");
  finish(store.claim(), "Ready.\n@Reviewer please check", 1);
  const next = store.claim();
  assert.equal(next.botId, b.id);
  finish(next, "Checked.");
  assert.equal(store.claim(), undefined);
  post("@Atlas draft and have @Reviewer follow with an independent check.");
  const start = store.claim();
  assert.equal(chooseRoom(store, start, [b.id, c.id], false).openFloor.directed, true);
  assert.equal(store.agentStateOperation(start, { operation: "selectSpeakers", names: [a.name, b.name] }), true);
  store.releaseRunLease(start);
  for (const bot of [a, b]) {
    const next = store.claim();
    assert.equal(next.botId, bot.id);
    finish(next, "Published.");
  }
  assert.equal(store.claim(), undefined);
});

test("word boundaries and longest unique names handle compact addresses", async t => {
  const { addresses } = await room(t);
  const bots = ["小苏", "小苏助理", "Writer", "田中"].map(name => ({ id: name, name }));
  for (const input of ["@小苏把这个转换成表格", "＠小苏，核实", "@小苏🙏", "@小苏帮我看看"]) {
    assert.deepEqual(addresses(input, bots, "user"), ["小苏"]);
  }
  assert.deepEqual(addresses("@小苏助理请复核", bots, "user"), ["小苏助理"]);
  assert.deepEqual(addresses("@Writer帮我写一句", bots, "user"), ["Writer"]);
  assert.deepEqual(addresses("@田中お願いします", bots, "user"), ["田中"]);
  for (const input of ["@WriterExtra", "hello@Writer.com", "「@小苏帮我」", "> @小苏帮我"]) {
    assert.deepEqual(addresses(input, bots, "user"), []);
  }
  assert.deepEqual(addresses("@小苏帮我", bots, "bot"), []);
});

test("compound handles cannot wake a shorter member or broadcast to the room", async t => {
  const { addresses, bots, post } = await room(t);
  for (const token of ["Atlas-Ops", "Atlas.team", "Atlas+ops", "Atlas_qa", "Atlas@host", "Atlas/sdk",
    "Atlas--2", "Atlas－部署", "Atlas.研究", "Atlas．研究", "everyone.team", "all.hands"]) {
    const text = "@" + token + " report";
    for (const author of ["user", "bot"]) assert.deepEqual(addresses(text, bots, author), [], text);
    assert.deepEqual(post(text).runs, [], text);
    const peer = { name: token, id: "full" };
    assert.deepEqual(addresses(text, [...bots, peer], "user"), [peer.id], text);
  }
  assert.deepEqual(addresses("@Atlas. Ready?", bots, "user"), [bots[0].id]);
  assert.deepEqual(addresses("Review now. @Atlas.研究请复核", [...bots, { id: "cn", name: "Atlas.研究" }], "user"), ["cn"]);
  assert.deepEqual(addresses("@Atlas/@Reviewer", bots, "user"), bots.slice(0, 2).map(b => b.id));
});

test("a public invitation relays the draft once, with a stable human dispatch and no late history", async t => {
  const { store, id, bots: [a, b, c], post, finish } = await room(t);
  const start = post("@Atlas 写一首诗");
  const root = store.claim();
  assert.equal(root.botId, a.id);
  assert.equal(store.steerConversation(id, true, localAdmin, "steer", "@Editor 另起一题", [], () => true), undefined);
  finish(root, "故园月明。\n@Reviewer 你怎么看？", 1);
  const reviewer = store.claim();
  assert.equal(reviewer.botId, b.id);
  const invitation = store.groups.replyForRun(id, root.id);
  const receiver = store.groupChatPage(id).runs.find(entry => entry.run.id === reviewer.id);
  assert.equal(receiver.sourceMessageId, start.message.id);
  assert.equal(receiver.invitationMessageId, invitation.id);
  const events = store.groups.eventsAfter(id, 0).filter(event => event.type === "group.run.state_changed" && event.run.id === reviewer.id);
  assert(events.length && events.every(event => event.invitationMessageId === invitation.id));
  assert.deepEqual(post("@Atlas 写一首诗").runs.map(r => r.id), [root.id]);
  assert.deepEqual(store.handoffTargets(reviewer.id).bots.map(bot => bot.id), [c.id]);
  const later = post("@Atlas unrelated");
  assert.deepEqual(store.historyBefore(reviewer).map(m => m.value.text), ["故园月明。\n@Reviewer 你怎么看？"]);
  finish(reviewer, "可删第二个字。\n@Editor 请润色\n> @Atlas 不要重复", 2);
  const other = store.claim();
  assert.equal(other.id, later.runs[0].id);
  finish(other, "unrelated");
  const editor = store.claim();
  assert.equal(editor.botId, c.id);
  assert.equal(store.groupChatPage(id).runs.find(entry => entry.run.id === editor.id).invitationMessageId,
    store.groups.replyForRun(id, reviewer.id).id);
  assert.equal(store.historyBefore(editor).length, 2);
  finish(editor, "Reviewer 谢谢，Atlas 好了");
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
  finish(store.claim(), "@Reviewer please", 1);
  assert.equal(store.claim(), undefined);
  allowed = true;
  post("@Atlas next");
  finish(store.claim(), "@Reviewer please", 1);
  allowed = false;
  const receiver = store.claim();
  if (receiver) {
    assert.equal(store.toolScope(receiver.id), undefined);
    finish(receiver, "do not publish");
    assert.equal(store.getRun(receiver.id).state, "failed");
  }
});

test("display highlights resolve exact member identifiers without issuing an invitation", async t => {
  const { bots, addresses } = await room(t);
  const target = bots[2].id;
  for (const text of [
    "@Editor 发言", "评论结束。@Editor 定稿。", "＠Editor，定稿。",
    "@Editor（" + target + "） 请定稿。", "Editor（" + target + "），请定稿。",
  ]) assert.deepEqual(addresses(text, bots, "bot"), [target], text);
  for (const text of [
    "转述 @Editor 的话。", "请 @Editor 发言", "有请 ＠Editor，定稿。", "@Editor（" + bots[0].id + "） 请定稿。",
    "Editor（unknown），请定稿。", "> 请 @Editor 发言", "Example: @Editor hello",
    "Please @everyone reply", "请 @NonMember 回复",
  ]) assert.deepEqual(addresses(text, bots, "bot"), [], text);
});

test("Agent Core schedules named speakers in order after the human addresses the lead", async t => {
  const { bots: [a, b, c], post, store, finish } = await room(t);
  const input = "@Atlas 起草一份公告，请 Editor 改写，最后让 Reviewer 检查日期。";
  const round = post(input);
  assert.deepEqual(round.runs.map(r => r.botId), [a.id]);
  const lead = store.claim();
  assert.equal(chooseRoom(store, lead, [b.id, c.id], false).openFloor.directed, true);
  const select = names => store.agentStateOperation(lead, { operation: "selectSpeakers", names });
  assert.equal(select([c.name, a.name]), false);
  assert.equal(select([a.name, c.name, b.name]), true);
  store.releaseRunLease(lead);
  for (const [index, bot] of [a, c, b].entries()) {
    const next = store.claim();
    assert.equal(next.botId, bot.id);
    assert.equal(store.claim(), undefined);
    assert.equal(store.historyBefore(next).length, index);
    finish(next, "Contribution " + index);
  }
  assert.deepEqual(post(input).runs.map(r => r.id), round.runs.map(r => r.id));
  assert.equal(store.claim(), undefined);
});

test("descriptions, exclusions, quoted examples and one-off transfers do not schedule extra roles", async t => {
  const { bots, addresses } = await room(t);
  for (const text of [
    "@Atlas 你觉得 Reviewer 和 Editor 的意见如何？",
    "@Atlas 请 Reviewer 评估方案，不要让 Editor 写终稿。",
    "@Atlas 解释这句话：“请 Reviewer 评估方案，请 Editor 写终稿。”",
    "@Atlas 请让 Reviewer 亲自回答，你不用代写。",
    "@Atlas 给我一个示例，请 Reviewer 评估方案，请 Editor 写终稿。",
  ]) assert.deepEqual(addresses(text, bots, "user"), [bots[0].id], text);
});

test("flattened handoffs are not receipts, replies or invitations, including split previews", async t => {
  const { store, post, finish, id } = await room(t);
  for (const marker of ["【本次执行】类型：新任务", "<invoke name=“delegate”>", "<parameter name='public_reply'>"]) {
    post("@Atlas " + marker);
    const run = store.claim();
    store.appendRunOutput(run, marker.slice(0, 3));
    store.appendRunOutput(run, marker.slice(3));
    store.appendRunOutput(run, "hidden arguments");
    assert.ok(!store.getRun(run.id).outputPreview);
    finish(run, marker + "\n@Reviewer not a call");
    assert.equal(store.getRun(run.id).error, "handoff_invalid");
    assert.equal(store.claim(), undefined);
  }
  assert.ok(store.groupChatPage(id).messages.every(m => m.authorKind === "user"));
});

test("a silent selection binds the named peer before a proxy draft or tool call", async t => {
  const { store, bots, post, finish, id } = await room(t);
  const input = "@Atlas 请让 Editor 亲自回答，你不用代写。";
  const initial = post(input);
  const sender = store.claim();
  assert.equal(chooseRoom(store, sender, [bots[1].id, bots[2].id], false).openFloor.directed, true);
  const select = name => store.agentStateOperation(sender, { operation: "selectSpeakers", names: [name] });
  assert.equal(select("Reviewer"), false);
  assert.equal(select("Editor"), true);
  store.releaseRunLease(sender);
  assert.equal(store.groups.replyForRun(id, sender.id), undefined);
  const receiver = store.claim();
  assert.equal(receiver.botId, bots[2].id);
  assert.deepEqual(store.executionContext(receiver.id).inputArtifacts, undefined);
  assert.equal(post(input).runs[0].id, initial.runs[0].id);
  finish(receiver, "My own answer");
  assert.deepEqual(store.groupChatPage(id).messages.map(m => m.text), [input, "My own answer"]);
  assert.equal(store.claim(), undefined);
});

test("no text fallback can bypass denied handoff policy or activate an example", async t => {
  const { store, post, finish, bots } = await room(t, { allows: () => false });
  post("@Atlas 请让 Editor 亲自回答，你不用代写。");
  const first = store.claim();
  chooseRoom(store, first, [bots[2].id], false);
  assert.equal(store.agentStateOperation(first, { operation: "selectSpeakers", names: ["Editor"] }), false);
  finish(first, "Unavailable.");
  assert.equal(store.claim(), undefined);
  post("@Atlas 例如“请让 Editor 亲自回答，你不用代写。”");
  const next = store.claim();
  assert.equal(chooseRoom(store, next, [bots[2].id], false).openFloor, undefined);
  finish(next, "Here is an explanation");
  assert.equal(store.getRun(next.id).state, "succeeded");
  assert.equal(store.claim(), undefined);
});

test("steering supersedes the original transfer request and never wakes the former recipient", async t => {
  const { store, post, finish, id } = await room(t);
  post("@Atlas 请让 Editor 亲自回答，你不用代写。");
  const first = store.claim();
  const update = store.steerConversation(id, true, localAdmin, "change", "不用转交了，直接告诉我时间。", [], () => true);
  assert.equal(update?.dispatch?.steering?.runId, first.id);
  finish(first, "Tomorrow morning.");
  assert.equal(store.getRun(first.id).state, "succeeded");
  assert.equal(store.claim(), undefined);
});

test("reordered natural assignments use exact members, never examples or duplicate names", async t => {
  const { bots, addresses } = await room(t);
  const [a, b, c] = bots.map(bot => bot.id);
  const english = "@Atlas Plan the trip. Ask Editor to review it, then have Reviewer give the summary.";
  assert.deepEqual(addresses(english, bots, "user"), [a]);
  assert.deepEqual(addresses(english, [...bots, { id: "another", name: "editor" }], "user"), [a]);
  assert.deepEqual(addresses("@Atlas 解释“开始。@Reviewer 回复。@Editor 定稿。”", bots, "user"), [a]);
  assert.deepEqual(addresses("引用原话「开始。@Reviewer 回复。」", bots, "bot"), []);
});

function chooseRoom(store, run, eligible, collective = true) {
  assert(store.saveRunContext(run, { fragments: [] }));
  const delegate = { name: "delegate", effect: "handoff", parameters: { properties: { bot_id: { enum: eligible } } } };
  store.rememberNativeRequest(run, { request: { input: run.input, tools: [delegate] }, toolBindings: { delegate: "handoff:group" } });
  if (!collective) return store.agentStateOperation(run, { operation: "group" });
  const key = `pa:${run.botId}:${store.nativeAgentSessionId(run)}:hyperbot_room`;
  store.agentStateOperation(run, { operation: "put", key, data: { encoding: "text", data: "all" } });
  return store.agentStateOperation(run, { operation: "group" });
}

test("an open turn keeps the first speaker, uses the frozen roster and waits for publication", async t => {
  const { post, store, id, bots: [a, b, c], finish } = await room(t);
  post("@Reviewer introduce the topic");
  finish(store.claim(), "The topic is the new site.");
  const text = 'Compare "quoted" options.\n> quoted line\n`example`';
  const turn = post(text);
  const first = store.claim();
  assert.equal(first.botId, b.id);
  const context = chooseRoom(store, first, [a.id, c.id]);
  assert.equal(context.source.text, text);
  assert.deepEqual(context.openFloor.members, [a.name, b.name, c.name]);
  assert.equal(context.openFloor.text.trim(), "Compare   options.");
  const late = store.createBot("Late", "Join later.");
  store.groups.addMember(id, "bot", late.id);
  assert.equal(store.claim(), undefined);
  finish(first, "My contribution.\n@Atlas What do you think?");
  for (const bot of [a, c]) {
    const next = store.claim();
    assert.equal(next.botId, bot.id);
    assert.equal(store.claim(), undefined);
    finish(next, "My view as " + bot.name);
  }
  assert.deepEqual(post(text).runs.map(r => r.id), turn.runs.map(r => r.id));
  assert.equal(store.claim(), undefined);
});

test("collective advice cannot override a directed turn, a quote or revoked handoff access", async t => {
  let allow = true;
  const { post, store, id, bots: [a, b], finish } = await room(t, { allows: () => allow });
  post("@Atlas initial");
  const directed = store.claim();
  assert.equal(chooseRoom(store, directed, [b.id]).openFloor, undefined);
  finish(directed, "One response.");
  assert.equal(store.claim(), undefined);
  const reply = store.groupChatPage(id).messages.at(-1);
  post("Expand on that.", "quote", reply.id);
  const quoted = store.claim();
  assert.equal(quoted.botId, a.id);
  assert.equal(chooseRoom(store, quoted, [b.id]).openFloor, undefined);
  finish(quoted, "Second response.");
  assert.equal(store.claim(), undefined);
  post("Open the floor");
  const lead = store.claim();
  chooseRoom(store, lead, [b.id]);
  allow = false;
  finish(lead, "My part.");
  assert.equal(store.claim(), undefined);
});

test("a provisional speaker can yield an open turn to an ordered subset without publishing", async t => {
  const { post, store, id, bots: [a, b, c], finish } = await room(t);
  const original = post("Hear from the other two");
  const lead = store.claim();
  chooseRoom(store, lead, [b.id, c.id], false);
  const select = names => store.agentStateOperation(lead, { operation: "selectSpeakers", names });
  assert.equal(select([c.name, "Unknown"]), false);
  assert.equal(select([b.name, b.name]), false);
  assert.equal(select([a.name]), false);
  assert.equal(select([c.name, b.name]), true);
  assert.equal(select([c.name, b.name]), undefined);
  store.releaseRunLease(lead);
  assert.equal(store.getRun(lead.id).state, "succeeded");
  assert.equal(store.groups.replyForRun(id, lead.id), undefined);
  for (const bot of [c, b]) {
    const next = store.claim();
    assert.equal(next.botId, bot.id);
    assert.equal(store.claim(), undefined);
    const context = chooseRoom(store, next, [], false);
    assert.deepEqual(context.speakerNames, [c.name, b.name]);
    assert.equal(context.source.text, "Hear from the other two");
    assert.equal(context.openFloor, undefined);
    assert.equal(store.handoffTargets(next.id), undefined);
    finish(next, "@Atlas join in");
  }
  assert.equal(store.claim(), undefined);
  assert.deepEqual(post("Hear from the other two").runs.map(r => r.id), original.runs.map(r => r.id));
});

test("speaker selection checks the lease, frozen roster, explicit addressee and current policy", async t => {
  let allow = true;
  const { post, store, bots: [a, b, c], finish } = await room(t, { allows: () => allow });
  const op = { operation: "selectSpeakers", names: [b.name] };
  post("@Atlas one voice");
  const directed = store.claim();
  chooseRoom(store, directed, [b.id], false);
  assert.equal(store.agentStateOperation(directed, op), false);
  finish(directed, "Here.");
  post("Change the speaker");
  const lead = store.claim();
  assert.equal(lead.botId, a.id);
  chooseRoom(store, lead, [b.id], false);
  assert.equal(store.agentStateOperation({ ...lead, leaseId: "stale" }, op), undefined);
  assert.equal(store.agentStateOperation(lead, { ...op, names: [c.name] }), false);
  allow = false;
  assert.equal(store.agentStateOperation(lead, op), false);
  allow = true;
  assert.equal(store.agentStateOperation(lead, op), true);
  store.releaseRunLease(lead);
  const chosen = store.claim();
  assert.equal(chosen.botId, b.id);
  allow = false;
  assert.equal(store.canExecute(chosen.id), false);
});

test("steering invalidates a pending selection before any teammate is scheduled", async t => {
  const { store, post, id, finish, bots: [, b] } = await room(t);
  post("Can someone else weigh in?");
  const lead = store.claim();
  chooseRoom(store, lead, [b.id], false);
  const update = store.steerConversation(id, true, localAdmin, "change", "Actually, stop here.", [], () => true);
  assert.equal(update.dispatch.steering.runId, lead.id);
  assert.equal(store.agentStateOperation(lead, { operation: "selectSpeakers", names: [b.name] }), false);
  assert.equal(store.agentStateOperation(lead, { operation: "quietRoom" }), false);
  finish(lead, "Stopping.");
  assert.equal(store.claim(), undefined);
});

test("repeating a quoted address does not invite a peer, but a direct invitation still works", async t => {
  const { store, post, finish, bots: [, b] } = await room(t);
  for (const text of ['@Atlas Repeat “@Reviewer Please respond”', '@Atlas Explain `@Reviewer Please respond`',
    "@Atlas Quote 'call @Reviewer'",
    '@Atlas Translate\n> @Reviewer Please respond']) {
    post(text);
    finish(store.claim(), "@Reviewer Please respond");
    assert.equal(store.claim(), undefined);
  }
  post("@Atlas Ask for another view");
  finish(store.claim(), "My view; @Reviewer Your turn?", 1);
  assert.equal(store.claim().botId, b.id);
});

test("the provisional Bot can take its own scheduled turn after another member", async t => {
  const { store, post, id, finish, bots: [a, b, c] } = await room(t);
  const original = post("Could the two of you alternate?");
  const lead = store.claim();
  chooseRoom(store, lead, [b.id, c.id], false);
  assert.equal(store.agentStateOperation(lead, { operation: "selectSpeakers", names: [b.name, a.name] }), true);
  store.releaseRunLease(lead);
  for (const bot of [b, a]) {
    const next = store.claim();
    assert.equal(next.botId, bot.id);
    assert.equal(store.canExecute(next.id), true);
    finish(next, bot.name);
  }
  const replies = store.groupChatPage(id).messages.filter(m => m.replyTo?.messageId === original.message.id);
  assert.deepEqual(replies.map(m => m.authorId), [b.id, a.id]);
  assert.equal(store.claim(), undefined);
});

test("ordered speakers keep the original recorder's consent and cannot learn retroactively", async t => {
  for (const enabled of [false, true]) {
    const { store, post, bots: [a, b], finish } = await room(t);
    store.configureMemoryCapture({ id: "fixture", version: "1" }, true);
    store.setMemoryCapture(a.id, enabled);
    store.setMemoryCapture(b.id, true);
    post("@Atlas All builds need signatures. Reviewer, explain the process.");
    const lead = store.claim();
    chooseRoom(store, lead, [b.id], false);
    store.setMemoryCapture(a.id, true);
    assert.equal(store.agentStateOperation(lead, { operation: "selectSpeakers", names: [a.name, b.name] }), true);
    store.releaseRunLease(lead);
    const recorder = store.claim();
    finish(recorder, "OK");
    const peer = store.claim();
    finish(peer, "OK");
    assert.equal(store.memoryCaptureSource(recorder.id)?.botId, enabled ? a.id : undefined);
    assert.equal(store.memoryCaptureSource(peer.id), undefined);
    assert.equal(store.claimMemoryCapture()?.runId, enabled ? recorder.id : undefined);
  }
});

test("direct invitations can return to previous speakers beyond eight turns", async t => {
  const { store, bots: [a, b], post, finish, id } = await room(t);
  const start = post("@Atlas start");
  let previous;
  for (let i = 0; i < 14; i++) {
    const current = store.claim();
    assert.equal(current?.botId, i % 2 ? b.id : a.id);
    assert.equal(store.claim(), undefined);
    const item = store.groupChatPage(id).runs.find(x => x.run.id === current.id);
    assert.equal(item.sourceMessageId, start.message.id);
    if (previous) assert.equal(item.invitationMessageId, store.groups.replyForRun(id, previous.id).id);
    const to = i % 2 ? "Atlas" : "Reviewer";
    finish(current, i === 13 ? "> @Atlas example\n@Reviewer self" : `Draft ${i}\n@${to} next\n@${to} one more`, ...(i === 13 ? [] : [i % 2 ? 0 : 1]));
    previous = current;
  }
  assert.equal(store.claim(), undefined);
  assert.deepEqual(post("@Atlas start").runs.map(r => r.id), start.runs.map(r => r.id));
  assert.equal(store.claim(), undefined);
});

test("a return invitation cannot bypass a revoked handoff or a pending sibling", async t => {
  let allowed = true;
  const { store, post, finish } = await room(t, { allows: () => allowed });
  post("@Atlas start");
  finish(store.claim(), "@Reviewer review\n@Editor edit", 1, 2);
  const reviewer = store.claim();
  finish(reviewer, "@Editor still working?", 2);
  allowed = false;
  const editor = store.claim();
  if (editor) finish(editor, "@Atlas revise", 0);
  assert.equal(store.claim(), undefined);
  allowed = true;
  post("@Atlas another");
  finish(store.claim(), "@Reviewer please check", 1);
  const next = store.claim();
  allowed = false;
  finish(next, "@Atlas revise", 0);
  assert.equal(store.claim(), undefined);
});

test("local scheduling rejects a changed roster and never invites a late joiner", async t => {
  const { store, id, post, finish } = await room(t);
  const local = store.createBot("Local", "", localAdmin.userId, null, [], false, "codex");
  store.groups.addMember(id, "bot", local.id);
  post("@Local ready");
  finish(store.claim(), "Ready");
  const join = name => store.groups.addMember(id, "bot", store.createBot(name, "").id);
  post("First round");
  const first = store.claim();
  const plan = store.harnessRoom(first);
  join("New");
  assert.equal(plan.apply("ALL"), false);
  finish(first, "Only me");
  assert.equal(store.claim(), undefined);
  post("Second round");
  const second = store.claim();
  assert.equal(store.harnessRoom(second).apply("ALL"), true);
  join("Late");
  finish(second, "My part");
  const speakers = [];
  for (let next; (next = store.claim());) {
    speakers.push(store.runBot(next.id).name);
    finish(next, "Here");
  }
  assert.deepEqual(speakers, ["Atlas", "Reviewer", "Editor", "New"]);
});

test("oversized room addresses reject the whole post and leave the key reusable", async t => {
  const { store, bots, id } = await room(t);
  for (let i = 0; i < 6; i++) {
    const bot = store.createBot("Peer" + i, "Review");
    store.groups.addMember(id, "bot", bot.id);
    bots.push(bot);
  }
  for (const text of ["FYI，@everyone check", "＠所有人，请确认", bots.map(b => "@" + b.name).join(" ")]) {
    assert.equal(store.postGroup(id, text, [], null, "draft", localAdmin).error, "too_many_recipients");
  }
  assert.equal(store.groups.messages(id).length, 0);
  assert.equal(store.claim(), undefined);
  assert.equal(store.postGroup(id, "Discuss `@everyone`", [], null, "draft", localAdmin).dispatch.runs.length, 1);
});

test("explicit sequential turns wait, share public history and bind order and mode on replay", async t => {
  const { store, bots: [a, b], id, finish } = await room(t);
  const post = (ids, mode = "sequential") => store.postGroup(id, "Review", ids, null, "review", localAdmin, [], undefined, mode);
  const ids = [b.id, a.id];
  const initial = post(ids).dispatch;
  assert.deepEqual(initial.message.routing, { kind: "multiple", botIds: ids });
  const first = store.claim();
  assert.equal(first.botId, b.id);
  assert.equal(store.claim(), undefined);
  finish(first, "Draft");
  const second = store.claim();
  assert.equal(second.botId, a.id);
  assert.deepEqual(store.historyBefore(second).map(m => m.value.text), ["Draft"]);
  finish(second, "Reviewed");
  assert.deepEqual(post(ids).dispatch.runs.map(r => r.id), initial.runs.map(r => r.id));
  assert.equal(post(ids, "parallel").error, "idempotency_conflict");
  assert.equal(post([...ids].reverse()).error, "idempotency_conflict");
});

test("mentions only keeps unaddressed messages quiet but permits direct and quoted replies", async t => {
  const { store, bots: [a], id, finish, post } = await room(t);
  store.updateGroupSettings(id, localAdmin.userId, { mentionsOnly: true });
  assert.equal(post("Atlas, thanks").runs.length, 0);
  assert.equal(post("Just saying hello").message.routing.kind, "quiet");
  assert.equal(post("＠Atlas check").runs[0].botId, a.id);
  const run = store.claim();
  finish(run, "Here");
  const quote = store.groups.replyForRun(id, run.id);
  const su = store.createBot("小苏", "Help");
  store.groups.addMember(id, "bot", su.id);
  assert.equal(post("@小苏帮我写一句广告语。").runs[0].botId, su.id);
  assert.equal(post("Follow up", "q", quote.id).runs[0].botId, a.id);
  assert.equal(post("Thank you").runs.length, 0);
  store.updateGroupSettings(id, localAdmin.userId, { mentionsOnly: false });
  assert.equal(post("Resume").runs.length, 1);
});

test("a compact public relay crosses two hops without interpreting table cells as invitations", async t => {
  const { store, id, post, finish, bots: [a, b, c], addresses } = await room(t);
  for (const text of ["| user | @Editor |", "Q | @Editor notes", "Q｜@Editor 接口文档",
    "“Q｜@Editor 接第三棒”", "> Q｜@Editor 接第三棒", "Q｜@Editor 接棒 | more"])
    assert.deepEqual(addresses(text, [a, b, c], "bot"), [], text);
  const first = post("@Atlas relay to Reviewer then Editor");
  finish(store.claim(), "Draft 17\n@Reviewer check", 1);
  const second = store.claim();
  assert.equal(second.botId, b.id);
  finish(second, "KMRT｜金额 68\n@Editor 接第三棒", 2);
  const third = store.claim();
  assert.equal(third?.botId, c.id);
  assert.equal(store.groupChatPage(id).runs.at(-1).invitationMessageId, store.groups.replyForRun(id, second.id).id);
  finish(third, "KMRT 73");
  assert.deepEqual(post(first.message.text).runs.map(r => r.id), first.runs.map(r => r.id));
  assert.equal(store.claim(), undefined);
});

test("repeated identical public requests cannot loop but a fresh human round can repeat one", async t => {
  const { store, post, finish } = await room(t);
  for (const key of ["first", "fresh"]) {
    post("@Atlas start", key);
    finish(store.claim(), "@Reviewer review", 1);
    finish(store.claim(), "@Atlas revise", 0);
    finish(store.claim(), "@Reviewer review", 1);
    assert.equal(store.claim(), undefined);
  }
});

test("even changing invitation text has a finite public round budget", async t => {
  const { store, post, finish } = await room(t);
  post("@Atlas start");
  for (let i = 0; i < 32; i++) finish(store.claim(), (i % 2 ? "@Atlas " : "@Reviewer ") + i, i % 2 ? 0 : 1);
  assert.equal(store.claim(), undefined);
});

test("the native selector and speaker opt into public roles together", async t => {
  const { store, id, bots: [a, b], post } = await room(t);
  const set = (bot, label) => store.updateGroupSettings(id, localAdmin.userId, { botRole: { botId: bot.id, label } });
  set(a, "Editor");
  set(b, "Reviewer");
  post("Who can help?");
  const run = store.claim();
  const legacy = chooseRoom(store, run, [b.id], false);
  assert(!("roles" in legacy.openFloor) && !("responsibility" in legacy));
  const read = () => store.agentStateOperation(run, { operation: "group", includeResponsibility: true });
  assert.deepEqual(read().openFloor.roles, [{ name: a.name, label: "Editor" }, { name: b.name, label: "Reviewer" }]);
  assert.equal(read().responsibility, "Editor");
  set(a, "");
  assert.equal(read().responsibility, null);
});

test("native context marks only queued visible requests and passes references without quote bodies", async t => {
  const { store, post, finish } = await room(t);
  const first = post("@Atlas ongoing");
  const active = store.claim();
  const waiting = post("@Atlas later", "queued", first.message.id);
  const other = post("@Reviewer review", "review", waiting.message.id);
  const run = store.claim();
  assert.equal(run.id, other.runs[0].id);
  const fragments = store.historyBefore(run).map(({ id }) => ({ kind: "source", sourceId: id }));
  assert(store.saveRunContext(run, { fragments }));
  store.rememberNativeRequest(run, { request: { input: run.input }, toolBindings: {} });
  const legacy = store.agentStateOperation(run, { operation: "group" });
  assert(!("replyToMessageId" in legacy.source));
  assert(!legacy.messages.some(m => "queuedRequest" in m || "replyToMessageId" in m));
  const read = () => store.agentStateOperation(run, { operation: "group", includeMessageContext: true });
  const { source, messages } = read();
  assert.deepEqual(messages.map(m => [m.id, m.queuedRequest]), [[first.message.id, undefined], [waiting.message.id, true]]);
  assert.equal(source.replyToMessageId, waiting.message.id);
  assert.equal(messages[1].replyToMessageId, first.message.id);
  assert(!("replyTo" in source) && !("replyTo" in messages[1]));
  finish(active, "Published after the cutoff");
  assert.equal(store.claim().id, waiting.runs[0].id);
  assert.deepEqual(read().messages.map(m => [m.id, m.queuedRequest]), [[first.message.id, undefined], [waiting.message.id, undefined]]);
});

test("scheduled model input identifies only visible evidence from this human turn", async t => {
  const { store, id, post, finish } = await room(t);
  post("@Atlas previous");
  finish(store.claim(), "Old value");
  post("@Atlas @Reviewer @Editor relay");
  finish(store.claim(), "New value");
  const run = store.claim();
  const ids = store.historyBefore(run).map(m => m.id);
  assert.equal(ids.length, 3);
  assert(store.saveRunContext(run, { fragments: ids.map(sourceId => ({ kind: "source", sourceId })) }));
  store.rememberNativeRequest(run, { request: { input: run.input }, toolBindings: {} });
  const result = store.agentStateOperation(run, { operation: "group" });
  assert.deepEqual(result.roundReplyIds, ids.slice(-1));
  assert.equal(result.groupId, id);
  finish(run, "Review");
  assert.equal(chooseRoom(store, store.claim(), [], false).roundReplyIds, undefined);
});

test("only a committed invitation can dispatch a peer, regardless of wording", async t => {
  const { store, post, finish, bots: [, reviewer] } = await room(t);
  for (const [input, output] of [
    ["@Atlas 点名 Reviewer 接棒", "@Reviewer please review"],
    ["@Atlas 点名 Reviewer 接棒", "金额533\n@Reviewer 请审核"],
    ["@Atlas 点名 Reviewer 接棒", "金额533，@Editor 请审核"],
    ["@Atlas Discuss Reviewer", "金额533，@Reviewer 请审核"],
    ["@Atlas 不要点名 Reviewer", "金额533，@Reviewer 接棒"],
    ["@Atlas 点名 Reviewer 接棒", "金额533，@Reviewer 的方案"],
    ["@Atlas 点名 Reviewer 接棒", "金额533，`@Reviewer 请审核`"],
    ["@Atlas 点名 Reviewer 接棒", "> 金额533，@Reviewer 请审核"],
    ["@Atlas 点名 Reviewer 接棒", "例如，@Reviewer 请审核"],
    ["@Atlas 点名 Reviewer 接棒", "| 结果 | @Reviewer 请审核 |"],
    ["@Atlas 点名 Reviewer 接棒", "金额533 | @Reviewer 接棒 | more"],
    ["@Atlas 点名 Reviewer 接棒", "金额533 | @Editor 接棒"],
    ["@Atlas 不要点名 Reviewer", "金额533 | @Reviewer 接棒"],
    ["@Atlas 不要让 Reviewer 接棒", "金额533，@Reviewer 请审核"],
  ]) {
    post(input, input + output);
    finish(store.claim(), output);
    assert.equal(store.claim(), undefined);
  }
  for (const text of ["金额533，@Reviewer 请审核", "金额533，@Reviewer接棒复述", "金额533，请 @Reviewer 接棒"]) {
    post("@Atlas 点名 Reviewer 接棒", "relay-" + text);
    finish(store.claim(), text);
    assert.equal(store.claim(), undefined);
  }
  for (const text of ["@Atlas 点名 Reviewer 接棒", "@Atlas Draft a paragraph"]) {
    post(text, "direct-" + text);
    finish(store.claim(), "金额533\n@Reviewer 请审核", 1);
    const next = store.claim();
    assert.equal(next?.botId, reviewer.id);
    finish(next, "Done");
  }
});

test("the lean tool catalog requires an explicit room mode", async t => {
  const { store, post, finish } = await room(t);
  post("@Atlas Answer.", "text", undefined, { toolMode: "text" });
  const text = store.claim();
  assert.equal(store.canOmitGroupTools(text.id), true);
  finish(text, "OK");
  for (const [input, omit] of [
    ["/room-text\n@Atlas Answer.", false],
    ["@Atlas Answer. No tools.", false],
    ["@Atlas 回答。不用工具，不访问文件。", false],
    ["@Atlas Answer. No tools?", false],
    ["@Atlas Translate.\n> No tools.", false],
    ["@Atlas Explain.\n```\nNo tools.\n```", false],
    ["Everyone share an idea. No tools.", false],
    ["@Atlas Compare with Reviewer. No tools.", false],
    ["@Atlas 请点名 Reviewer 接棒。不用工具。", false],
    ["@Atlas 不要点名 Reviewer 接棒。不用工具。", false],
  ]) {
    post(input);
    const run = store.claim();
    assert.equal(store.canOmitGroupTools(run.id), omit, input);
    finish(run, "OK");
  }
});
