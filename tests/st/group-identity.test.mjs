import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import roomPrompts from "../../packages/agent-core/worker/room-prompts.json" with { type: "json" };
import { HyperbotClient } from "../../packages/sdk/dist/index.js";
import { answer, modelTurn, nativeProduct } from "../../apps/chat/test/advanced-product-native-fixture.mjs";

test("native groups keep the addressed Bot identity and never summarize teammates as self", { timeout: 45000 }, async t => {
  const calls = [];
  const { client, address } = await nativeProduct(t, body => {
    const system = body.messages.filter(m => m.role === "system").map(m => m.content).join("\n");
    if (system.startsWith("Write a brief opening line")) return answer("");
    if (JSON.stringify(body.messages).includes('"decision":"ignore|respond|intervene"')) {
      return answer(JSON.stringify({ decision: "ignore", effort: "quick", reason: "fixture" }));
    }
    calls.push(body.messages);
    if (system.includes("Respond with TEXT ONLY")) return answer("<summary>bot-b (me)</summary>");
    const identity = system.match(/Your group identity: (\{[^\n]+\})/);
    return answer(identity ? JSON.parse(identity[1]).name : "bot-b");
  });
  const a = await client.createBot("bot-a", "test bot");
  const b = await client.createBot("bot-b", "bot-b");
  const group = await client.createGroup("Two Bots");
  for (const bot of [a, b]) await client.addGroupMember(group.id, "bot", bot.id);
  async function ask(bot, input) {
    const { runs: [run] } = await client.postGroupMessage(group.id, { input, mentionedBotIds: [bot.id] }, randomUUID());
    return (await client.waitForRun(run.id, undefined, t.signal)).output;
  }
  const service = await client.createServicePrincipal("Notes", (await client.currentUser()).id);
  const feeder = await client.createApplication("Feed", ["groups"]);
  await client.addGroupMember(group.id, "user", service.id);
  const feed = new HyperbotClient(address, await client.issueAppCredential(feeder.id, service.id));
  for (let n = 0; n < 11; n++) await feed.postGroupMessage(group.id, { input: "Note " + n }, randomUUID());
  assert.equal(await ask(b, "Introduce yourself."), b.name);
  assert.equal(await ask(a, "你是谁"), a.name);
  const last = calls.at(-1);
  assert(last.some(m => m.role === "system" && m.content.includes(a.id)));
  assert(last.some(m => m.role === "user" && m.content.includes(b.id) && m.content.includes("bot-b")));
  assert(!last.some(m => m.role === "assistant"));
  for (const [index, text] of ["那就这么办", "please hold off", "nouveau sujet"].entries()) {
    assert.equal(await ask(b, text), b.name);
    const messages = calls.at(-1);
    assert.equal(messages.at(-1).content, text);
    assert.equal(messages.filter(m => m.role === "assistant").length, index + 1);
    assert(messages.filter(m => m.role === "assistant").every(m => m.content === b.name));
    assert(messages.some(m => m.role === "user" && m.content.includes(a.id) && m.content.includes(a.name)));
    assert.doesNotMatch(JSON.stringify(messages), /The human agrees|accepts_offer/);
  }
  assert.doesNotMatch(JSON.stringify(calls), /history_summaries|Respond with TEXT ONLY/);
});

test("a group answer survives a host tool pause once, with the original speakers", { timeout: 45000 }, async t => {
  const calls = [];
  const { client } = await nativeProduct(t, body => {
    if (JSON.stringify(body.messages).includes('"decision":"ignore|respond|intervene"')) {
      return answer(JSON.stringify({ decision: "ignore", effort: "quick", reason: "fixture" }));
    }
    if (!body.tools?.length) return answer("");
    const { call, results } = modelTurn(body);
    calls.push(body.messages);
    if (calls.length === 1) return answer("Shall I check the time for the launch?");
    return results.length ? answer("Checked.") : call("clock", "get_utc_time", {});
  });
  const bot = await client.createBot("Guide", "Help.");
  await client.setBotTool(bot.id, "get_utc_time", true);
  const group = await client.createGroup("Launch");
  await client.addGroupMember(group.id, "bot", bot.id);
  await client.updateGroupSettings(group.id, { botRole: { botId: bot.id, label: "Launch coordinator" } });
  for (const input of ["Plan a launch for Kestrel-17.", "Please do."]) {
    const { runs: [run] } = await client.postGroupMessage(group.id, { input, mentionedBotIds: [bot.id] }, randomUUID());
    const result = await client.waitForRun(run.id, undefined, t.signal);
    assert.equal(result.state, "succeeded", result.error);
  }
  assert.equal(calls.length, 3);
  assert(calls[2].some(m => m.role === "tool"));
  for (const messages of calls.slice(1)) {
    const system = messages.filter(m => m.role === "system").map(m => m.content).join("\n");
    assert.ok(system.includes(roomPrompts.ROOM_VOICE), "missing group reply instructions");
    assert.ok(system.includes(roomPrompts.ROOM_ROLE), "missing role instructions");
    assert.ok(!system.includes("Launch coordinator"));
    assert.equal(messages.filter(m => m.role === "user" && m.content.includes("Launch coordinator")).length, 1);
    assert.equal(messages.filter(m => m.role === "user" && m.content.includes("Kestrel-17")).length, 1);
    assert.equal(messages.filter(m => m.role === "assistant" && m.content === "Shall I check the time for the launch?").length, 1);
    assert.equal(messages.filter(m => m.role === "user" && m.content === "Please do.").length, 1);
  }
});

