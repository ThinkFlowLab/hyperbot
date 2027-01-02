import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { DatabaseSync, backup } from "node:sqlite";
import { join } from "node:path";
import test from "node:test";
import { KeywordMemories, RecentTurns } from "../../packages/core/dist/index.js";
import { createApi } from "../../packages/http/dist/api.js";
import { localAdmin } from "../../packages/persistence/dist/access.js";
import { FeatureSwitches } from "../../packages/persistence/dist/features.js";
import { Store } from "../../packages/persistence/dist/store.js";
import { HyperbotClient } from "../../packages/sdk/dist/index.js";
import { modelReply, startFakeModel } from "../support/openai.mjs";
import { launchStack, testDirectory } from "../support/process.mjs";

function tool(runId, name, parameters) {
  return { protocol:1, runId, continuation:name, tools:[{ name, parameters, callId:randomUUID(), interruptId:randomUUID() }] };
}

test("private messages wake an owned Bot once, return to its chat and allow only the originating chat to read back", async t => {
  const path = join(await testDirectory(t, "private-messages-"), "test.sqlite");
  let store, api, client, sender, peer, receipt, attachment, address;
  const policies = {};
  const incoming = [], requests = [], calls = [];
  const secret = randomUUID(), note = randomUUID(), result = randomUUID();
  let unblock;
  const blocked = new Promise(resolve => { unblock = resolve; });
  async function boot() {
    store = new Store(path, undefined, undefined, policies);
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
    address = await api.listen({host:"127.0.0.1",port:0});
    client = new HyperbotClient(address, token);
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
  const wait = AbortSignal.timeout(7000);
  while (!incoming.length) {
    wait.throwIfAborted();
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.equal((await client.getRun(a.runs[0].id)).state,"waiting_child");
  receipt = incoming[0].runId;
  assert.equal(JSON.parse(await send(other,"check")).error,"unavailable");
  unblock();
  const parent = await client.waitForRun(a.runs[0].id, undefined, wait);
  assert.equal(parent.state,"succeeded",JSON.stringify({parent,calls,tools:requests.at(-1)?.tools?.map(t=>t.name)}));
  const delivered = JSON.parse(parent.output);
  assert.deepEqual(delivered,{ receipt, bot_id: peer.id, project: "send", state: "succeeded", reply: result });
  assert.equal((await client.conversationChat(chat.id)).messages.filter(m=>m.text===parent.output).length,1);
  const child = await client.waitForRun(receipt, undefined, AbortSignal.timeout(7000));
  assert.equal(child.output,result);
  assert.equal(child.botId,peer.id);
  assert.equal(incoming.length,1);
  const { reply_guidance, ...envelope } = JSON.parse(incoming[0].input);
  assert.deepEqual(envelope, {from_bot:sender.name,message:note});
  assert.ok(reply_guidance);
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
  // An application may reopen this owner chat, but its receipts and project must stay separate.
  const direct = client;
  const app = store.access.createApplication("Chat", ["bots"]);
  policies.privateBotMessagingAppId = app.id;
  client = new HyperbotClient(address, store.access.issueCredential(app.id, localAdmin.userId).token);
  assert.equal(JSON.parse(await send(chat,"check")).error, "unavailable");
  assert.equal(JSON.parse(await send(chat,"latest")).error, "unavailable");
  const hosted = await postTo("other");
  assert.notEqual(hosted.conversationId, bProject.conversationId);
  assert.deepEqual(incoming.at(-1).history, []);
  assert.equal(JSON.parse(await send(chat,"topic")).receipt, hosted.id);
  client = direct;
  assert.equal(JSON.parse(await send(chat,"topic")).receipt, bProject.id);
  assert.equal(store.db.get("PRAGMA foreign_key_check"),undefined);
});

for (const hosted of [false, true]) test(
  `Agent Core resumes the sender with just the reply, and only the recipient can search its records (${hosted ? "trusted app" : "direct"})`,
  { timeout: 60000 }, async t => {
  const database = join(await testDirectory(t, "peer-"), "chat.sqlite");
  const store = new Store(database);
  const app = hosted && store.access.createApplication("Chat", ["bots"]);
  const principal = hosted ? {userId:store.access.createUser("Owner").id, appId:app.id} : localAdmin;
  const token = hosted && store.access.issueCredential(app.id, principal.userId).token;
  const a = store.createBot("Sender", "Coordinate requests.", principal.userId);
  const b = store.createBot("Receiver", "Answer private questions.", principal.userId);
  const extra = store.createBot("Other", "Work separately.", principal.userId);
  const secret = randomUUID(), note = randomUUID(), past = randomUUID(), answer = randomUUID();
  store.addMemory(b.id, "Expedition " + note);
  store.addMemory(extra.id, "Expedition " + secret);
  for (const bot of [b, extra]) {
    const chat = store.createConversation(bot.id, principal.userId, principal.appId);
    const { run } = store.enqueue(bot.id, chat.id, "Expedition", randomUUID(), principal);
    const lease = store.claim();
    store.finish(run.id, "succeeded", bot === b ? past : secret, null);
    store.releaseRunLease(lease);
  }
  store.close();

  let block = false;
  const arrived = Promise.withResolvers();
  const model = await startFakeModel(t, (body, res) => {
    const reply = (content, extra = {}) => modelReply(res, body, { role:"assistant", content, ...extra },
      { id:randomUUID(), model:"peer" });
    const call = (name, args) => reply(null, { tool_calls:[{ type:"function", id:randomUUID(),
      function:{ name, arguments:JSON.stringify(args) } }] });
    const system = body.messages.filter(m => m.role === "system").map(m => m.content).join(" ");
    if (system.includes("Write a brief opening line")) return reply("");
    const tools = body.tools?.map(t => t.function.name) ?? [];
    const results = body.messages.filter(m => m.role === "tool").map(m => m.content).join(" ");
    if (system.includes(b.instructions)) {
      if (block) {
        arrived.resolve(tools);
        return;
      }
      assert.ok(tools.every(name => ["search_session_history","search_sessions","read_session_turn",
        "read_artifact","search_bot_memory","read_bot_memory"].includes(name)), tools.join(","));
      assert.ok(!JSON.stringify(body).includes(secret));
      if (!results.includes(past)) return call("search_sessions", { query:"Expedition" });
      if (!results.includes(note)) return call("search_bot_memory", { query:"Expedition" });
      return reply(answer);
    }
    assert.ok(!JSON.stringify(body).includes(note) && !JSON.stringify(body).includes(past));
    if (!results) return call("send_bot_message", { bot_id:b.id, message:"Check expedition",
      project:"records", artifact_ids:[] });
    const receipt = JSON.parse(results);
    return reply(receipt.reply ?? receipt.state);
  });
  const settings = { model:{ name:"peer", url:model.url }, profile:"application", database };
  if (hosted) settings.env = {server:{HYPERBOT_PRIVATE_BOT_MESSAGING_APP_ID:app.id}};
  const connect = stack => hosted ? new HyperbotClient(stack.server.address, token) : stack.client;
  const client = connect(await launchStack(t, settings));
  const chat = await client.createConversation(a.id);
  const ask = () => client.sendMessage(chat.id, "Consult Receiver", randomUUID());
  const first = await ask();
  const done = await client.waitForRun(first.id, undefined, AbortSignal.timeout(15000));
  assert.equal(done.output, answer, JSON.stringify(done));
  assert.deepEqual((await client.conversationChat(chat.id)).messages.map(m => m.text), ["Consult Receiver", answer]);

  // Capture an unexpected host exit while the peer is still working.
  await client.setMemoryUse(b.id, false);
  block = true;
  const second = await ask();
  const pausedTools = await arrived.promise;
  assert.ok(!pausedTools.some(name => /bot_memory|search_sessions|read_session_turn/.test(name)));
  assert.equal((await client.getRun(second.id)).state, "waiting_child");
  const db = new DatabaseSync(database, { readOnly:true });
  const child = db.prepare("SELECT id FROM runs WHERE parent_run_id=?").get(second.id);
  const binding = db.prepare(`SELECT r.application_id AS run, c.application_id AS chat FROM runs r
    JOIN conversations c ON r.conversation_id=c.id WHERE r.id=?`).get(child.id);
  assert.equal(binding.run, principal.appId);
  assert.equal(binding.chat, principal.appId);
  const snapshot = join(await testDirectory(t, "peer-restore-"), "chat.sqlite");
  await backup(db, snapshot);
  db.close();
  assert.equal((await client.cancelRun(second.id)).state, "cancelled");
  assert.equal((await client.getRun(child.id)).state, "cancelled");

  const recovered = connect(await launchStack(t, { ...settings, database:snapshot }));
  const after = await recovered.waitForRun(second.id, undefined, AbortSignal.timeout(15000));
  assert.equal(after.output, "interrupted", JSON.stringify(after));
  assert.equal((await recovered.getRun(child.id)).state, "interrupted");
  assert.equal((await recovered.listConversations(b.id)).length, 2);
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
      const delegate = project => call("delegate", {bot_id:target, project, resume_from:publicRef,request_project:"",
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
  assert.equal(fake.reply.text, "I delegated this to the reviewer.");
  assert.equal(fake.done.childRunId, null);
  assert.equal(fake.runs.length, 1);
  assert.equal((await client.groupChat(group.id)).coordinatorBotId, home.id);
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

test("opt-in private specialists create atomically and reuse an owned role across isolated projects without groups", async t => {
  const features = new FeatureSwitches("group-chat", true);
  assert.equal(features.enabled("group-chat"), false);
  const store = new Store(":memory:", features);
  const sender = store.createBot("Owner assistant","Coordinate");
  const token = randomUUID();
  const role = {name:"Reviewer",description:"Compare costs",instructions:"Check arithmetic",
    capabilities:["verification"],required_tools:["save_text_artifact"]};
  const calls = [];
  const api = createApi({store,token,memories:store,logger:false,retriever:new KeywordMemories(),compressor:new RecentTurns(),
    runtime:{
      async execute(r) {
        const {bot,runId,input} = r;
        if (bot.id !== sender.id) {
          calls.push(r);
          assert.ok(!r.tools?.some(t=>["send_bot_message","save_text_artifact"].includes(t.name)));
          return {protocol:1,runId,output:"confirmed"};
        }
        const spec = r.tools.find(t=>t.name==="send_bot_message").parameters.properties;
        assert.ok(spec.bot_id.enum.includes("new") && spec.role);
        assert.ok(!r.tools.some(t=>t.name==="delegate"));
        const recipient = input==="missing" ? {bot_id:"new"} : input==="extra" ? {bot_id:calls[0].bot.id,role} :
          input==="B" ? {bot_id:calls[0].bot.id, independent:false} : {bot_id:"new", role};
        return tool(runId,"send_bot_message",{...recipient,message:"Review "+input,project:input,artifact_ids:[]});
      },
      async resume(runId,step,[response]) { return {protocol:1,runId,output:response.content}; }
    }});
  t.after(()=>api.close());
  const client = new HyperbotClient(await api.listen({host:"127.0.0.1",port:0}), token);
  const chat = await client.createConversation(sender.id);
  const post = async (c,input,key=randomUUID()) => {
    const run = await client.sendMessage(c.id,input,key);
    const parent = await client.waitForRun(run.id,undefined,AbortSignal.timeout(6000));
    assert.equal(parent.state,"succeeded",JSON.stringify(parent));
    const receipt = JSON.parse(parent.output);
    assert.equal(receipt.reply,"confirmed");
    const child = await client.getRun(receipt.receipt);
    assert.equal(child.parentRunId,run.id);
    assert.ok(!child.groupId && !parent.groupId && child.conversationId!==c.id);
    return child;
  };
  const key = randomUUID();
  async function invalid(input,error) {
    const r=await client.sendMessage(chat.id,input,randomUUID());
    const result=JSON.parse((await client.waitForRun(r.id,undefined,AbortSignal.timeout(5000))).output);
    assert.equal(result.error,error);
    assert.equal(result.dispatched,false);
    assert.ok(result.next.includes("role"));
  }
  await invalid("missing","role_required");
  assert.equal((await client.listBots()).length,1);
  assert.equal(calls.length,0);
  const a = await post(chat,"A",key);
  await invalid("extra","unexpected_role");
  assert.equal(calls.length,1);
  assert.equal((await post(chat,"A",key)).id,a.id);
  const b = await post(chat,"B");
  assert.notEqual(b.conversationId,a.conversationId);
  assert.equal((await post(chat,"A")).conversationId,a.conversationId);
  const other = await client.createConversation(sender.id);
  assert.notEqual((await post(other,"A")).conversationId,a.conversationId);
  assert.equal((await client.listBots()).length,2);
  assert.deepEqual(calls.map(r=>r.bot.id),Array(4).fill(a.botId));
  assert.deepEqual(calls.map(r=>r.history.length),[0,0,1,0]);
  assert.equal(store.memoryCaptureEnabled(a.botId),false);
  assert.equal(store.tools.enabled(a.botId).size,0);
});

test("private role creation requires explicit enablement, a personal owner and both features", () => {
  for (const [disabled,optIn,expected] of [["group-chat",false,false],["group-chat,bot-handoff",true,false],
    ["group-chat,bot-creation",true,false],["group-chat",true,true]]) {
    const store = new Store(":memory:",new FeatureSwitches(disabled,optIn));
    try {
      const sender = store.createBot("Sender","Coordinate");
      const chat = store.createConversation(sender.id,localAdmin.userId);
      store.enqueue(sender.id,chat.id,"Help",randomUUID());
      assert.equal(store.canCreatePrivatePeer(store.claim().id),expected);
    } finally {store.close();}
  }
});

test("an application must be explicitly trusted to consult existing Bots from an owner chat", async t => {
  const policies = {};
  const store = new Store(":memory:", new FeatureSwitches("", true), undefined, policies);
  t.after(() => store.close());
  const userId = store.access.createUser("Owner").id;
  const appId = store.access.createApplication("Chat", ["bots"]).id;
  const otherApp = store.access.createApplication("Other", ["bots"]).id;
  const sender = store.createBot("Sender", "Ask", userId);
  const peer = store.createBot("Peer", "Help", userId);
  store.createBot("Peer", "Not yours", store.access.createUser("Other").id);
  // A chat created before hosted sign-in is still visible to its owner.
  const chat = store.createConversation(sender.id, userId);
  const { run } = store.enqueue(sender.id, chat.id, "Consult Peer", randomUUID(), {userId, appId});
  assert.equal(store.claim().id, run.id);
  const targets = () => store.privateBotTargets(run.id).map(b => b.id);
  assert.deepEqual(targets(), []);
  policies.privateBotMessagingAppId = otherApp;
  assert.deepEqual(targets(), []);
  policies.privateBotMessagingAppId = appId;
  assert.deepEqual(targets(), [peer.id]);
  assert.equal(store.canCreatePrivatePeer(run.id), false);
  delete policies.privateBotMessagingAppId;
  assert.deepEqual(targets(), []);
});

test("conflicting private sends leave the original project intact and allow a single correction", {timeout: 45000}, async t => {
  const database = join(await testDirectory(t, "private-batch-"), "chat.sqlite");
  const store = new Store(database);
  const owner = store.createBot("Owner", "Coordinate");
  const peer = store.createBot("First", "Report original facts");
  store.close();
  const role = {name:"Reviewer", description:"Check facts", instructions:"Review", capabilities:["review"]};
  const send = (target, message) => ({type:"function", id:randomUUID(), function:{name:"send_bot_message",
    arguments:JSON.stringify({...target, project:"Review", message, artifact_ids:[]})}});
  const existing = {bot_id:peer.id};
  const fresh = {bot_id:"new", independent:true, role};
  const seen = [];
  let phase;
  const model = await startFakeModel(t, (body,res) => {
    const reply = (content, calls) => modelReply(res, body, {role:"assistant", content,
      ...(calls && {tool_calls:calls})}, {id:randomUUID(),model:"peer"});
    const last = body.messages.at(-1);
    const canSend = body.tools?.some(tool => tool.function.name === "send_bot_message");
    if (last.role === "tool") {
      const result = JSON.parse(last.content);
      if (result.error === "conflicting_private_sends" && canSend) {
        seen.push(body.messages.slice(-2).map(m => JSON.parse(m.content).error));
        return reply(null, [send(fresh, "Only the corrected assignment")]);
      }
      return reply(result.reply ?? result.error ?? "no reply");
    }
    if (!canSend) return reply(phase === "seed" ? "original" : "reviewed");
    if (phase === "seed") return reply(null, [send(existing, "First assignment")]);
    if (phase === "check") return reply(null, [{type:"function", id:randomUUID(), function:{
      name:"read_bot_reply", arguments:JSON.stringify({...existing,project:"Review"})}}]);
    const calls = [send(existing,"Unintended follow-up"),send(fresh,"Conflicting assignment")];
    return reply(null, phase === "reverse" ? calls.reverse() : calls);
  });
  const {client} = await launchStack(t, {model:{name:"peer",url:model.url},database,profile:"personal",
    env:{server:{HYPERBOT_PRIVATE_SPECIALISTS:"1"}}});
  const chat = await client.createConversation(owner.id);
  const ask = async input => {
    phase = input;
    const run = await client.sendMessage(chat.id,input,randomUUID());
    return (await client.waitForRun(run.id,undefined,AbortSignal.timeout(10000))).output;
  };
  assert.equal(await ask("seed"),"original");
  for (const order of ["forward","reverse"]) {
    assert.equal(await ask(order),"reviewed");
    assert.deepEqual(seen.at(-1),["conflicting_private_sends","conflicting_private_sends"]);
    assert.equal(await ask("check"),"original");
  }
  assert.equal(seen.length,2);
  const db = new DatabaseSync(database,{readOnly:true});
  t.after(() => db.close());
  assert.equal(db.prepare("SELECT count(*) n FROM runs WHERE parent_run_id IS NOT NULL").get().n,3);
  assert.equal(db.prepare("SELECT count(*) n FROM automatic_teammates").get().n,2);
});

test("independent private requests overlap with distinct same-role Bots, without breaking follow-up reuse", async t => {
  const store = new Store(":memory:", new FeatureSwitches("group-chat", true));
  const sender = store.createBot("Host", "Coordinate");
  const token = randomUUID();
  const role = {name:"Reviewer", description:"Verify numbers", instructions:"Check arithmetic", capabilities:["review"]};
  const first = Promise.withResolvers(), second = Promise.withResolvers(), release = Promise.withResolvers();
  const received = [];
  let unmanaged, ambiguous;
  const api = createApi({store,token,memories:store,logger:false,retriever:new KeywordMemories(),compressor:new RecentTurns(),
    runtime:{
      async execute(r) {
        const {bot,runId,input} = r;
        if (bot.id !== sender.id) {
          received.push(r);
          const {message} = JSON.parse(input);
          if (message === "A") { first.resolve(); await release.promise; }
          if (message === "B") second.resolve();
          return {protocol:1,runId,output:"result "+message};
        }
        if (input === "F") ambiguous = runId;
        const recipient = input === "F" ? {bot_id:received[0].bot.id} :
          input === "G" ? {bot_id:received[0].bot.id, independent:false} :
          input === "E" ? {bot_id:unmanaged.id,independent:true} :
          input === "D" ? {bot_id:received[0].bot.id,independent:true} :
          input === "H" ? {bot_id:received[0].bot.id} :
          input === "C" ? {bot_id:received[0].bot.id, independent:false} :
          {bot_id:"new",role,...(input === "B" && {independent:true})};
        const project = ({C:"A", D:"A", H:"  a  "})[input] ?? input;
        return tool(runId,"send_bot_message",{...recipient,project,message:input,artifact_ids:[]});
      },
      async resume(runId,step,[response]) {
        if (runId === ambiguous && !response.ok) {
          const rejection = JSON.parse(response.content);
          assert.equal(rejection.error,"recipient_choice_required");
          assert.equal(rejection.dispatched,false);
          assert.equal(received.length,4);
          ambiguous = undefined;
          return {...tool(runId,"send_bot_message",{bot_id:received[0].bot.id, project:"F",
            message:"corrected",independent:true,artifact_ids:[]}), continuation:"corrected"};
        }
        return {protocol:1,runId,output:response.content};
      }
    }});
  t.after(async()=>{release.resolve();await api.close();});
  const client = new HyperbotClient(await api.listen({host:"127.0.0.1",port:0}),token);
  const chat = await client.createConversation(sender.id);
  const send = (input,key=randomUUID())=>client.sendMessage(chat.id,input,key);
  const finish = async r=>JSON.parse((await client.waitForRun(r.id,undefined,AbortSignal.timeout(6000))).output);
  const started = async p => {
    let timer;
    try { await Promise.race([p,new Promise((_,fail)=>{timer=setTimeout(()=>fail(Error("child did not start concurrently")),4000);})]); }
    finally { clearTimeout(timer); }
  };
  const a = await send("A");
  await started(first.promise);
  const key = randomUUID();
  const b = await send("B",key);
  await started(second.promise);
  assert.equal((await client.getRun(a.id)).state,"waiting_child");
  const receiptB = await finish(b);
  assert.equal(receiptB.reply,"result B");
  assert.equal((await send("B",key)).id,b.id);
  release.resolve();
  const receiptA = await finish(a);
  assert.equal(receiptA.reply,"result A");
  assert.notEqual(receiptB.bot_id,receiptA.bot_id);
  const childA = await client.getRun(receiptA.receipt);
  const childB = await client.getRun(receiptB.receipt);
  assert.ok(!childA.groupId && !childB.groupId);
  assert.notEqual(childA.conversationId,childB.conversationId);
  const undecided = await finish(await send("H"));
  assert.equal(undecided.error,"recipient_choice_required");
  assert.equal(undecided.dispatched,false);
  assert.equal(received.length,2);
  const follow = await finish(await send("C"));
  assert.equal(follow.bot_id,receiptA.bot_id);
  assert.equal((await client.getRun(follow.receipt)).conversationId,childA.conversationId);
  assert.equal(received.length,3);
  assert.equal((await client.listBots()).length,3);
  const fresh=await finish(await send("D"));
  assert.equal(fresh.reply,"result D");
  assert.ok(![receiptA.bot_id,receiptB.bot_id].includes(fresh.bot_id));
  assert.equal(received[3].history.length,0);
  assert.equal(received[3].bot.name,role.name);
  assert.notEqual(received[3].bot.instructions,role.instructions);
  assert.equal((await client.listBots()).length,4);
  unmanaged=store.createBot("Personal","Confidential instructions");
  assert.equal((await finish(await send("E"))).error,"role_unavailable");
  assert.equal((await client.listBots()).length,5);
  assert.equal(received.length,4);
  const separate=await finish(await send("F"));
  assert.equal(separate.reply,"result corrected",JSON.stringify(separate));
  assert.notEqual(separate.bot_id,receiptA.bot_id);
  const same=await finish(await send("G"));
  assert.equal(same.bot_id,receiptA.bot_id);
  assert.notEqual((await client.getRun(same.receipt)).conversationId,childA.conversationId);
  assert.equal(received.length,6);
});

for (const oversized of [false,true]) test(
  "a second owner turn can amend an active private assignment only from its origin" + (oversized ? " (large edit)" : ""),
  {timeout:45000}, async t=>{
  const database = join(await testDirectory(t,"peer-update-"),"chat.sqlite");
  const store = new Store(database);
  const owner = store.createBot("Owner","Coordinate work.");
  const peer = store.createBot("Writer","Private drafting service.");
  store.close();
  const started=Promise.withResolvers(), hold=Promise.withResolvers();
  const change = "Use revision "+randomUUID();
  const amendmentHints=[];
  const ownerInput = "Change the draft" + (oversized ? "界".repeat(3000) : "");
  const stale = Promise.withResolvers();
  const projectHints=[];
  const brief="Prepare draft "+randomUUID()+" ".repeat(160)+"private tail";
  const deliveryTools=[];
  const conflicts=[];
  const acknowledgments=[];
  const deliveries=[];
  const observed = [];
  t.after(()=>hold.resolve());
  const model = await startFakeModel(t, async(body,res)=>{
    const reply=(content,extra={})=>modelReply(res,body,{role:"assistant",content,...extra},
      {id:randomUUID(),model:"peer"});
    const call=(name,args)=>reply(null,{tool_calls:[{type:"function",id:randomUUID(),
      function:{name,arguments:JSON.stringify(args)}}]});
    const system=body.messages.filter(m=>m.role==="system").map(m=>m.content).join(" ");
    if (system.includes("Write a brief opening line")) return reply("");
    const users=body.messages.filter(m=>m.role==="user").map(m=>m.content).join(" ");
    if (system.includes(peer.instructions)) {
      observed.push(users);
      if (users.includes(change)) return reply("New draft");
      started.resolve();
      await hold.promise;
      reply("Original draft");
      stale.resolve();
      return;
    }
    const last=body.messages.at(-1);
    const closing = last.role==="user" && last.content.startsWith("Hyperbot receipt:");
    const evidence = closing ? body.messages.at(-2) : last;
    if (evidence.role==="tool") {
      const result=JSON.parse(evidence.content);
      if (closing || result.next==="acknowledge_submission") {
        acknowledgments.push(result.status);
        return reply("Already applied. Duplicate result.");
      }
      if (result.reply) {
        deliveries.push(result);
        deliveryTools.push(body.tools?.some(t=>t.function.name==="propose_bot") ?? false);
      }
      if (result.error==="project_active") {
        conflicts.push(result);
        return call("amend_bot_task",{receipt:result.receipt,instruction:"Add a heading"});
      }
      return reply(result.reply ?? result.status ?? "failed");
    }
    const update = body.tools?.find(t=>t.function.name==="amend_bot_task");
    if (update) {
      const field = update.function.parameters.properties.receipt;
      amendmentHints.push(system.includes(field.enum[0]));
      projectHints.push([field.description.includes(brief.slice(0,40)),field.description.includes("private tail"),
        system.includes(brief.slice(0,40)),system.includes("execution header")]);
    }
    if (last.content.includes("Read result again")) return call("read_bot_reply",{project:"draft"});
    if (users.includes("Check visibility")) return reply(update || system.includes("amend_bot_task") ? "unexpected" : "absent");
    if (last.content.includes("Duplicate draft")) {
      if (!update) return reply("unavailable");
      return call("send_bot_message",{bot_id:peer.id,project:"  DRAFT ",message:"Add a heading",artifact_ids:[]});
    }
    if (users.includes("Change the draft")) {
      if (!update) return reply("unavailable");
      const params=update.function.parameters.properties;
      return call("amend_bot_task",{receipt:params.receipt.enum[0],instruction:change});
    }
    return call("send_bot_message",{bot_id:peer.id,project:"draft",message:brief,artifact_ids:[]});
  });
  const {client}=await launchStack(t,{model:{name:"peer",url:model.url},database,profile:"personal",
    env:{server:{HYPERBOT_PRIVATE_SPECIALISTS:"1"}}});
  const chat=await client.createConversation(owner.id);
  const other=await client.createConversation(owner.id);
  const send=(c,input,key=randomUUID())=>client.sendMessage(c.id,input,key);
  const done=r=>client.waitForRun(r.id,undefined,AbortSignal.timeout(12000));
  const first=await send(chat,"Start draft");
  try {
    await started.promise;
    assert.equal((await done(await send(other,"Check visibility"))).output,"absent");
    const conflict=await done(await send(chat,"Duplicate draft"));
    assert.equal(conflict.output,"Change submitted.");
    assert.equal(conflicts.length,1);
    assert.equal(conflicts[0].next,"amend_bot_task");
    const key=randomUUID();
    const update=await send(chat,ownerInput,key);
    const result=await done(update);
    assert.equal(result.output,"Change submitted.",JSON.stringify(result));
    assert.equal((await send(chat,ownerInput,key)).id,update.id);
    // Keep the superseded provider response blocked until the amended
    // result has committed. Its late arrival must not replace the answer.
    assert.equal((await done(first)).output,"New draft");
  } finally { hold.resolve(); }
  await stale.promise;
  assert.equal((await done(first)).output,"New draft");
  assert.deepEqual(acknowledgments,[], "the acknowledgment does not need another model call");
  assert.deepEqual(amendmentHints,[true,true]);
  assert.deepEqual(projectHints,Array(2).fill([true,false,false,true]));
  assert.deepEqual(deliveries.map(r=>r.received_amendments),[["Add a heading",change]]);
  assert.equal(observed.filter(s=>s.includes(change)).length,1);
  assert.equal(observed.find(s=>s.includes(change)).split("Add a heading").length,2);
  assert.equal((await done(await send(chat,"Check visibility"))).output,"absent");
  assert.equal((await done(await send(chat,"Read result again"))).output,"New draft");
  assert.equal(deliveries.length,2);
  const persisted = new Store(database);
  try {
    assert.equal(persisted.hasAmendedPrivateDelivery(first.id),true);
    assert.equal(persisted.hasAmendedPrivateDelivery(deliveries[0].receipt),false);
  } finally { persisted.close(); }
  assert.deepEqual(deliveryTools,[false,true]);
  assert.deepEqual(deliveries[0].amendment_outcomes,["Add a heading",change].map(text=>({text,status:"received"})));
  assert.ok(!("amendment_outcomes" in deliveries[1]));
  assert.equal(deliveries[0].original_assignment,brief);
  if (oversized) {
    assert.equal(deliveries[0].owner_updates_omitted,true);
    assert.ok(!("owner_updates" in deliveries[0]));
    assert.ok(!("input_precedence" in deliveries[0]));
  } else {
    assert.deepEqual(deliveries[0].owner_updates, ["Duplicate draft", ownerInput]);
    assert.equal(deliveries[0].input_precedence,"latest_received_change_per_field");
  }
  assert.ok(!observed.some(s=>s.includes("Duplicate draft")));
  assert.ok(!("owner_updates" in deliveries[1]));
  assert.equal(deliveries[0].verification,"required");
  assert.equal(deliveries[0].next,oversized ? "report_unconfirmed" : "deliver_reply");
  assert.ok(!("original_assignment" in deliveries[1]));
  assert.ok(!("verification" in deliveries[1]));
  assert.ok(!("next" in deliveries[1]));
  const fields = Object.keys(deliveries[0]);
  assert.ok(fields.indexOf("original_assignment") < fields.indexOf("received_amendments"));
  assert.ok(!("input_precedence" in deliveries[1]));
  assert.ok(!("received_amendments" in deliveries[1]));
});

for (const order of ["earlier", "later", "cancel"]) test(
  "private summary joins one scoped attempt with no polling: " + order, {timeout:15000}, async t => {
  const dir=await testDirectory(t,"summary-");
  const path=join(dir,"chat.sqlite");
  const store = new Store(path, new FeatureSwitches("group-chat", true));
  const owner = store.createBot("Owner", "Coordinate");
  const a = store.createBot("Author", "Prepare the facts");
  const b = store.createBot("Editor", "Review independently");
  const token = randomUUID();
  const holdA = Promise.withResolvers(), holdB = Promise.withResolvers();
  const startA = Promise.withResolvers(), startB = Promise.withResolvers();
  const reads = [], children = [];
  let handle, later, answer;
  const api = createApi({store,token,memories:store,logger:false,retriever:new KeywordMemories(),compressor:new RecentTurns(),
    runtime:{
      async execute(r) {
        const {bot,runId,input} = r;
        if (bot.id !== owner.id) {
          children.push(runId);
          (bot.id===a.id ? startA : startB).resolve();
          await (bot.id===a.id ? holdA : holdB).promise;
          return {protocol:1,runId,output:bot.id===a.id ? "alpha" : "beta"};
        }
        if (input==="join") {
          later=runId;
          handle=r.tools.find(x=>x.name==="amend_bot_task").parameters.properties.receipt.enum[0];
        } else if (input!=="first") {
          return tool(runId,"read_bot_reply",{receipt:input==="stale" ? children[0]+":1" : handle});
        }
        return tool(runId,"send_bot_message",{bot_id:input==="first"?a.id:b.id,
          message:input,project:input,artifact_ids:[]});
      },
      async resume(runId,step,[response]) {
        const data=JSON.parse(response.content);
        if (runId===later && !answer) {
          answer=data.reply;
          return tool(runId,"read_bot_reply",{receipt:handle,bot_id:a.id,project:"first"});
        }
        if (runId===later) reads.push(data);
        return {protocol:1,runId,output:runId===later ? data.reply+" + "+answer : data.reply??data.error};
      }
    }});
  t.after(async()=>{holdA.resolve();holdB.resolve();await api.close();});
  const client=new HyperbotClient(await api.listen({host:"127.0.0.1",port:0}),token);
  const chat=await client.createConversation(owner.id);
  const done=r=>client.waitForRun(r.id,undefined,AbortSignal.timeout(6000));
  const first=await client.sendMessage(chat.id,"first",randomUUID());
  await startA.promise;
  const key=randomUUID();
  const second=await client.sendMessage(chat.id,"join",key);
  await startB.promise;
  assert.equal(handle,children[0]+":0");
  if (order==="earlier") {
    holdA.resolve();
    assert.equal((await done(first)).output,"alpha");
  }
  holdB.resolve();
  if (order!=="earlier") {
    await done({id:children[1]});
    for (let n=0;n<150 && (!answer || (await client.getRun(second.id)).state==="running");n++)
      await new Promise(resolve=>setTimeout(resolve,10));
    assert.equal((await client.getRun(second.id)).state,"waiting_child");
    assert.equal(store.tools.hasExecutingCalls(second.id),false);
    if (order==="cancel") {
      assert.equal((await client.cancelRun(second.id)).state,"cancelled");
      assert.equal(store.db.get("SELECT count(*) AS n FROM private_reply_waits").n,0);
    } else {
      const db=new DatabaseSync(path,{readOnly:true});
      const snapshot=join(dir,"saved.sqlite");
      try { await backup(db,snapshot); } finally { db.close(); }
      const restored=new Store(snapshot,new FeatureSwitches("group-chat",true));
      try {
        assert.equal(restored.getRun(second.id).state,"waiting_child");
        assert.equal(restored.tools.hasExecutingCalls(second.id),false);
        restored.finish(children[0],"succeeded","recovered",null);
        const row=restored.db.get("SELECT status,content FROM tool_calls WHERE run_id=? AND name='read_bot_reply'",second.id);
        assert.equal(row.status,"complete");
        assert.equal(JSON.parse(row.content).reply,"recovered");
        assert.equal(restored.db.get("SELECT count(*) AS n FROM private_reply_waits").n,0);
      } finally { restored.close(); }
    }
    holdA.resolve();
    assert.equal((await done(first)).output,"alpha");
  }
  if (order!=="cancel") {
    assert.equal((await done(second)).output,"alpha + beta");
    assert.equal(reads.length,1);
    assert.equal(reads[0].receipt,children[0]);
  } else assert.equal(reads.length,0);
  assert.equal((await client.sendMessage(chat.id,"join",key)).id,second.id);
  const other=await client.createConversation(owner.id);
  assert.equal((await done(await client.sendMessage(other.id,"unrelated",randomUUID()))).output,"unavailable");
  assert.equal((await done(await client.sendMessage(chat.id,"stale",randomUUID()))).output,"unavailable");
  assert.equal(children.length,2);
});

test("managed peer borrows only a live read grant and loses it before invocation on revocation", async t => {
  const store = new Store(":memory:", new FeatureSwitches("group-chat", true));
  const owner = store.createBot("Owner", "Coordinate");
  const other = store.createBot("Existing", "Independent");
  const token = randomUUID();
  const role = {name:"Timekeeper", description:"Check dates", instructions:"Verify times", capabilities:["time"]};
  const calls = [], results = [];
  let mode;
  for (const name of ["get_utc_time","save_text_artifact","ask_user"]) store.tools.setEnabled(owner.id,name,true);
  const api = createApi({store,token,memories:store,logger:false,retriever:new KeywordMemories(),compressor:new RecentTurns(),
    runtime:{
      async execute({runId,bot,tools}) {
        if (bot.id === owner.id) {
          const recipient = mode === "ordinary" ? {bot_id:other.id} : {bot_id:"new",role};
          return tool(runId,"send_bot_message",{...recipient,message:"Check time",project:"today",artifact_ids:[]});
        }
        const names = tools?.map(t=>t.name) ?? [];
        calls.push({names, id:bot.id});
        if (mode === "revoke") store.tools.setEnabled(owner.id,"get_utc_time",false);
        if (names.includes("get_utc_time")) return tool(runId,"get_utc_time",{});
        return {protocol:1,runId,output:"unavailable"};
      },
      async resume(runId,step,[response]) {
        if (step === "get_utc_time") results.push(response);
        return {protocol:1,runId,output:response.content};
      }
    }});
  t.after(()=>api.close());
  const client = new HyperbotClient(await api.listen({host:"127.0.0.1",port:0}),token);
  const chat = await client.createConversation(owner.id);
  for (mode of ["new","reuse","revoke","disabled","ordinary"]) {
    if (mode === "ordinary") store.tools.setEnabled(owner.id,"get_utc_time",true);
    const r = await client.sendMessage(chat.id,mode,randomUUID());
    await client.waitForRun(r.id,undefined,AbortSignal.timeout(6000));
  }
  assert.equal(calls.length,5);
  assert.deepEqual(calls.map(c=>c.names.includes("get_utc_time")),[true,true,true,false,false]);
  assert.ok(calls.every(c=>!c.names.some(n=>["ask_user","save_text_artifact","send_bot_message"].includes(n))));
  assert.deepEqual(calls.map(c=>c.id),[...Array(4).fill(calls[0].id),other.id]);
  assert.equal(store.tools.enabled(calls[0].id).size,0);
  assert.equal(results.filter(r=>r.ok && Number.isFinite(Date.parse(r.content))).length,2);
  assert.ok(results.slice(2).every(r=>!r.ok));
});

test("native private recipient invokes the coordinator's frozen time grant", {timeout:30000}, async t => {
  const database = join(await testDirectory(t,"borrow-native-"),"chat.sqlite");
  const store = new Store(database);
  const owner = store.createBot("Owner", "Coordinate the time request.");
  store.tools.setEnabled(owner.id,"get_utc_time",true);
  // Simulate an existing database from before the arithmetic tool was removed.
  const retired = "calculate_arithmetic";
  store.tools.setEnabled(owner.id, retired, true);
  store.close();
  const evidence = [], catalogs = [];
  const model = await startFakeModel(t, async(body,res)=>{
    catalogs.push(body.tools?.map(t => t.function.name) ?? []);
    const reply = (content,extra={})=>modelReply(res,body,{role:"assistant",content,...extra},
      {id:randomUUID(),model:"peer"});
    const call=(name,args)=>reply(null,{tool_calls:[{type:"function",id:randomUUID(),
      function:{name,arguments:JSON.stringify(args)}}]});
    if (body.messages.some(m=>m.role==="system" && m.content.includes("Write a brief opening line"))) return reply("");
    const last = body.messages.at(-1);
    if (last.role === "tool") {
      if (last.name==="get_utc_time" || Number.isFinite(Date.parse(last.content))) {
        evidence.push(last.content);
        return reply("Measured");
      }
      return reply(JSON.parse(last.content).reply);
    }
    const names = body.tools?.map(t=>t.function.name) ?? [];
    if (!names.includes("send_bot_message")) return names.includes("get_utc_time") ? call("get_utc_time",{}) : reply("missing");
    return call("send_bot_message",{bot_id:"new",project:"Clock",message:"Check UTC",artifact_ids:[],
      role:{name:"Clock",description:"Verify times",instructions:"Measure UTC",capabilities:["time"]}});
  });
  const {client}=await launchStack(t,{model:{name:"peer",url:model.url},database,profile:"personal",
    env:{server:{HYPERBOT_PRIVATE_SPECIALISTS:"1"}}});
  const available = await client.listBotTools(owner.id);
  assert(!available.some(tool => tool.name === retired));
  await assert.rejects(client.setBotTool(owner.id, retired, true), {status:404, code:"tool_not_found"});
  const chat=await client.createConversation(owner.id);
  const first=await client.sendMessage(chat.id,"Check with a private time specialist",randomUUID());
  const done=await client.waitForRun(first.id,undefined,AbortSignal.timeout(14000));
  assert.equal(done.output,"Measured");
  assert(catalogs.every(names => !names.includes(retired)));
  assert.equal(evidence.length,1);
  assert.ok(Number.isFinite(Date.parse(evidence[0])));
});

test("late private update cannot turn an old reply into proof of revision", {timeout:15000}, async t=>{
  // The embedded test runtime has no worker channel. Simulate a worker which
  // accepts steering but completes before polling the accepted instruction.
  class LateWorkerStore extends Store {
    amendPrivateAssignment(run,call,handle,text) {
      return super.amendPrivateAssignment(run,call,handle,text,()=>true);
    }
  }
  const store=new LateWorkerStore(":memory:",new FeatureSwitches("group-chat",true));
  const owner=store.createBot("Owner","Coordinate");
  const child=store.createBot("Writer","Draft");
  const token=randomUUID();
  const hold=Promise.withResolvers(),started=Promise.withResolvers();
  let handle, source, submitted, latest;
  const api=createApi({store,token,memories:store,logger:false,retriever:new KeywordMemories(),compressor:new RecentTurns(),
    runtime:{
      async execute({runId,input,bot,tools}) {
        if (bot.id===child.id) {
          started.resolve();
          await hold.promise;
          return {protocol:1,runId,output:"Old version"};
        }
        if (input==="update") {
          source=runId;
          handle=tools.find(t=>t.name==="amend_bot_task").parameters.properties.receipt.enum[0];
          return tool(runId,"amend_bot_task",{receipt:handle,instruction:"Use the new version"});
        }
        if (input==="read") return tool(runId,"read_bot_reply",{project:"draft"});
        return tool(runId,"send_bot_message",{bot_id:child.id,project:"draft",message:"Draft",artifact_ids:[]});
      },
      async resume(runId,step,[response]) {
        if (runId === source && step === "amend_bot_task") {
          submitted = JSON.parse(response.content);
          hold.resolve();
          return tool(runId,"read_bot_reply",{receipt:handle});
        }
        if (runId === source) latest = store.privateBotReply(source,undefined,"draft");
        return {protocol:1,runId,output:response.content};
      }
    }});
  t.after(async()=>{hold.resolve();await api.close();});
  const client=new HyperbotClient(await api.listen({host:"127.0.0.1",port:0}), token);
  const chat=await client.createConversation(owner.id);
  const send=input=>client.sendMessage(chat.id,input,randomUUID());
  const done=async r=>JSON.parse((await client.waitForRun(r.id,undefined,AbortSignal.timeout(6000))).output);
  const original=await send("first");
  await started.promise;
  const revision = await done(await send("update"));
  assert.equal(revision.next, "await_original_delivery");
  assert.ok(!("reply" in revision));
  assert.ok(!("original_assignment" in revision));
  assert.equal(submitted.status,"pending");
  assert.equal(submitted.next,"acknowledge_submission");
  assert.equal(latest.next,"await_original_delivery");
  assert.ok(!("reply" in latest));
  const result=await done(original);
  assert.equal(result.receipt,handle.split(":")[0]);
  assert.equal(result.reply,"Old version");
  assert.deepEqual(result.amendment_outcomes,[{text:"Use the new version",status:"not_received"}]);
  assert.deepEqual(result.received_amendments,[]);
  assert.equal(result.next,"report_unconfirmed");
  assert.ok(!("input_precedence" in result));
  assert.equal(store.hasAmendedPrivateDelivery(original.id),true);
  const read=await done(await send("read"));
  assert.equal(read.receipt,result.receipt);
  assert.equal(read.reply,"Old version");
  assert.equal(read.next,"report_unconfirmed");
  assert.ok(!("owner_updates" in read));
  assert.ok(!("amendment_outcomes" in read));
});

test("owner memory pause requires an approval from the human on this exact call", async t=>{
  const store=new Store(":memory:",new FeatureSwitches("group-chat",true));
  const owner=store.createBot("Owner","Coordinate");
  const other=store.createBot("Other","Private");
  const token=randomUUID();
  const api=createApi({store,token,memories:store,logger:false,retriever:new KeywordMemories(),compressor:new RecentTurns(),
    runtime:{
      async execute({runId,tools}) {
        if (!tools?.some(t=>t.name==="pause_memory_use")) return {protocol:1,runId,output:"unavailable"};
        return tool(runId,"pause_memory_use",{});
      },
      async resume(runId,step,[response]) { return {protocol:1,runId,output:response.content}; }
    }});
  t.after(()=>api.close());
  const client=new HyperbotClient(await api.listen({host:"127.0.0.1",port:0}),token);
  const chat=await client.createConversation(owner.id);
  const send=()=>client.sendMessage(chat.id,"Pause access to my notes",randomUUID());
  const done=r=>client.waitForRun(r.id,undefined,AbortSignal.timeout(6000));
  for (const decision of ["deny","automatic","approve"]) {
    const run=await send();
    let action;
    for (let n=0;n<100;n++) {
      [action]=await client.listActions(run.id);
      if (action || (await client.getRun(run.id)).state==="succeeded") break;
      await new Promise(resolve=>setTimeout(resolve,10));
    }
    assert.equal(action?.toolName,"pause_memory_use");
    assert.equal(action.kind,"approval");
    assert.deepEqual(await client.memoryUse(owner.id),{enabled:true});
    if (decision==="automatic") store.settleReview(action,"approve",()=>true);
    else await client.resolveAction(action.id,{decision});
    const result=await done(run);
    assert.deepEqual(await client.memoryUse(other.id),{enabled:true});
    assert.deepEqual(await client.memoryUse(owner.id),{enabled:decision!=="approve"});
    if (decision==="approve") {
      assert.deepEqual(JSON.parse(result.output),{enabled:false});
      assert.equal((await done(await send())).output,"unavailable");
      await client.setMemoryUse(owner.id,true);
      await client.resolveAction(action.id,{decision});
      assert.deepEqual(await client.memoryUse(owner.id),{enabled:true});
    }
  }
});

test("an edit that loses the completion race cannot start a second private task", {timeout:15000}, async t=>{
  const store=new Store(":memory:",new FeatureSwitches("group-chat",true));
  const owner=store.createBot("Owner","Coordinate");
  const child=store.createBot("Reviewer","Review");
  const token=randomUUID();
  const hold=Promise.withResolvers(),started=Promise.withResolvers(),seen=Promise.withResolvers(),release=Promise.withResolvers();
  let attempts=0, denied;
  const assign=runId=>tool(runId,"send_bot_message",{bot_id:child.id,project:"audit",message:"Review",artifact_ids:[]});
  const api=createApi({store,token,memories:store,logger:false,retriever:new KeywordMemories(),compressor:new RecentTurns(),
    runtime:{
      async execute({runId,input,bot,tools}) {
        if (bot.id===child.id) {
          attempts++;
          started.resolve();
          await hold.promise;
          return {protocol:1,runId,output:"Original"};
        }
        if (input!=="edit") return assign(runId);
        const receipt=tools.find(t=>t.name==="amend_bot_task").parameters.properties.receipt.enum[0];
        seen.resolve();
        await release.promise;
        return tool(runId,"amend_bot_task",{receipt,instruction:"Correct the date"});
      },
      async resume(runId,step,[response]) {
        if (step==="amend_bot_task") {
          denied=response.content;
          return assign(runId);
        }
        return {protocol:1,runId,output:response.content};
      }
    }});
  t.after(async()=>{hold.resolve();release.resolve();await api.close();});
  const client=new HyperbotClient(await api.listen({host:"127.0.0.1",port:0}), token);
  const chat=await client.createConversation(owner.id);
  const send=input=>client.sendMessage(chat.id,input,randomUUID());
  const done=async r=>JSON.parse((await client.waitForRun(r.id,undefined,AbortSignal.timeout(6000))).output);
  const original=await send("first");
  await started.promise;
  const edit=await send("edit");
  await seen.promise;
  hold.resolve();
  assert.equal((await done(original)).reply,"Original");
  release.resolve();
  const result=await done(edit);
  assert.equal(attempts,1);
  assert.equal(result.error,"amendment_unconfirmed");
  assert.ok(!("receipt" in result));
  assert.ok(denied);
  assert.equal((await done(await send("authorized replacement"))).reply,"Original");
  assert.equal(attempts,2);
});
