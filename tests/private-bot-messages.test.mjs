import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import test from "node:test";
import { KeywordMemories, RecentTurns } from "../packages/core/dist/index.js";
import { createApi } from "../packages/http/dist/api.js";
import { localAdmin } from "../packages/persistence/dist/access.js";
import { FeatureSwitches } from "../packages/persistence/dist/features.js";
import { Store } from "../packages/persistence/dist/store.js";
import { HyperbotClient } from "../packages/sdk/dist/index.js";
import { modelReply, startFakeModel } from "./support/openai.mjs";
import { launchStack, testDirectory } from "./support/process.mjs";

function tool(runId, name, parameters) {
  return { protocol:1, runId, continuation:name, tools:[{ name, parameters, callId:randomUUID(), interruptId:randomUUID() }] };
}

test("private messages wake an owned Bot once, return to its chat and allow only the originating chat to read back", async t => {
  const path = join(await testDirectory(t, "private-messages-"), "test.sqlite");
  let store, api, client, sender, peer, receipt, attachment;
  const incoming = [], requests = [], calls = [];
  const secret = randomUUID(), note = randomUUID(), result = randomUUID();
  let unblock;
  const blocked = new Promise(resolve => { unblock = resolve; });
  async function boot() {
    store = new Store(path);
    const token = randomUUID();
    api = createApi({store, token, memories:store, logger:false, retriever:new KeywordMemories(),
      compressor:new RecentTurns(), runtime:{
        async execute(request) {
          const {runId, bot, input} = request;
          if (bot.id === peer.id) {
            incoming.push(request);
            await blocked;
            return {protocol:1, runId, output:result};
          }
          requests.push(request);
          if (input === "topic") return tool(runId, "read_bot_reply", {project:"Other",bot_id:peer.id});
          if (input === "check") return tool(runId, "read_bot_reply", {receipt});
          if (input === "latest") return tool(runId, "read_bot_reply", {});
          if (input === secret) return {protocol:1, runId, output:"ok"};
          return tool(runId, "send_bot_message", {bot_id:peer.id, message:note, project:input, artifact_ids:input === "send" ? [attachment] : []});
        },
        async resume(runId, step, [response]) {
          calls.push(response);
          return {protocol:1, runId, output:response.content};
        },
      }});
    client = new HyperbotClient(await api.listen({host:"127.0.0.1",port:0}),token);
  }
  await boot();
  t.after(async () => { unblock(); await api.close(); });
  sender = await client.createBot("Sender", "Coordinate");
  peer = await client.createBot("Recipient", "Check only the supplied material.");
  const chat = await client.createConversation(sender.id);
  const other = await client.createConversation(sender.id);
  const send = async (target, input) => {
    const run = await client.sendMessage(target.id, input, randomUUID());
    return (await client.waitForRun(run.id, undefined, AbortSignal.timeout(7000))).output;
  };
  await send(chat, secret);
  attachment = (await client.uploadArtifact("evidence.txt", new Blob([note]), randomUUID())).id;
  const key = randomUUID();
  const post = () => client.postMessage(chat.id, {input:"send",artifactIds:[attachment]}, key);
  const [a,b] = await Promise.all([post(),post()]);
  assert.equal(a.runs[0].id,b.runs[0].id);
  const parent = await client.waitForRun(a.runs[0].id, undefined, AbortSignal.timeout(7000));
  assert.equal(parent.state,"succeeded",JSON.stringify({parent,calls,tools:requests.at(-1)?.tools?.map(t=>t.name)}));
  const delivered = JSON.parse(parent.output);
  receipt = delivered.receipt;
  assert.equal(delivered.state,"queued",JSON.stringify(delivered));
  assert.equal(delivered.bot_id,peer.id);
  assert.ok(receipt);
  assert.equal(JSON.parse(await send(other,"check")).error,"unavailable");
  assert.ok(["queued","running"].includes(JSON.parse(await send(chat,"latest")).state));
  unblock();
  const child = await client.waitForRun(receipt, undefined, AbortSignal.timeout(7000));
  assert.equal(child.output,result);
  assert.equal(child.botId,peer.id);
  assert.equal(incoming.length,1);
  assert.deepEqual(JSON.parse(incoming[0].input),{from_bot:sender.name,message:note});
  assert.deepEqual(incoming[0].inputArtifacts.map(f=>f.id),[attachment]);
  assert.ok(incoming[0].tools.every(t=>t.name==="read_artifact"));
  assert.deepEqual(incoming[0].history,[]);
  assert.ok(!JSON.stringify(incoming).includes(secret));
  assert.notEqual(child.conversationId,chat.id);
  const page=await client.conversationChat(child.conversationId);
  assert.deepEqual(page.messages.map(m=>[m.authorKind,m.authorId,m.text]),
    [["bot",sender.id,note],["bot",peer.id,result]]);
  await api.close();
  await boot();
  assert.equal(JSON.parse(await send(chat,"check")).reply,result);
  assert.equal((await post()).runs[0].id,parent.id);
  assert.equal((await client.listConversations(peer.id)).length,1);
  assert.equal(incoming.length,1);
  const postTo = async topic => {
    const {receipt} = JSON.parse(await send(chat,topic));
    return client.waitForRun(receipt,undefined,AbortSignal.timeout(7000));
  };
  const bProject = await postTo("other");
  const aProject = await postTo("  SEND ");
  assert.notEqual(bProject.conversationId,child.conversationId);
  assert.equal(aProject.conversationId,child.conversationId);
  assert.equal(JSON.parse(await send(chat,"topic")).receipt,bProject.id);
  assert.deepEqual(incoming[1].history,[]);
  assert.deepEqual(incoming[2].history,[{input:note,output:result}]);
  assert.equal(store.db.get("PRAGMA foreign_key_check"),undefined);
});