test("fallback compaction preserves teammate attribution without converting it to an assistant claim", async t => {
  const { WorkerRuntime } = await import("../../packages/agent-core/dist/index.js");
  const { serveFixture } = await import("../support/openai.mjs");
  let messages;
  const origin = await serveFixture(t, async (req, res) => {
    const body = JSON.parse(Buffer.concat(await Array.fromAsync(req)));
    messages = body.messages;
    res.end(JSON.stringify({ protocol: 1, runId: body.runId, processor: "FullCompactProcessor", output: "Summary" }));
  });
  const runtime = new WorkerRuntime(new URL(origin), "fixture");
  await runtime.compactContext({ budget: 200, sources: [
    { id: "1", kind: "group_message", value: { authorKind: "bot", authorName: "bot-b", text: "I am bot-b" } },
  ] });
  assert.deepEqual(messages, [{ role: "user", text: "[bot] bot-b: I am bot-b" }]);
});

test("host-assigned group replies skip redundant participation calls", { timeout: 45000 }, async t => {
  const calls = [];
  const { client } = await nativeProduct(t, body => {
    const system = body.messages.filter(m => m.role === "system").map(m => m.content).join("\n");
    if (system.startsWith("Choose the audience")) {
      calls.push("audience");
      return answer("invalid decision");
    }
    if (system.includes('"decision":"ignore|respond|intervene"')) {
      calls.push("participation");
      return answer(JSON.stringify({ decision: "ignore", effort: "quick", reason: "fixture" }));
    }
    calls.push("answer");
    return answer("Ready.");
  });
  const a = await client.createBot("Atlas", "Help.");
  const b = await client.createBot("Reviewer", "Help.");
  const group = await client.createGroup("Routing");
  for (const bot of [a, b]) await client.addGroupMember(group.id, "bot", bot.id);

  async function ask(message, speakers) {
    const key = randomUUID();
    const { runs } = await client.postGroupMessage(group.id, message, key);
    assert.deepEqual(runs.map(run => run.botId).sort(), speakers.map(bot => bot.id).sort());
    for (const run of runs) {
      const result = await client.waitForRun(run.id, undefined, t.signal);
      assert.equal(result.output, "Ready.", result.error);
    }
    const replay = await client.postGroupMessage(group.id, message, key);
    assert.deepEqual(replay.runs.map(run => run.id).sort(), runs.map(run => run.id).sort());
    return calls.splice(0);
  }

  const addressed = await ask({ input: "@Atlas report", mentionedBotIds: [a.id] }, [a]);
  assert.deepEqual(await ask({ input: "Only reply Ready. Example: @Atlas @everyone",
    audience: "selected", mentionedBotIds: [b.id] }, [b]), ["answer"]);
  const quote = (await client.listGroupMessages(group.id)).find(m => m.authorId === a.id);
  const multiple = await ask({ input: "Review", mentionedBotIds: [a.id, b.id] }, [a, b]);
  const quoted = await ask({ input: "Continue", replyToMessageId: quote.id }, [a]);
  const open = await ask({ input: "What next?" }, [a]);
  assert.deepEqual(await ask({ input: "Who should answer? No tools." }, [a]), ["audience", "answer"]);
  assert.deepEqual({ addressed, multiple, quoted, open }, {
    addressed: ["answer"], multiple: ["answer", "answer"], quoted: ["answer"], open: ["audience", "answer"],
  });
});

