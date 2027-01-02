import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { roomChoice, roomChoicePrompt } from "../../packages/agent-core/dist/index.js";
import { modelReply, startFakeModel } from "../support/openai.mjs";
import { harnessHost } from "../support/local-harness.mjs";

// A native CLI with separate, observable routing and answer turns.
async function cli() {
  const fs = require("node:fs");
  const send = data => console.log(JSON.stringify(data));
  const dir = process.env.HOME;
  const id = "thread-" + process.pid;
  for await (const line of require("node:readline").createInterface({ input: process.stdin })) {
    const request = JSON.parse(line);
    if (request.method === "initialize") send({ id: 1, result: {} });
    if (request.method === "thread/start") send({ id: 2, result: { thread: { id } } });
    if (request.method !== "turn/start") continue;
    const prompt = request.params.input.at(-1).text;
    const turn = JSON.parse(prompt.split("\n").at(-1));
    const { choice, replies } = JSON.parse(fs.readFileSync(dir + "/plan"));
    fs.appendFileSync(dir + "/turns", JSON.stringify({ id, turn }) + "\n");
    if (turn.new_message && choice === "stall") continue;
    const text = turn.new_message ? JSON.stringify(choice) : replies[turn.bot.name];
    send({ id: 3, result: { turn: { id: "t" } } });
    send({ method: "item/completed", params: { threadId: id, turnId: "t", item: { type: "agentMessage", text } } });
    send({ method: "turn/completed", params: { threadId: id, turn: { id: "t", status: "completed" } } });
  }
}

