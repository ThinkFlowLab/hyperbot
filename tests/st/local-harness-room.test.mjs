import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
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

async function room(t, model) {
  const { dir, start } = await harnessHost(t, model);
  await writeFile(join(dir, "codex"), "#!" + process.execPath + "\n(" + cli.toString() + ")()", { mode: 0o700 });
  const { client: c } = await start("codex");
  const group = await c.createGroup("Code");
  const bots = [];
  for (const name of ["Codex", "codex", "Reviewer"]) {
    const bot = await c.createBot(name, "private-role-" + name, { harnessId: model && name === "Reviewer" ? undefined : "codex", enabledTools: [] });
    bots.push(bot);
    await c.addGroupMember(group.id, "bot", bot.id);
  }
  const turns = async () => (await readFile(join(dir, "turns"), "utf8")).trim().split("\n").map(line => JSON.parse(line));
  async function ask(input, choice, replies, mentionedBotIds = []) {
    await writeFile(join(dir, "plan"), JSON.stringify({ choice, replies }));
    const key = randomUUID();
    const post = () => c.postGroupMessage(group.id, { input, mentionedBotIds }, key);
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
  return { ask, turns, bots, setRole: (botId, label) => c.updateGroupSettings(group.id, { botRole: { botId, label } }) };
}

const all = { intent: "participate", confidence: "high", participation: "collective", audience: "ALL", names: [] };
const replies = { Codex: "One", codex: "Two", Reviewer: "Three" };

test("local group speakers follow the collective schedule and use isolated public routing", async t => {
  const { ask, turns, bots, setRole } = await room(t);
  await setRole(bots[1].id, "Editor");
  assert.deepEqual(await ask("你们都回我一下", all, replies), ["One", "Two", "Three"]);
  const [route, ...answers] = await turns();
  assert.doesNotMatch(JSON.stringify(route), /private-role|memories|files/);
  assert.deepEqual(route.turn.roles, [{ name: "codex", label: "Editor" }]);
  assert.equal(route.turn.new_message.text, "你们都回我一下");
  assert.equal(new Set([route, ...answers].map(t => t.id)).size, 4);
  assert.deepEqual(answers.map(a => a.turn.room.speakers), Array(3).fill(["Codex", "codex", "Reviewer"]));
  assert.deepEqual(answers.map(a => a.turn.room.responsibility), [null, "Editor", null]);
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
  assert.deepEqual(await ask("@Reviewer 起草，再请 Codex 审核", { ...all, audience: "SELECT", names: ["Reviewer", "Codex"] }, replies), ["Three", "One"]);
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
  const { ask, turns, bots, setRole } = await room(t, { name: "room-fixture", url: model.url });
  await setRole(bots[1].id, "Release coordinator");
  recipient = bots[1].id;
  assert.deepEqual(await ask("Invite a teammate", all, replies, [bots[2].id]), [toLocal, "Two"]);
  assert.deepEqual((await turns())[0].turn.room.invitation, { from: "Reviewer", text: toLocal });
  assert.equal((await turns())[0].turn.room.responsibility, "Release coordinator");
  reply = "Checked.";
  assert.deepEqual(await ask("Request review", all, { ...replies, Codex: toWorker }, [bots[0].id]), [toWorker]);
});

test("local scheduling cannot expand a directed request or duplicate an explicit broadcast", async t => {
  const { ask, turns } = await room(t);
  const wrong = { ...all, audience: "SELECT", names: ["Reviewer", "codex"] };
  assert.deepEqual(await ask("@Reviewer Draft, then Codex reviews", wrong, replies), ["Three"]);
  assert.deepEqual(await ask("@Reviewer Draft, then Codex reviews", all, replies), ["Three"]);
  assert.deepEqual(await ask("@everyone check in", all, replies), ["One", "Two", "Three"]);
  assert.equal((await turns()).filter(t => t.turn.new_message).length, 2);
});

test("a stalled local judgment falls back to one speaker and preserves the next exchange", async t => {
  const { ask, turns } = await room(t);
  assert.deepEqual(await ask("Hi", "stall", replies), ["One"]);
  assert.deepEqual(await ask("Someone else?", { ...all, audience: "SELECT", names: ["codex"] }, replies), ["Two"]);
  const routes = (await turns()).filter(t => t.turn.new_message);
  assert.deepEqual(routes[1].turn.last_exchange, { spoke_in_order: ["Codex"], did_not_speak: ["codex", "Reviewer"] });
});

test("only an explicit high-confidence silent decision can close an unassigned local turn", async t => {
  const { ask, turns } = await room(t);
  const quiet = { ...all, audience: "NONE", participation: "silent", intent: "log" };
  assert.deepEqual(await ask("For the archive only. Leave this unanswered.", quiet, replies), []);
  assert.equal((await turns()).length, 1);
  assert.deepEqual(await ask("Question?", { ...quiet, confidence: "low" }, replies), ["One"]);
  assert.deepEqual(await ask("Continue", { ...quiet, names: ["codex"] }, replies), ["One"]);
  assert.deepEqual(await ask("@Codex please discuss Reviewer", quiet, replies), ["One"]);
});

test("a single-speaker decision prevents invitations without suppressing the requested answer", async t => {
  const { ask } = await room(t);
  const choice = { ...all, audience: "SOLO", participation: "individual" };
  const invite = { ...replies, Reviewer: "Done.\n@Codex take over" };
  assert.deepEqual(await ask("@Reviewer, please leave @Codex out.", choice, invite), [invite.Reviewer]);
  const selected = { ...choice, audience: "SELECT", names: ["Reviewer", "Codex"] };
  assert.deepEqual(await ask("@Reviewer first, then have Codex review.", selected, invite), [invite.Reviewer, replies.Codex]);
});