test("Agent Core resolves natural assignments before any Bot publishes and never expands explicit SDK recipients", { timeout: 45000 }, async t => {
  const calls = [];
  const { client } = await nativeProduct(t, body => {
    const system = body.messages.filter(m => m.role === "system").map(m => m.content).join("\n");
    if (system.startsWith("Choose the audience")) {
      const turn = JSON.parse(body.messages.findLast(m => m.role === "user").content);
      calls.push(turn);
      return answer(JSON.stringify({ intent: "three independent parts", participation: "collective",
        audience: "SELECT", botIds: [bots[0], bots[2], bots[1]], confidence: "high" }));
    }
    if (system.startsWith("Write a brief opening line")) return answer("");
    return answer("Ready.");
  });
  const group = await client.createGroup("Routing");
  const bots = [];
  for (const name of ["Atlas", "Reviewer", "Editor"]) {
    const bot = await client.createBot(name, "Reply in the group.");
    await client.addGroupMember(group.id, "bot", bot.id);
    bots.push(bot.id);
  }
  const input = "@Atlas inicia el informe. Editor lo adapta. Reviewer cierra con su valoración.";
  const key = randomUUID();
  const post = () => client.postGroupMessage(group.id, { input, audience: "collaborate" }, key);
  const initial = await post();
  assert.equal(initial.runs.length, 1);
  const run = await client.waitForRun(initial.runs[0].id, undefined, t.signal);
  assert.equal(run.state, "succeeded", run.error);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].collaborate, true);
  let speakers = [];
  for (let i = 0; i < 160 && speakers.length < 3; i++) {
    await new Promise(resolve => setTimeout(resolve, 50));
    speakers = (await client.listGroupMessages(group.id)).filter(m => m.authorKind === "bot").map(m => m.authorId);
  }
  assert.deepEqual(speakers, [bots[0], bots[2], bots[1]]);
  assert.equal((await post()).runs[0].id, run.id);
  const explicit = await client.postGroupMessage(group.id, { input, mentionedBotIds: [bots[0]] }, randomUUID());
  await client.waitForRun(explicit.runs[0].id, undefined, t.signal);
  assert.equal(calls.length, 1);
});

test("an open request identifies its addressee from the roster without suggesting the initial speaker", { timeout: 45000 }, async t => {
  const choices = [];
  const { client } = await nativeProduct(t, body => {
    const system = body.messages[0].content;
    if (system.startsWith("Write a brief opening line")) return answer("");
    if (!system.startsWith("Choose the audience")) return answer("OK");
    const state = JSON.parse(body.messages.at(-1).content);
    choices.push(state);
    const editor = state.roster.find(member => member.label === "Editor");
    return answer(JSON.stringify({ intent: "confirm", participation: "individual", confidence: "high",
      audience: "SELECT", botIds: [editor.id] }));
  });
  const first = await client.createBot("Robin", "Check drafts.");
  const editor = await client.createBot("Robin Lee", "Write drafts.");
  const { id } = await client.createGroup("Studio");
  for (const bot of [first, editor]) await client.addGroupMember(id, "bot", bot.id);
  await client.updateGroupSettings(id, { botRole: { botId: editor.id, label: "Editor" } });
  const input = "@Robin Lee, only you should confirm. Don't ask @Robin. Example: “@everyone please reply”.";
  const key = randomUUID();
  const post = () => client.postGroupMessage(id, { input }, key);
  const initial = await post();
  assert.deepEqual(initial.runs.map(run => run.botId), [first.id]);
  await client.waitForRun(initial.runs[0].id, undefined, t.signal);
  assert.equal(choices.length, 1);
  assert.equal(choices[0].new_message.text, input);
  assert.equal(Object.hasOwn(choices[0], "provisional"), false);
  assert.deepEqual(choices[0].roster.map(member => member.id), [first.id, editor.id]);
  const selected = (await client.groupChat(id)).runs.find(r => r.run.botId === editor.id);
  assert(selected);
  assert.equal((await client.waitForRun(selected.run.id, undefined, t.signal)).output, "OK");
  assert.equal((await post()).runs[0].id, initial.runs[0].id);
  const messages = (await client.listGroupMessages(id)).filter(m => m.authorKind === "bot");
  assert.deepEqual(messages.map(m => m.authorId), [editor.id]);
  assert.equal(messages[0].replyTo.messageId, initial.message.id);
});

test("resuming a visible draft selects its author across an unrelated same-name reply", { timeout: 45000 }, async t => {
  const choices = [];
  const { client } = await nativeProduct(t, body => {
    const system = body.messages[0].content;
    if (system.startsWith("Write a brief opening line")) return answer("");
    if (!system.startsWith("Choose the audience")) return answer("Done");
    const state = JSON.parse(body.messages.at(-1).content);
    choices.push(state);
    return answer(JSON.stringify({ decision: "respond", intent: "revise the agenda", confidence: "high",
      audience: "RESUME", participation: "individual", historyIndex: 1, botIds: [] }));
  });
  const author = await client.createBot("Robin", "Prepare agendas.");
  const reviewer = await client.createBot("Robin", "Check budgets.");
  const { id } = await client.createGroup("Planning");
  for (const bot of [author, reviewer]) await client.addGroupMember(id, "bot", bot.id);
  for (const [bot, input] of [[author, "Draft the agenda"], [reviewer, "Check the budget"]]) {
    const { runs } = await client.postGroupMessage(id, { input, mentionedBotIds: [bot.id] }, randomUUID());
    assert.equal((await client.waitForRun(runs[0].id, undefined, t.signal)).state, "succeeded");
  }
  const key = randomUUID();
  const post = () => client.postGroupMessage(id, { input: "Add lunch to the earlier agenda" }, key);
  const { message, runs } = await post();
  assert.equal(runs[0].botId, reviewer.id);
  await client.waitForRun(runs[0].id, undefined, t.signal);
  const selected = (await client.groupChat(id)).runs.find(r => r.sourceMessageId === message.id && r.run.botId === author.id);
  assert(selected);
  assert.equal((await client.waitForRun(selected.run.id, undefined, t.signal)).state, "succeeded");
  assert.equal((await post()).message.id, message.id);
  assert.equal(choices.length, 1);
  assert.equal(choices[0].history[1].botId, author.id);
  const replies = (await client.listGroupMessages(id)).filter(m => m.replyTo?.messageId === message.id);
  assert.deepEqual(replies.map(m => m.authorId), [author.id]);
});