async function room(t, model, names = ["Codex", "codex", "Reviewer"]) {
  const { dir, start } = await harnessHost(t, model);
  await writeFile(join(dir, "codex"), "#!" + process.execPath + "\n(" + cli.toString() + ")()", { mode: 0o700 });
  const { client: c } = await start("codex");
  const group = await c.createGroup("Code");
  const bots = [];
  for (const name of names) {
    const bot = await c.createBot(name, "private-role-" + name, { harnessId: model && name === "Reviewer" ? undefined : "codex", enabledTools: [] });
    bots.push(bot);
    await c.addGroupMember(group.id, "bot", bot.id);
  }
  const turns = async () => (await readFile(join(dir, "turns"), "utf8")).trim().split("\n").map(line => JSON.parse(line));
  async function ask(input, choice, replies, mentionedBotIds = [], audience, replyMode) {
    await writeFile(join(dir, "plan"), JSON.stringify({ choice, replies }));
    const key = randomUUID();
    const post = () => c.postGroupMessage(group.id, { input, mentionedBotIds, audience, replyMode }, key);
    const { runs, message } = await post();
    await c.waitForRun(runs[0].id, undefined, AbortSignal.timeout(12000));
    for (let i = 0; i < 240; i++) {
      const page = await c.groupChat(group.id);
      const current = page.runs.filter(r => r.sourceMessageId === message.id);
      if (current.length && current.every(r => r.run.state === "succeeded")) {
        assert.deepEqual((await post()).runs.map(r => r.id), runs.map(r => r.id));
        return page.messages.filter(m => m.replyTo?.messageId === message.id).map(m => m.text);
      }
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    assert.fail("Group runs did not finish");
  }
  const setRole = (botId, label) => c.updateGroupSettings(group.id, { botRole: { botId, label } });
  return { ask, turns, bots, setRole };
}

const all = { intent: "participate", confidence: "high", participation: "collective", audience: "ALL", botIds: [] };
const replies = { Codex: "One", codex: "Two", Reviewer: "Three" };

test("the selector keeps 500 Unicode code points and excludes former Bot IDs", () => {
  const audience = { room: "Art", members: ["Robin", "Robin"], botIds: ["a", "b"], collaborate: false,
    provisional: "Robin", new_message: { from: "Pat", text: "Which speaker mentioned the tree?" } };
  const prefix = "🌳".repeat(300) + "林".repeat(199) + "🌲";
  const prompt = roomChoicePrompt(audience, [
    { authorKind: "bot", authorName: "Robin", botId: "departed", text: "Ready" },
    { authorKind: "bot", authorName: "Robin", botId: "b", text: prefix + "omitted" },
  ]);
  const { last_exchange, history } = JSON.parse(prompt.split("\n").at(-1));
  assert.deepEqual(last_exchange, { spoke_ids_in_order: ["b"], did_not_speak_ids: ["a"] });
  assert.deepEqual(history[0], { from: "Robin", kind: "bot", text: "Ready" });
  assert.equal(history[1].text, prefix);
});

test("local routing counts messages since the last visible Bot within the public window", () => {
  const audience = { room: "Art", members: ["Robin", "Pat"], botIds: ["a", "b"], collaborate: false,
    provisional: "Robin", new_message: { from: "Lee", text: "What about the second option?" } };
  const bot = { authorKind: "bot", authorName: "Robin", botId: "a", text: "Ready" };
  const human = { authorKind: "user", authorName: "Robin", text: "Update" };
  for (const gap of [0, 1, 7, 8]) {
    const prompt = roomChoicePrompt(audience, [bot, ...Array(gap).fill(human)]);
    const state = JSON.parse(prompt.split("\n").at(-1));
    assert.equal(state.messages_since_bot, gap < 8 ? gap : null);
    assert.deepEqual(state.new_message, audience.new_message);
  }
});

test("local group speakers follow the collective schedule and use isolated public routing", async t => {
  const { ask, turns } = await room(t);
  assert.deepEqual(await ask("你们都回我一下", all, replies, [], "collaborate"), ["One", "Two", "Three"]);
  const [route, ...answers] = await turns();
  assert.doesNotMatch(JSON.stringify(route), /private-role|memories|files/);
  assert.equal(route.turn.new_message.text, "你们都回我一下");
  assert.equal(new Set([route, ...answers].map(t => t.id)).size, 4);
  assert.deepEqual(answers.map(a => a.turn.room.speakers), Array(3).fill(["Codex", "codex", "Reviewer"]));
  assert.deepEqual(answers.map(a => (a.turn.groupHistory ?? []).map(m => m.text)), [[], ["One"], ["One", "Two"]]);
  assert.deepEqual(answers.map(a => a.turn.room.invitation), [undefined, undefined, undefined]);
});

test("local public replies cannot turn an exact address into an invitation", async t => {
  const { ask, turns, bots } = await room(t);
  const invite = "@Codex 哈喽，能收到我的消息吗？";
  assert.deepEqual(await ask("你们可以互相@", all, { ...replies, codex: invite }, [bots[1].id]), [invite]);
  assert.equal((await turns()).length, 1);
});

test("local ordered selection preserves the addressed speaker, explicit scope and safe fallback", async t => {
  const { ask, turns, bots } = await room(t);
  assert.deepEqual(await ask("@Reviewer 起草，再请 Codex 审核", { ...all, audience: "SELECT", botIds: [bots[2].id, bots[0].id] }, replies, [], "collaborate"), ["Three", "One"]);
  assert.deepEqual(await ask("Just you", all, replies, [bots[1].id]), ["Two"]);
  assert.deepEqual(await ask("Thanks", { ...all, confidence: "low" }, replies), ["Two"]);
  assert.equal((await turns()).filter(t => t.turn.new_message).length, 2);
});

test("mixed groups deliver tool invitations to a local CLI and leave plaintext mentions inert", async t => {
  const toLocal = "@codex Please check the numbers.";
  const toWorker = "@Reviewer Can you check this?";
  let reply = toLocal, recipient;
  const model = await startFakeModel(t, (body, response) => {
    const system = body.messages.filter(m => m.role === "system").map(m => m.content).join("\n");
    const content = system.startsWith("Write a brief opening line") ? ""
      : JSON.stringify(body.messages).includes('"decision":"ignore|respond|intervene"')
        ? JSON.stringify({ decision: "respond", effort: "quick", reason: "addressed" }) : reply;
    const message = content === toLocal ? { role: "assistant", content: null, tool_calls: [{ id: "invite",
      type: "function", function: { name: "invite_speakers", arguments: JSON.stringify({ bot_ids: [recipient], public_reply: content }) } }] }
      : { role: "assistant", content };
    modelReply(response, body, message, { id: randomUUID(), model: "room-fixture" });
  });
  const { ask, turns, bots } = await room(t, { name: "room-fixture", url: model.url });
  recipient = bots[1].id;
  assert.deepEqual(await ask("Invite a teammate", all, replies, [bots[2].id], "collaborate"), [toLocal, "Two"]);
  assert.deepEqual((await turns())[0].turn.room.invitation, { from: "Reviewer", text: toLocal });
  reply = "Checked.";
  assert.deepEqual(await ask("Request review", all, { ...replies, Codex: toWorker }, [bots[0].id]), [toWorker]);
});

test("local scheduling cannot expand a directed request or duplicate an explicit broadcast", async t => {
  const { ask, turns, bots } = await room(t);
  const wrong = { ...all, audience: "SELECT", botIds: [bots[2].id, bots[1].id] };
  assert.deepEqual(await ask("@Reviewer Draft, then Codex reviews", wrong, replies), ["One"]);
  assert.deepEqual(await ask("@Reviewer Draft, then Codex reviews", all, replies), ["One"]);
  const parallel = await ask("@everyone check in", all, replies, [], "all");
  assert.deepEqual(parallel.toSorted(), ["One", "Three", "Two"]);
  assert.deepEqual(await ask("In order", all, replies, [], "all", "sequential"), ["One", "Two", "Three"]);
  assert.equal((await turns()).filter(t => t.turn.new_message).length, 2);
});

test("a stalled local judgment leaves the room quiet and preserves the next exchange", async t => {
  const { ask, turns, bots } = await room(t);
  assert.deepEqual(await ask("Hi", "stall", replies), []);
  assert.deepEqual(await ask("Someone else?", { ...all, audience: "SELECT", botIds: [bots[1].id] }, replies), ["Two"]);
  const routes = (await turns()).filter(t => t.turn.new_message);
  assert.deepEqual(routes[1].turn.last_exchange, {
    spoke_ids_in_order: [], did_not_speak_ids: bots.map(bot => bot.id),
  });
  assert.equal(routes[1].turn.history.at(-1).text, "Hi");
  assert.equal(Object.hasOwn(routes[1].turn.history[0], "botId"), false);
});

test("local routing distinguishes same-name Bots without adding IDs to the answer history", async t => {
  const { ask, turns, bots } = await room(t, undefined, ["Codex", "Codex"]);
  for (const [first, other] of [bots, bots.toReversed()]) {
    await ask("First", null, replies, [first.id]);
    await ask("Now the other one", { ...all, audience: "SELECT", botIds: [other.id], participation: "individual" }, replies);
    const [, route, reply] = (await turns()).slice(-3);
    assert.deepEqual(route.turn.last_exchange, { spoke_ids_in_order: [first.id], did_not_speak_ids: [other.id] });
    assert.equal(route.turn.history.at(-1).botId, first.id);
    assert.equal(reply.turn.bot.id, other.id);
    assert(reply.turn.groupHistory.every(m => !Object.hasOwn(m, "botId")));
  }
});

test("local group role labels follow eligible IDs and the active speaker", async t => {
  const { ask, turns, bots, setRole } = await room(t);
  await setRole(bots[1].id, "Release coordinator");
  const select = { ...all, audience: "SELECT", participation: "individual", botIds: [bots[1].id] };
  assert.deepEqual(await ask("Please have the release coordinator check.", select, replies), ["Two"]);
  const [route, actual] = await turns();
  assert.equal(Object.hasOwn(route.turn, "provisional"), false);
  assert.equal(route.turn.roster.find(member => member.id === bots[1].id).label, "Release coordinator");
  assert.equal(actual.turn.room.responsibility, "Release coordinator");
  await setRole(bots[1].id, "");
  await ask("What next?", null, replies, [bots[1].id]);
  assert.equal((await turns()).at(-1).turn.room.responsibility, null);
});

const resume = { ...all, decision: "respond", audience: "RESUME", participation: "individual", historyIndex: 1 };

test("a follow-up returns to earlier work across another Bot's reply", async t => {
  const { ask, bots } = await room(t);
  assert.deepEqual(await ask("Draft the agenda", null, replies, [bots[0].id]), ["One"]);
  assert.deepEqual(await ask("Check the budget", null, replies, [bots[1].id]), ["Two"]);
  assert.deepEqual(await ask("Add lunch to the agenda", resume, replies), ["One"]);
});

test("resume only accepts a visible reply by a currently eligible Bot", () => {
  const audience = { botIds: ["a", "b"], collaborate: false };
  const bot = { authorKind: "bot", botId: "a", authorName: "Robin", text: "Draft" };
  const user = { ...bot, authorKind: "user" };
  const history = [user, user, bot, { ...bot, botId: "former" }, ...Array(5).fill(user)];
  const route = changes => roomChoice(JSON.stringify({ ...resume, ...changes }), audience, history);
  assert.deepEqual(route({}), ["a"]);
  for (const historyIndex of [0, 2, 8, -1, 1.5, "1", null, true]) assert.equal(route({ historyIndex }), undefined);
  for (const invalid of [{ decision: "intervene" }, { participation: "collective" }, { botIds: ["b"] },
    { confidence: "low" }]) assert.equal(route(invalid), undefined);
  assert.equal(roomChoice(JSON.stringify(resume), audience), undefined);
});

test("participation decisions cannot contradict the selected audience", () => {
  const route = (decision, fields, collaborate = false) => roomChoice(
    JSON.stringify({ ...all, decision, ...fields }), { botIds: ["a", "b"], collaborate });
  const select = { audience: "SELECT", participation: "individual", botIds: ["b"] };
  const quiet = { audience: "NONE", participation: "silent" };
  assert.deepEqual(route("respond", select), ["b"]);
  assert.deepEqual(route("intervene", select), ["b"]);
  assert.equal(route("ignore", quiet), "NONE");
  assert.equal(route("ignore", { ...quiet, confidence: "low" }), "NONE");
  assert.equal(route("ignore", { ...quiet, confidence: "low" }, true), undefined);
  assert.equal(route("respond", { ...quiet, confidence: "low" }), undefined);
  assert.equal(route("respond", quiet), undefined);
  assert.equal(route("ignore", select), undefined);
  assert.equal(route("intervene", select, true), undefined);
  assert.equal(route([], quiet), undefined);
});

test("local rooms honor valid silent decisions at either confidence level", async t => {
  const { ask, turns, bots } = await room(t);
  const quiet = { ...all, audience: "NONE", participation: "silent", intent: "log" };
  assert.deepEqual(await ask("For the archive only. Leave this unanswered.", quiet, replies), []);
  assert.equal((await turns()).length, 1);
  assert.deepEqual(await ask("Sam and I have already booked the table.", {
    ...quiet, decision: "ignore", intent: "peer update",
  }, replies), []);
  assert.deepEqual(await ask("Question?", { ...quiet, confidence: "low" }, replies), []);
  assert.deepEqual(await ask("Continue", { ...quiet, botIds: [bots[0].id] }, replies), ["One"]);
  assert.deepEqual(await ask("Discuss this.", quiet, replies, [], "collaborate"), ["One"]);
  assert.deepEqual(await ask("Record it.", quiet, replies, [bots[1].id], "selected"), ["Two"]);
});