test("automatic Home can message a delivered teammate without publishing its private work or assigning twice",
  {timeout:60000}, async t=>{
  const label = randomUUID().slice(0,8), name = "Peer " + label;
  const text = randomUUID(), reply = randomUUID();
  const role = {name, description:"Task " + label, instructions:"Examine " + label, capabilities:[label]};
  let target, action, publicRef;
  const calls = [], peers = [];
  const model = await startFakeModel(t,(body,res)=>{
    const system = body.messages.filter(m=>m.role==="system").map(m=>m.content).join(" ");
    const respond = (content,extra={})=>modelReply(res,body,{role:"assistant",content,...extra},{id:randomUUID(),model:"peer"});
    const call=(name,args)=>respond(null,{tool_calls:[{type:"function",id:randomUUID(),function:{name,arguments:JSON.stringify(args)}}]});
    if (system.includes("Write a brief opening line")) return respond("");
    if (system.includes('"decision":"ignore|respond|intervene"')) return respond('{"decision":"respond","effort":"quick","reason":"assigned"}');
    if (system.includes(role.instructions)) {
      if (JSON.stringify(body.messages).includes(text)) {
        peers.push(body);
        return respond(reply);
      }
      return respond("public result");
    }
    const names=body.tools?.map(x=>x.function.name)??[];
    calls.push(names);
    const feedback=body.messages.findLast(m=>m.role==="tool");
    if (action==="fallback") {
      const delegate = project => call("delegate", {bot_id:target, project, resume_from:publicRef,
        instruction:"Public revision", summary:"Keep this in the group", artifact_ids:[]});
      if (!feedback || body.messages.at(-1).role!=="tool") return delegate("wrong-" + label);
      if (feedback.content.includes("No handoff"))
        return call("send_bot_message",{bot_id:target,project:label,message:text,artifact_ids:[]});
      if (feedback.content.includes("No private message")) return delegate(label);
      return respond("Unexpected fallback");
    }
    if (feedback && body.messages.at(-1).role==="tool") {
      if (action==="read" && feedback.content.includes(reply))
        return respond("confirmed reply (" + JSON.parse(feedback.content).receipt + ")");
      return respond(feedback.content.includes(reply)?"confirmed reply":feedback.content.includes("receipt")?"queued":"no receipt");
    }
    if (action==="status") return respond("Reviewed (" + publicRef.slice(0,8) + ")");
    if (action==="delegate") return call("delegate",{bot_id:"new",role,project:label,instruction:"Public task",summary:"Initial",artifact_ids:[]});
    if (action==="send") return call("send_bot_message",{bot_id:target,project:label,message:text,artifact_ids:[]});
    if (action==="read") return call("read_bot_reply",{});
    return respond(action==="fake" ? "I delegated this to the reviewer." : "no tool");
  });
  const {client}=await launchStack(t,{model:{name:"peer",url:model.url},profile:"application"});
  const home=await client.createBot("Home","Coordinate.");
  const group=await client.createAutomaticTeam("Owner",home.id,randomUUID());
  const ask=async(input,mode,key=randomUUID())=>{
    action=mode;
    const {runs:[r]}=await client.postGroupMessage(group.id,{input,mentionedBotIds:[home.id]},key);
    const done=await client.waitForRun(r.id,undefined,AbortSignal.timeout(10000));
    return {done,...await client.groupRunContext(group.id,r.id)};
  };
  const pub=await ask("Get an independent result","delegate");
  assert.equal(pub.reply?.text,"public result",JSON.stringify(pub.done));
  publicRef=pub.reply.id;
  assert.equal((await ask("Who delivered?", "status")).reply?.text, "Reviewed (…)");
  assert.equal((await ask("Repeat my code " + publicRef.slice(0,8), "status")).reply?.text,
    "Reviewed (" + publicRef.slice(0,8) + ")");
  target=pub.reply.authorId;
  assert.notEqual(target,home.id);
  const corrected=await ask("Continue the earlier public assignment","fallback");
  assert.deepEqual(await client.listConversations(target), []);
  assert.equal(corrected.runs.length,2);
  assert.equal(corrected.reply?.authorId,target);
  assert.equal(corrected.reply?.text,"public result");
  assert.equal(peers.length,0);
  const key=randomUUID();
  const send=()=>ask("Send a private message","send",key);
  const one=await send();
  assert.equal(one.reply?.text,"queued",JSON.stringify({done:one.done,calls}));
  assert.equal(one.runs.length,1);
  assert.equal((await send()).done.id,one.done.id);
  const chats=await client.listConversations(target);
  assert.equal(chats.length,1);
  const pending=(await client.conversationChat(chats[0].id)).runs[0].run;
  const delivered=await client.waitForRun(pending.id,undefined,t.signal);
  assert.equal(delivered.output,reply);
  assert.equal(peers.length,1);
  assert.ok((peers[0].tools ?? []).every(t=>t.function.name==="search_session_history"));
  assert.ok(!JSON.stringify(peers).includes("public result"));
  assert.ok(!JSON.stringify(await client.groupChat(group.id)).includes(reply));
  const read=await ask("Was there a reply?","read");
  assert.equal(read.reply?.text,"confirmed reply (…)");
  const denied=await ask("Don't send anything","none");
  assert.equal(denied.reply?.text,"no tool");
  assert.equal(denied.runs.length,1);
  const fake=await ask("Send this privately","fake");
  assert.equal(fake.done.error,"handoff_invalid");
  assert.equal((await client.listConversations(target)).length,1);
});

test("recipient availability follows ownership, archive and the handoff switch", () => {
  for (const disabled of ["", "bot-handoff"]) {
    const store = new Store(":memory:", new FeatureSwitches(disabled));
    try {
      const sender = store.createBot("Sender", "Coordinate");
      const peer = store.createBot("Peer", "Help");
      store.createBot("Peer", "Other", store.access.createUser("Other").id);
      const chat = store.createConversation(sender.id, localAdmin.userId);
      store.enqueue(sender.id, chat.id, "Send", randomUUID());
      const run = store.claim();
      assert.deepEqual(store.privateBotTargets(run.id).map(b => b.id), disabled ? [] : [peer.id]);
      store.archiveChat("bot", peer.id, localAdmin);
      assert.deepEqual(store.privateBotTargets(run.id), []);
    } finally { store.close(); }
  }
});