test("a same-name follow-up identifies the silent Bot by its roster ID across restart", { timeout: 45000 }, async t => {
  const choices = [];
  const answers = [];
  const host = await nativeProduct(t, body => {
    const system = body.messages[0].content;
    if (system.startsWith("Write a brief opening line")) return answer("");
    if (!system.startsWith("Choose the audience")) {
      answers.push(body.messages);
      return answer("Ready");
    }
    const state = JSON.parse(body.messages.at(-1).content);
    choices.push(state);
    return answer(JSON.stringify({ intent: "ask the other member", participation: "individual", confidence: "high",
      audience: "SELECT", botIds: state.last_exchange.did_not_speak_ids }));
  });
  const { client } = host;
  const bots = [await client.createBot("Robin", "Edit."), await client.createBot("Robin", "Review.")];
  const { id } = await client.createGroup("Two Robins");
  for (const bot of bots) await client.addGroupMember(id, "bot", bot.id);
  const { runs: [first] } = await client.postGroupMessage(id, { input: "Check in.", mentionedBotIds: [bots[1].id] }, randomUUID());
  assert.equal((await client.waitForRun(first.id, undefined, t.signal)).state, "succeeded");
  const { client: next } = await host.boot({ replaceWorker: true });
  const key = randomUUID();
  const send = () => next.postGroupMessage(id, { input: "Only the one who did not speak should answer." }, key);
  const { message, runs: [initial] } = await send();
  await next.waitForRun(initial.id, undefined, t.signal);
  assert.equal(choices.length, 1);
  assert.deepEqual(choices[0].last_exchange, { spoke_ids_in_order: [bots[1].id], did_not_speak_ids: [bots[0].id] });
  assert.deepEqual(choices[0].history.at(-1), { from: "Robin", kind: "bot", botId: bots[1].id, text: "Ready" });
  assert.equal(Object.hasOwn(choices[0].history[0], "botId"), false);
  const target = (await next.groupChat(id)).runs.find(r => r.sourceMessageId === message.id && r.run.botId === bots[0].id);
  assert(target);
  assert.equal((await next.waitForRun(target.run.id, undefined, t.signal)).state, "succeeded");
  assert.equal((await send()).message.id, message.id);
  const replies = (await next.listGroupMessages(id)).filter(m => m.replyTo?.messageId === message.id);
  assert.deepEqual(replies.map(m => m.authorId), [bots[0].id]);
  const { room } = JSON.parse(answers.at(-1).at(-2).content);
  assert.equal(room.anotherBotSharesYourName, true);
  assert.equal(room.youSpokeInLastExchange, false);
  assert(answers.at(-1).some(m => m.role === "user" && m.content.startsWith("[Other Bot] ") && m.content.includes(bots[1].id)));
  assert(!answers.at(-1).some(m => m.role === "assistant" && m.content === "Ready"));
});

