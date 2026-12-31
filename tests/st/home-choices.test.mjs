import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { testDirectory, launchStack } from "../support/process.mjs";
import { startFakeModel, modelReply } from "../support/openai.mjs";

test("an independent Home message can finish while a choice stays open", {timeout: 60000}, async t => {
  const request = randomUUID(), separate = randomUUID(), answer = randomUUID();
  const completed = randomUUID(), later = randomUUID();
  const windows = new Map();
  const model = await startFakeModel(t, (body, res) => {
    const reply = (content, extra = {}) => modelReply(res, body, {role:"assistant",content,...extra},
      {id:randomUUID(),model:"choices"});
    if (body.messages.some(m => m.role === "system" && m.content.includes("Write a brief opening line"))) return reply("");
    const last = body.messages.at(-1);
    if (last.role === "tool") return reply(last.content.includes(answer) ? "answered" : "wrong answer");
    for (const id of [separate, later]) {
      if (!last.content.includes(id)) continue;
      windows.set(id, JSON.stringify(body.messages));
      return reply(id === separate ? "separate result" : "later result");
    }
    if (last.content.includes(request)) return reply(null, {tool_calls:[{id:randomUUID(),type:"function",
      function:{name:"ask_user",arguments:JSON.stringify({question:"Choose",options:[answer,"other"]})}}]});
    return reply("done");
  });
  const database = join(await testDirectory(t,"home-choices-"),"sessions.db");
  const {client} = await launchStack(t, {database, model:{name:"choices",url:model.url},profile:"application"});
  const home = await client.createBot("Home","Ask for confirmation");
  const team = await client.createAutomaticTeam("Owner",home.id,randomUUID());
  const post = async (input, key = randomUUID()) => (await client.postGroupMessage(team.id,
    {input,mentionedBotIds:[home.id]},key)).runs[0];
  const previous = await post(completed);
  assert.equal((await client.waitForRun(previous.id,undefined,t.signal)).output,"done");
  const waiting = await post(request);
  for (let i=0; i<100 && (await client.getRun(waiting.id)).state !== "waiting_user"; i++) await sleep(50);
  const [pending] = await client.listActions(waiting.id);
  assert.equal(pending?.kind,"clarification");
  const key = randomUUID();
  const next = await post(separate,key);
  assert.equal((await post(separate,key)).id,next.id);
  for (let i=0; i<100 && (await client.getRun(next.id)).state !== "succeeded"; i++) await sleep(50);
  const progress = await client.getRun(next.id);
  assert.equal(progress.state, "succeeded");
  assert.equal(progress.output, "separate result");
  assert.ok(windows.get(separate).includes(completed));
  assert.ok(!windows.get(separate).includes(request), "a parked card must not replay its triggering instruction");
  const db = new DatabaseSync(database, {readOnly: true});
  const session = db.prepare("SELECT session_id FROM agent_requests WHERE run_id = ?");
  try {
    assert.ok(session.get(waiting.id).session_id);
    assert.equal(session.get(next.id).session_id, null);
  } finally { db.close(); }
  assert.equal((await client.getRun(waiting.id)).state,"waiting_user");
  assert.deepEqual(await client.listActions(waiting.id),[pending]);
  await client.resolveAction(pending.id,{decision:"answer", text:answer});
  const resumed = await client.waitForRun(waiting.id,undefined,AbortSignal.timeout(7000));
  assert.equal(resumed.output,"answered");
  assert.deepEqual((await client.listGroupMessages(team.id)).filter(m => m.authorKind==="bot")
    .map(m => [m.runId,m.text]),[[previous.id,"done"],[next.id,"separate result"],[waiting.id,"answered"]]);
  const after = await post(later);
  assert.equal((await client.waitForRun(after.id,undefined,t.signal)).output,"later result");
  assert.ok(windows.get(later).includes(request));
  assert.ok(windows.get(later).includes(separate));
});

test("approvals and closed choices keep their queue while a different Home makes progress", {timeout:60000}, async t => {
  const model = await startFakeModel(t, (body, res) => {
    const reply = (content, extra = {}) => modelReply(res,body,{role:"assistant",content,...extra},
      {id:randomUUID(),model:"ordering"});
    const system = body.messages.filter(m => m.role==="system").map(m => m.content).join(" ");
    if (system.includes("Write a brief opening line")) return reply("");
    if (system.includes('"decision":"ignore|respond|intervene"')) {
      return reply(JSON.stringify({decision:"respond",effort:"quick",reason:"assigned"}));
    }
    const last = body.messages.at(-1);
    if (last.role === "tool" || last.content.includes("progress")) return reply("ready");
    const approval = last.content.includes("attach");
    return reply(null,{tool_calls:[{id:randomUUID(),type:"function",function:{
      name:approval ? "save_text_artifact" : "ask_user",
      arguments:JSON.stringify(approval ? {name:"note.txt",text:"note",format:"text"} : {question:"Continue?",options:["yes","no"],allowOther:false}),
    }}]});
  });
  const {client} = await launchStack(t, {model:{name:"ordering",url:model.url},profile:"application"});
  const home = await client.createBot("Home","Ask first");
  const auto = await client.createAutomaticTeam("Owner",home.id,randomUUID());
  const plain = await client.createGroup("Regular");
  await client.addGroupMember(plain.id,"bot",home.id);
  const chat = await client.createConversation(home.id);
  const send = async (target,input) => (await (target === chat
    ? client.postMessage(chat.id,{input},randomUUID())
    : client.postGroupMessage(target.id,{input,mentionedBotIds:[home.id]},randomUUID()))).runs[0];
  const pending = [];
  for (const target of [auto,plain,chat]) {
    const first = await send(target,target===auto ? "attach a note" : "ask me");
    for (let i=0; i<100 && (await client.getRun(first.id)).state !== "waiting_user"; i++) await sleep(50);
    const [action] = await client.listActions(first.id);
    assert.equal(action?.kind,target===auto ? "approval" : "clarification");
    pending.push({action,next:await send(target,"progress")});
  }
  const control = await send(await client.createAutomaticTeam("Owner",home.id,randomUUID()),"progress");
  assert.equal((await client.waitForRun(control.id,undefined,t.signal)).output,"ready");
  for (const {action,next} of pending) {
    assert.equal((await client.getRun(next.id)).state,"queued");
    await client.resolveAction(action.id,action.kind==="approval" ? {decision:"deny"} : {decision:"answer", text:"yes"});
    assert.equal((await client.waitForRun(next.id,undefined,t.signal)).output,"ready");
  }
});