test("the answering Bot sees its own current room label and the requester's messages by ID", { timeout: 45000 }, async t => {
  const turns = [];
  const { client, address } = await nativeProduct(t, body => {
    if (body.messages[0].content.startsWith("Write a brief opening line")) return answer("");
    turns.push(body.messages);
    return answer("Done");
  });
  const owner = await client.currentUser();
  const guest = await client.createUser(owner.name);
  const app = await client.createApplication("Group member", ["groups"]);
  const peer = new HyperbotClient(address, await client.issueAppCredential(app.id, guest.id));
  const bot = await client.createBot("Guide", "Help.");
  const group = await client.createGroup("Operations");
  const other = await client.createGroup("Other");
  for (const room of [group, other]) await client.addGroupMember(room.id, "bot", bot.id);
  await client.addGroupMember(group.id, "user", guest.id);
  const set = (room, label) => client.updateGroupSettings(room.id, { botRole: { botId: bot.id, label } });
  await set(other, "Night shift");
  await client.updateGroupSettings(group.id, { mentionsOnly: true });
  for (const [sender, input] of [[client, "My code is red"], [peer, "My code is blue"]]) {
    assert.deepEqual((await sender.postGroupMessage(group.id, { input }, randomUUID())).runs, []);
  }
  const input = "@Guide What was my code?";
  for (const [sender, author, label, own, otherCode] of [
    [client, owner, 'Day "A"', "red", "blue"], [peer, guest, "Dispatch", "blue", "red"], [peer, guest, "", "blue", "red"],
  ]) {
    await set(group, label);
    const { runs: [run] } = await sender.postGroupMessage(group.id, { input, audience: "selected", mentionedBotIds: [bot.id] }, randomUUID());
    assert.equal((await client.waitForRun(run.id, undefined, t.signal)).output, "Done");
    const messages = turns.at(-1);
    assert.equal(messages.at(-1).content, input);
    assert.deepEqual(JSON.parse(messages.at(-2).content).room,
      { author: author.name, authorId: author.id, responsibility: label || null });
    assert(messages.some(m => m.content.startsWith("[Current requester]") && m.content.includes("My code is " + own)));
    assert(messages.some(m => m.content.startsWith("[Other sender]") && m.content.includes("My code is " + otherCode)));
    assert(!messages.some(m => m.content.includes("Night shift")));
    if (label) assert(!messages.some(m => m.role === "system" && m.content.includes(label)));
  }
});

test("the selector uses current public roles and can end a turn without a response", { timeout: 45000 }, async t => {
  const choices = [];
  const answers = [];
  let requests = 0;
  const { client } = await nativeProduct(t, body => {
    requests++;
    if (!body.messages[0].content.startsWith("Choose the audience")) {
      if (!body.messages[0].content.startsWith("Write a brief opening line")) answers.push(body.messages);
      return answer("25%");
    }
    const state = JSON.parse(body.messages.at(-1).content);
    choices.push(state);
    if (choices.length === 1) return answer(JSON.stringify({
      intent: "archive", confidence: "high", participation: "silent", audience: "NONE", botIds: [],
    }));
    const reviewer = state.roster.find(role => role.label === "审稿人");
    return answer(JSON.stringify({ intent: "review", confidence: "high", participation: "individual",
      audience: reviewer ? "SELECT" : "ONE", botIds: reviewer ? [reviewer.id] : [] }));
  });
  const { id } = await client.createGroup("Launch");
  const other = await client.createGroup("Other");
  const first = await client.createBot("小林", "private instructions");
  const second = await client.createBot("小苏", "private role");
  for (const bot of [first, second]) await client.addGroupMember(id, "bot", bot.id);
  await client.addGroupMember(other.id, "bot", second.id);
  const set = (group, label) => client.updateGroupSettings(group, { botRole: { botId: second.id, label } });
  await set(other.id, "Other room label");
  await set(id, "审稿人");
  const post = input => client.postGroupMessage(id, { input }, randomUUID());
  const archive = await post("谢谢，已解决。请不用回复。");
  const closed = await client.waitForRun(archive.runs[0].id, undefined, t.signal);
  assert.equal(closed.state, "succeeded", closed.error);
  assert.equal(requests, 1);
  assert.deepEqual((await client.listGroupMessages(id)).filter(m => m.authorKind === "bot"), []);
  const turn = await post("请审稿人复核 10/40 并回复百分数。其他人不用回复。");
  const initial = await client.waitForRun(turn.runs[0].id, undefined, t.signal);
  assert.equal(initial.state, "succeeded", initial.error);
  assert.deepEqual(choices[0].roster.find(m => m.id === second.id), { id: second.id, name: "小苏", label: "审稿人" });
  for (const hidden of ["private", "Other room label"]) assert(!JSON.stringify(choices).includes(hidden));
  const selected = (await client.groupChat(id)).runs.find(r => r.run.botId === second.id);
  assert(selected);
  assert.equal((await client.waitForRun(selected.run.id, undefined, t.signal)).output, "25%");
  assert.deepEqual(JSON.parse(answers.at(-1).at(-2).content).room, { responsibility: "审稿人" });
  await set(id, "");
  const next = await post("What next?");
  await client.waitForRun(next.runs[0].id, undefined, t.signal);
  assert.equal(choices.length, 3);
  assert(choices[2].roster.every(m => !("label" in m)));
});

test("an automatic room can stay quiet through peer chat and answer the next open request", { timeout: 45000 }, async t => {
  const decisions = [];
  let replies = 0;
  const { client } = await nativeProduct(t, body => {
    const prompt = body.messages[0].content;
    if (prompt.startsWith("Write a brief opening line")) return answer("");
    if (prompt.startsWith("Choose the audience")) {
      assert.equal(prompt, roomPrompts.ROOM_CHOICE);
      const state = JSON.parse(body.messages.at(-1).content);
      decisions.push(state);
      if (decisions.length === 4) {
        return new Promise(resolve => {
          const timer = setTimeout(() => resolve(answer("late decision")), 5000);
          timer.unref();
        });
      }
      const quiet = decisions.length <= 2;
      return answer(JSON.stringify({
        decision: quiet ? "ignore" : "respond", intent: quiet ? "peer update" : "calculate",
        confidence: decisions.length === 2 ? "low" : "high",
        participation: quiet ? "silent" : "individual", audience: quiet ? "NONE" : "DEFAULT", botIds: [],
      }));
    }
    replies++;
    return answer("14:45");
  });
  const group = await client.createGroup("Planning");
  for (const name of ["Planner", "Editor"]) {
    const bot = await client.createBot(name, "Help when asked.");
    await client.addGroupMember(group.id, "bot", bot.id);
  }
  const update = "小林已经订好下午三点的会议室了。";
  const send = async (input, key = randomUUID()) => {
    const { runs: [run] } = await client.postGroupMessage(group.id, { input }, key);
    const result = await client.waitForRun(run.id, undefined, t.signal);
    assert.equal(result.state, "succeeded", result.error);
    return result;
  };
  const key = randomUUID();
  const silent = await send(update, key);
  assert.equal((await send(update, key)).id, silent.id);
  assert.equal(replies, 0);
  assert.deepEqual((await client.listGroupMessages(group.id)).map(m => m.text), [update]);
  const acknowledgement = "我也收到了。";
  await send(acknowledgement);
  assert.equal(replies, 0);
  const question = "提前十五分钟到是几点？";
  assert.equal((await send(question)).output, "14:45");
  assert.deepEqual(decisions.map(d => d.new_message.text), [update, acknowledgement, question]);
  assert(decisions[2].history.some(m => m.text === update));
  const timeoutKey = randomUUID();
  const pending = "大家都知道了。";
  const timedOut = await send(pending, timeoutKey);
  assert.equal((await send(pending, timeoutKey)).id, timedOut.id);
  assert.equal(decisions.length, 4);
  assert.equal((await client.listGroupMessages(group.id)).at(-1).text, pending);
  assert.equal(replies, 1);
});

test("text-only automatic turns can change speaker or stay silent without granting tools", { timeout: 45000 }, async t => {
  const choices = [], replies = [];
  const { client } = await nativeProduct(t, body => {
    if (body.messages[0].content.startsWith("Write a brief opening line")) return answer("");
    if (!body.messages[0].content.startsWith("Choose the audience")) {
      replies.push(body.tools ?? []);
      return answer("Done");
    }
    const state = JSON.parse(body.messages.at(-1).content);
    choices.push(state);
    const selected = state.roster.find(member => member.name === "Editor");
    return answer(JSON.stringify(choices.length === 1
      ? { intent: "review", confidence: "high", participation: "individual", audience: "SELECT", botIds: [selected.id] }
      : { intent: "archive", confidence: "high", participation: "silent", audience: "NONE", botIds: [] }));
  });
  const { id } = await client.createGroup("Short replies");
  const first = await client.createBot("Analyst", "Read.");
  const editor = await client.createBot("Editor", "Review.");
  for (const bot of [first, editor]) await client.addGroupMember(id, "bot", bot.id);
  const send = async input => {
    const key = randomUUID();
    const post = () => client.postGroupMessage(id, { input, audience: "auto", replyOptions: { toolMode: "text" } }, key);
    const initial = await post();
    const lead = await client.waitForRun(initial.runs[0].id, undefined, t.signal);
    assert.equal(lead.state, "succeeded", lead.error);
    assert.equal((await post()).runs[0].id, lead.id);
    return initial.message.id;
  };
  const source = await send("Only the editor should confirm. Leave the analyst out.");
  assert.equal(choices.length, 1);
  assert.equal(choices[0].collaborate, false);
  const next = (await client.groupChat(id)).runs.find(r => r.run.botId === editor.id);
  assert(next);
  assert.equal((await client.waitForRun(next.run.id, undefined, t.signal)).output, "Done");
  await send("For the record only. Nobody should answer.");
  assert.equal(choices.length, 2);
  assert.deepEqual(replies, [[]]);
  const messages = (await client.listGroupMessages(id)).filter(m => m.authorKind === "bot");
  assert.deepEqual(messages.map(m => [m.authorId, m.replyTo.messageId]), [[editor.id, source]]);
});

test("text-only room turns omit host tools and bind short upstream results to the current assignment", { timeout: 45000 }, async t => {
  const calls = [];
  const { client } = await nativeProduct(t, body => {
    const prompt = body.messages.findLast(m => m.role === "user").content;
    const tools = (body.tools ?? []).map(t => t.function.name);
    calls.push({ prompt, tools });
    return answer(calls.length === 1 ? "Previous draft" : "Value ZR47");
  });
  const a = await client.createBot("Atlas", "Write.");
  const b = await client.createBot("Reviewer", "Check.");
  const group = await client.createGroup("Two stages");
  for (const bot of [a, b]) await client.addGroupMember(group.id, "bot", bot.id);
  const post = async message => {
    const { runs } = await client.postGroupMessage(group.id, message, randomUUID());
    for (const r of runs) assert.equal((await client.waitForRun(r.id, undefined, t.signal)).state, "succeeded");
  };
  await post({ input: "Discuss the example “No tools.”", audience: "collaborate", mentionedBotIds: [a.id] });
  await post({ input: "Write then check. No tools.", replyOptions: { toolMode: "text" }, mentionedBotIds: [a.id, b.id], replyMode: "sequential" });
  await post({ input: "Continue", audience: "collaborate", mentionedBotIds: [a.id] });
  assert.equal(calls.length, 4);
  assert(calls.every(call => !call.tools.includes("search_group_messages")));
  assert(calls[0].tools.includes("delegate"));
  assert(calls[3].tools.includes("delegate"));
  for (const call of calls.slice(1, 3)) {
    assert(!call.tools.includes("delegate"));
    assert(call.tools.length < calls[0].tools.length);
  }
  assert(!calls[1].prompt.includes("Previous draft"));
  assert(calls[2].prompt.includes('[["Atlas","Value ZR47"]]'));
  assert(!calls[2].prompt.includes("Previous draft"));
});

test("a persisted public relay uses one model call per speaker", { timeout: 45000 }, async t => {
  const calls = [];
  const { client } = await nativeProduct(t, body => {
    const prompt = body.messages.at(-1).content;
    calls.push(prompt);
    if (!body.stream) return answer("");
    if (prompt.includes("Total 533")) return answer("Verified 533");
    const invite = body.tools?.find(t => t.function.name === "invite_speakers");
    assert.deepEqual(invite?.function.parameters.properties.bot_ids.items.enum, [b.id]);
    return modelTurn(body).call("invite", "invite_speakers", { bot_ids: [b.id], public_reply: "Total 533" });
  }, { workerEnv: { HYPERBOT_MODEL: "deepseek-flash" } });
  const a = await client.createBot("Atlas", "Write.");
  const b = await client.createBot("Reviewer", "Check.");
  const group = await client.createGroup("Relay");
  for (const bot of [a, b]) await client.addGroupMember(group.id, "bot", bot.id);
  const { runs: [first] } = await client.postGroupMessage(group.id, {
    input: "Publish the total and request a review.", audience: "collaborate", mentionedBotIds: [a.id],
  }, randomUUID());
  await client.waitForRun(first.id, undefined, t.signal);
  const invited = (await client.groupChat(group.id)).runs.find(r => r.invitationMessageId);
  assert.equal(invited?.run.botId, b.id);
  const result = await client.waitForRun(invited.run.id, undefined, t.signal);
  assert.equal(result.output, "Verified 533");
  assert.equal(calls.length, 2);
  assert.match(calls[1], /Total 533/);
});

test("ordered group replies and quote follow-ups use the answer calls without extra openings", { timeout: 45000 }, async t => {
  const calls = [];
  const { client } = await nativeProduct(t, body => {
    const opening = body.messages.some(m => m.role === "system" && m.content.startsWith("Write a brief opening line"));
    calls.push(opening ? "opening" : body.thinking?.type);
    return answer(opening ? "Checking the assignment." : "Code AB37");
  }, { workerEnv: { HYPERBOT_MODEL: "deepseek-flash" } });
  const group = await client.createGroup("Reverse");
  const bots = [];
  for (const name of ["Atlas", "Reviewer", "Editor"]) {
    const bot = await client.createBot(name, "Check the code.");
    await client.addGroupMember(group.id, "bot", bot.id);
    bots.push(bot.id);
  }
  async function ask(input, options, expected) {
    const key = randomUUID();
    const post = () => client.postGroupMessage(group.id, { input, ...options }, key);
    const { runs } = await post();
    for (const run of runs) {
      const result = await client.waitForRun(run.id, undefined, t.signal);
      assert.equal(result.output, "Code AB37", result.error);
    }
    const ids = runs.map(r => r.id);
    assert.deepEqual((await post()).runs.map(r => r.id), ids);
    const replies = (await client.listGroupMessages(group.id)).filter(m => ids.includes(m.runId));
    assert.deepEqual(replies.map(m => m.authorId), expected);
    return replies;
  }

  const reverse = [...bots].reverse();
  const replies = await ask("反向接力，逐个核对口令。", { mentionedBotIds: reverse, replyMode: "sequential" }, reverse);
  const relayCalls = calls.splice(0);
  await ask("What was the code?", { replyToMessageId: replies[1].id }, [bots[1]]);
  const quoteCalls = calls.splice(0);
  const plan = "Review the release plan and explain the risks. The rollout starts with a single pilot customer. "
    + "Two days later we plan to open the feature to all customers, provided support confirms that the pilot succeeded. "
    + "Identify the checks that must pass before then and suggest a safe rollback if the error rate rises.";
  await ask(plan, { mentionedBotIds: [bots[0]] }, [bots[0]]);
  const standalone = calls.splice(0);
  const file = await client.uploadArtifact("plan.txt", new Blob(["Code AB37"]), randomUUID(), group.id);
  await ask("Compare the quote and file.", { replyToMessageId: replies[1].id, artifactIds: [file.id] }, [bots[1]]);
  assert.deepEqual({ relayCalls, quoteCalls, standalone, attachment: calls }, {
    relayCalls: ["enabled", "enabled", "enabled"], quoteCalls: ["enabled"],
    standalone: ["enabled"], attachment: ["enabled"],
  });
});

test("group history uses only granted session tools and keeps recent context when memory is paused", { timeout: 60_000 }, async t => {
  let paused = false;
  const calls = [], search = { query: "orchid", limit: 1 };
  const { client, address } = await nativeProduct(t, body => {
    if (body.messages.some(m => m.role === "system" && m.content.startsWith("Write a brief opening line"))) return answer("");
    const { call, results } = modelTurn(body);
    const tools = new Map(body.tools.map(({ function: tool }) => [tool.name, tool.description]));
    const seen = new Map(results.map(m => [m.tool_call_id, JSON.parse(m.content)]));
    calls.push({ tools, seen, messages: body.messages });
    if (paused) return answer("Recent context only.");
    if (!seen.has("first")) return call("first", "search_sessions", search);
    if (!seen.has("next")) return call("next", "search_sessions", { ...search, offset: seen.get("first").next_offset });
    if (!seen.has("read")) return call("read", "read_session_turn", { id: seen.get("first").turns[0].id });
    return answer("done");
  });
  const bot = await client.createBot("Examiner", "Check group notes.");
  const group = await client.createGroup("Archive");
  await client.addGroupMember(group.id, "bot", bot.id);
  const service = await client.createServicePrincipal("Log", (await client.currentUser()).id);
  const feeder = await client.createApplication("Log feed", ["groups"]);
  await client.addGroupMember(group.id, "user", service.id);
  const feed = new HyperbotClient(address, await client.issueAppCredential(feeder.id, service.id));
  const post = async (input, extra) => (await feed.postGroupMessage(group.id, { input, ...extra }, randomUUID())).message;
  const first = await post("Orchid old-entry");
  const second = await post("Orchid second-entry", { replyToMessageId: first.id });
  for (let n = 0; n < 36; n++) await post("Other note " + n);
  const recent = await post("Recent note", { replyToMessageId: second.id });
  const foreign = await client.createGroup("Another room");
  await client.postGroupMessage(foreign.id, { input: "Orchid foreign-entry" }, randomUUID());
  const ask = () => client.postGroupMessage(group.id, {
    input: "Look up the two records", mentionedBotIds: [bot.id], replyToMessageId: recent.id,
  }, randomUUID());
  const { runs: [run] } = await ask();
  await post("Orchid late-entry");
  assert.equal((await client.waitForRun(run.id, undefined, t.signal)).output, "done");
  const initial = JSON.stringify(calls[0].messages);
  assert.doesNotMatch(initial, /old-entry|second-entry/);
  assert.match(initial, new RegExp("回复 " + second.id));
  for (const { tools } of calls) {
    assert.ok(tools.has("search_sessions") && tools.has("read_session_turn"));
    assert.ok(!tools.has("search_group_messages"));
  }
  const { seen } = calls.at(-1);
  assert.equal(seen.get("first").next_offset, 1);
  const turns = [...seen.get("first").turns, ...seen.get("next").turns];
  assert.deepEqual(new Set(turns.map(m => m.id)), new Set([first.id, second.id]));
  assert.equal(turns.find(m => m.id === second.id).replyToMessageId, first.id);
  assert.equal(seen.get("read").turns[0].id, turns[0].id);
  assert.doesNotMatch(JSON.stringify(calls), /foreign-entry|late-entry|ignore\|respond\|intervene/);

  paused = true;
  calls.length = 0;
  await client.setMemoryUse(bot.id, false);
  const { runs: [limited] } = await ask();
  assert.equal((await client.waitForRun(limited.id, undefined, t.signal)).output, "Recent context only.");
  for (const { tools } of calls) {
    assert.ok(!tools.has("search_sessions") && !tools.has("read_session_turn") && !tools.has("search_group_messages"));
  }
  assert.match(JSON.stringify(calls[0].messages), /Recent note/);
  assert.doesNotMatch(JSON.stringify(calls), /Orchid (old-entry|second-entry|foreign-entry)/);
});
