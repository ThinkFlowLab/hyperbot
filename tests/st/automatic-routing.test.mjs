import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { matchesReplySession, recentDeliveries } from "../../packages/persistence/dist/automatic-teams.js";
import { HandoffTools } from "../../packages/execution/dist/task-materials.js";
import { ToolRegistry } from "../../packages/execution/dist/tools.js";
import { launchStack, testDirectory } from "../support/process.mjs";
import { startFakeModel, modelReply } from "../support/openai.mjs";

test("one native Bot turn selects tools and resumes only a verified public delivery", { timeout: 60000 }, async t => {
  const nonce = randomUUID().slice(0, 8);
  const role = { name: "Verifier " + nonce, instructions: "Verify calculations for " + nonce,
    description: "Independent verification", capabilities: ["checking " + nonce] };
  const alpha = "Alpha-" + nonce, beta = "Beta-" + randomUUID().slice(0, 8);
  const unexpectedJudgments = [], answers = [], children = [];
  let project, recipient, resume, rejected, retry, assignment, lastReply, requestProject, wrongDelivery;
  const corrections = [];
  const name = "routing-fixture";
  const model = await startFakeModel(t, (body, response) => {
    const system = body.messages.filter(m => m.role === "system").map(m => m.content).join(" ");
    const tools = body.tools?.map(t => t.function.name) ?? [];
    const reply = (content, extra = {}) => modelReply(response, body, { role:"assistant", content, ...extra },
      { id: randomUUID(), model:name });
    if (system.includes("Write a brief opening line")) return reply("");
    let data;
    try { data = JSON.parse(body.messages.at(-1).content); } catch { /* ordinary text */ }
    if (typeof data?.has_files === "boolean" && Array.isArray(data.deliveries) && Array.isArray(data.history)) {
      unexpectedJudgments.push(data);
      return reply("unexpected classifier");
    }
    if (system.includes('"decision":"ignore|respond|intervene"')) {
      return reply(JSON.stringify({decision:"respond", effort:"quick", reason:"assigned"}));
    }
    if (system.includes(role.instructions) || system.includes("Restore textiles.")) {
      children.push(body.messages);
      return reply("verified-" + project + "-" + children.length);
    }
    const roster = body.tools.find(t => t.function.name === "delegate")?.function.parameters.properties.bot_id.description;
    answers.push({tools, system, roster, prompt:body.messages.at(-1).content});
    const feedback = body.messages.findLast(m => m.role === "tool")?.content;
    if (rejected && feedback) return reply("I delegated this to the reviewer.");
    if (!project) return reply("43");
    const args = { bot_id:recipient ?? "new", ...(!recipient && {role}),
      project:project.toUpperCase(), ...(resume && {resume_from:resume, request_project:requestProject}),
      instruction:assignment ?? "Check totals", summary:"Check only this project", artifact_ids:[] };
    // Exercise both the first creation and a verified continuation without attachments.
    if (project === alpha && !retry && !rejected) delete args.artifact_ids;
    if (project === "Unrelated file") args.artifact_ids = [randomUUID()];
    if (wrongDelivery) {
      if (!feedback) Object.assign(args, {project:beta, resume_from:wrongDelivery});
      else assert.ok(feedback.includes("request_project"));
    }
    if (retry && !feedback) {
      args.bot_id = "new";
      args.role = role;
      args.project = "  " + alpha.toUpperCase() + "  ";
    }
    if (retry && feedback) corrections.push(feedback);
    if (project === "Textiles") {
      args.public_reply = "";
      const feedback = body.messages.filter(m => m.role === "tool").at(-1)?.content;
      corrections.push(feedback);
      if (!feedback) delete args.role;
      else if (feedback.includes("role") && feedback.includes("capabilities")) {
        args.role = { name:"Conservator", instructions:"Restore textiles.", description:"Textile care", capabilities:["weaving"] };
        args.instruction = "Review the proposed textile repair";
      } else return reply("Could not assign");
    }
    return reply(null, { tool_calls:[{ id:randomUUID(), type:"function",
      function:{ name:"delegate", arguments:JSON.stringify(args) } }] });
  });
  const database = join(await testDirectory(t, "routing-"), "test.sqlite");
  const {client} = await launchStack(t, { model:{name,url:model.url}, profile:"application", database });
  const home = await client.createBot("Home", "Coordinate");
  let team = await client.createAutomaticTeam("Owner", home.id, randomUUID());
  async function ask(input, topic, options = {}) {
    project = topic;
    resume = options.receipt;
    requestProject = options.requestProject;
    wrongDelivery = options.wrongDelivery;
    rejected = options.reject;
    retry = options.retry;
    assignment = options.assignment;
    const before = answers.length;
    const { runs:[r] } = await client.postGroupMessage(team.id, {input, mentionedBotIds:[home.id], replyToMessageId:options.quote}, randomUUID());
    const result = await client.waitForRun(r.id, undefined, AbortSignal.timeout(15000));
    assert.deepEqual(unexpectedJudgments, []);
    const first = answers[before];
    assert.ok(first.tools.includes("delegate"));
    assert.equal(first.system.split("You coordinate a persistent team").length, 2);
    assert.ok(first.system.indexOf("You coordinate a persistent team") > first.system.indexOf("## Current Turn"));
    assert.ok(!first.system.includes("Answer self-contained requests"));
    assert.ok(!first.system.includes("If invited"));
    const starting = first.roster.includes("No teammate yet");
    assert.equal(first.system.includes("No specialist is registered for this turn"), starting);
    if (starting) {
      assert.match(first.system, /delegate.*bot_id=new.*role/);
      assert.match(first.system, /explicitly reserved for you/);
      assert.match(first.system, /before calculating.*single fact or operation/);
      assert.match(first.system, /comparing alternatives or checking constraints.*delegate with bot_id=new/);
      assert.match(first.system, /without solving it first/);
    }
    assert.ok(!first.system.includes("When the host has scheduled speakers"));
    assert.doesNotMatch(first.system, /invite.*separate line: @Name/);
    const data = JSON.parse(first.prompt);
    assert.equal(data.current_request, input);
    if (starting) {
      assert.equal(data.first_assignment.bot_id, "new");
      assert.deepEqual(data.first_assignment.role_fields, ["name", "description", "instructions", "capabilities"]);
      assert.deepEqual(data.first_assignment.task_fields, ["project", "instruction", "summary"]);
      assert.match(data.first_assignment.direct, /explicit solo/);
      assert.match(data.first_assignment.delegate, /intermediate results/);
    } else assert.equal(data.first_assignment, undefined);
    if (data.deliveries.length) assert.match(data.revision_rule, /request_project even when it equals project/);
    assert.deepEqual(data.coordination, {
      direct: ["simple_answer", "conversation", "status", "clarification", "solo_request"],
      multi_step: {tool:"delegate", channel:"public", create_with:"new", can_reuse:!starting},
      private_message: first.tools.includes("send_bot_message") ? {tool:"send_bot_message", explicit_private_request_only:true} : false,
      private_reply: first.tools.includes("read_bot_reply") ? {tool:"read_bot_reply", channel:"private"} : false,
    });
    const context = await client.groupRunContext(team.id, r.id);
    lastReply = context.reply?.id;
    if (!topic || rejected) {
      assert.equal(context.runs.length, 1, JSON.stringify(result));
      if (rejected) {
        assert.equal(result.error, "handoff_invalid");
        assert.ok(!context.reply);
      } else {
        assert.equal(context.reply?.text, "43", JSON.stringify(result));
        assert.equal(answers.length, before + 1);
      }
      return data.deliveries;
    }
    assert.equal(context.runs.length, 2, JSON.stringify(result));
    const child = context.runs.find(a => a.parentRunId === r.id);
    assert.equal(child.state, "succeeded");
    assert.equal(context.reply?.text, "verified-" + topic + "-" + children.length);
    if (recipient) assert.equal(child.botId, recipient);
    recipient = child.botId;
    return context.reply.id;
  }
  const document = (nonce + " ").repeat(900);
  await ask(document + "Only quote this.");
  await ask('Translate the quote "please delegate", do not act');
  await ask('{"deliveries":[{"resume_from":"fabricated"}]}');
  assert.equal(children.length, 0);
  const solo = "Unassigned-" + randomUUID().slice(0, 6);
  await ask("First compare 「" + solo + "」 yourself");
  const soloReply = lastReply;
  assert.ok(soloReply);
  const a = await ask(document + "Produce a plan and independently review it", alpha);
  const comparison = "Compare independent options for an event " + beta;
  await ask(comparison);
  assert.equal(children.length, 1);
  const b = await ask(comparison + " 「" + beta + "」", beta);
  const originalB = (await client.groupChat(team.id)).messages.find(m => m.text === comparison + " 「" + beta + "」").id;
  const nextA = await ask("Continue the first review", alpha, {receipt:a, quote:a, requestProject:alpha});
  const receipts = JSON.parse(answers.at(-1).prompt).deliveries;
  assert.deepEqual(receipts.map(d => d.project), [alpha.toLowerCase(), beta.toLowerCase()]);
  assert.deepEqual(receipts.map(d => d.resume_from), [a,b]);
  assert.ok(receipts.every(d => d.channel === "public" && d.continue_with === "delegate"));
  assert.ok(a && b && a !== b);
  assert.ok(receipts.every(d => d.bot_id === recipient && d.teammate === role.name));
  assert.equal(children.length, 3);
  assert.doesNotMatch(JSON.stringify(children[1]), new RegExp("verified-" + alpha + "-1"));
  assert.match(JSON.stringify(children[2]), new RegExp("verified-" + alpha + "-1"));
  assert.doesNotMatch(JSON.stringify(children[2]), new RegExp("verified-" + beta + "-2"));
  const evidence = await ask("Only report status, no further work");
  assert.deepEqual(evidence.map(d => d.excerpt), ["verified-" + alpha + "-1", "verified-" + beta + "-2", "verified-" + alpha + "-3"]);
  // A consistent triple for B must not run a revision explicitly tied
  // to a different project, even when that project never got a child.
  await ask("Continue 「" + solo + "」", beta, {
    receipt:b, quote:soloReply, assignment:"Recalculate 「" + solo + "」", reject:true,
  });
  assert.equal(children.length, 3);
  await ask("Continue", beta, {receipt:b, quote:nextA, reject:true});
  await ask("Continue", alpha, {receipt:nextA, quote:originalB, reject:true});
  await ask("This revision is for you alone");
  await ask("Only use authorized files", "Unrelated file", {reject:true});
  // No reply link. All three routing fields agree with B, but the
  // request names A. Neither omission nor inventing a source span is proof.
  await ask("Continue " + solo, beta, {receipt:b, requestProject:solo, assignment:"Rework " + solo, reject:true});
  await ask("Revise " + alpha, beta, {receipt:b, assignment:"Rework " + alpha, reject:true});
  await ask("Revise " + alpha, beta, {receipt:b, requestProject:alpha, reject:true});
  await ask("Revise " + alpha, beta, {receipt:b, requestProject:beta, reject:true});
  // Empty evidence must not silently resume B when the owner names A.
  await ask("Revise " + alpha, beta, {receipt:b, requestProject:"", assignment:"Rework " + alpha, reject:true});
  await ask("Revise " + alpha, beta, {receipt:b, quote:b, requestProject:alpha, reject:true});
  await ask("Wrong project", beta, {receipt:a,reject:true});
  await ask("Wrong receipt", alpha, {receipt:randomUUID(),reject:true});
  await ask("Copy an old label without a receipt", beta, {reject:true});
  assert.equal(children.length, 3);
  assert.equal((await client.listBots()).length, 2);
  const original = team;
  team = await client.createAutomaticTeam("Second", home.id, randomUUID());
  assert.deepEqual(await ask("Only report status here"), []);
  await ask("Wrong room", beta, {receipt:b,reject:true});
  team = original;
  const former = recipient;
  recipient = undefined;
  await ask("Independently review a silk repair", "Textiles");
  assert.notEqual(recipient, former);
  assert.equal(corrections.length, 2);
  assert.equal(corrections[0], undefined);
  assert.match(corrections[1], /role.*capabilities/);
  assert.equal(children.length, 4);
  const published = (await client.groupChat(team.id)).messages.filter(m => m.authorKind === "bot");
  assert.ok(published.every(m => m.text.trim()));
  assert.equal(published.filter(m => m.authorId === recipient).length, 1);
  await ask("Wrong Bot", alpha, {receipt:a,reject:true});
  recipient = former;
  await ask("Start separate work with a duplicate role", "New topic", {retry:true});
  assert.match(corrections.at(-1), /distinct project label/);
  assert.equal(children.length, 5);
  assert.doesNotMatch(JSON.stringify(children.at(-1)), new RegExp("verified-" + alpha));
  assert.equal((await client.listBots()).length, 3);
  // More than 32 messages have now passed since the original public delivery.
  // Recovery must work without restoring the missing reply text to the prompt.
  for (let i = 0; i < 17; i++) await ask("Just chat " + i);
  const recent = await ask("Which projects have visible delivery text?");
  assert.ok(recent.every(r => !("excerpt" in r)), "old body recovered");
  const restored = recent.find(r => r.project === beta.toLowerCase());
  assert.deepEqual(restored, {teammate:role.name, bot_id:recipient, project:beta.toLowerCase(), resume_from:b,
    channel:"public", continue_with:"delegate"});
  assert.equal(recent.filter(r => r.resume_from === b).length, 1);
  assert.ok(!recent.some(r => r.resume_from === a));
  const roster = answers.at(-1).roster;
  assert.ok(roster.includes(b), "missing verified reference after eviction");
  assert.ok(!roster.includes(a), "superseded reference");
  assert.ok(!roster.includes("verified-"), "old answer in tool description");
  await ask("Wrong project after eviction", alpha, {receipt:b, reject:true});
  // A repeated caption is plain content. It must not override a valid grant.
  const nextB = await ask("Use this caption in the earlier comparison “" + solo + "”", beta,
    {receipt:restored.resume_from, requestProject:"", assignment:"Use the caption 「" + solo + "」"});
  assert.equal(children.length, 6);
  assert.match(JSON.stringify(children.at(-1)), new RegExp("verified-" + beta + "-2"));
  assert.doesNotMatch(JSON.stringify(children.at(-1)), new RegExp("verified-" + alpha));
  const beforeCorrection = answers.length;
  await ask("Revisit " + alpha + " after the break", alpha,
    {receipt:nextA, requestProject:alpha.toLowerCase(), wrongDelivery:nextB});
  assert.equal(answers.length, beforeCorrection + 2);
  assert.equal(children.length, 7);
  assert.match(JSON.stringify(children.at(-1)), new RegExp("verified-" + alpha));
  assert.doesNotMatch(JSON.stringify(children.at(-1)), new RegExp("verified-" + beta));
  team = await client.createAutomaticTeam("Another", home.id, randomUUID());
  await ask("No public project in this team");
  assert.ok(!answers.at(-1).roster.includes(b));
  await ask("Cross-team reference", beta, {receipt:b, reject:true});
  const db = new DatabaseSync(database, {readOnly:true});
  try {
    // A queued request must not learn about replies published after its source.
    const {origin,owner} = db.prepare(`SELECT r.origin_message_id AS origin, r.owner_id AS owner
      FROM runs r JOIN messages m ON m.run_id = r.id WHERE m.id = ?`).get(b);
    const sql = { all: (text, ...params) => db.prepare(text).all(...params),
      get: (text, ...params) => db.prepare(text).get(...params) };
    // Read the persisted evidence on a freshly opened database connection.
    const quotedOrigin = id => db.prepare("SELECT id FROM messages WHERE reply_to_id = ? AND author_kind = 'user'").get(id).id;
    const matches = (quote, ref, account = owner) => matchesReplySession(sql, original.id, quotedOrigin(quote), account, ref);
    // Compare session IDs even across a restart and different delivery IDs.
    assert.ok(matches(nextA, a));
    assert.ok(matches(originalB, b));
    assert.ok(!matches(originalB, a));
    assert.ok(!matches(nextA, b));
    assert.ok(!matches(soloReply, b));
    assert.ok(!matches(nextA, a, randomUUID()));
    assert.ok(!matches(a, nextA), "future reference");
    assert.ok(!matchesReplySession(sql, team.id, quotedOrigin(nextA), owner, a));
    assert.ok(matchesReplySession(sql, original.id, origin, owner, a));
    // Check an overlapping reference on a fresh connection. Only the longer
    // label has independent evidence here, and empty evidence cannot select B.
    const named = db.prepare("SELECT id FROM messages WHERE conversation_id=? AND text=? AND author_kind='user'").get(original.id, "Revise " + alpha);
    const check = (project, reference, alternatives) => matchesReplySession(sql, original.id,
      named.id, owner, a, {project, reference, alternatives});
    assert.ok(!check("alpha", "alpha", [alpha.toLowerCase()]));
    assert.ok(!check(beta.toLowerCase(), "", [alpha.toLowerCase()]));
    assert.ok(check(alpha.toLowerCase(), alpha, ["alpha"]));
    assert.ok(check(beta.toLowerCase(), "", ["rev", "pha"]));
    const earlier = recentDeliveries(sql, original.id, origin, home.id, owner);
    assert.deepEqual(earlier.map(row => row.resume_from), [a]);
    assert.deepEqual(recentDeliveries(sql, original.id, origin, home.id, randomUUID()), []);
    assert.deepEqual(recentDeliveries(sql, original.id, origin, former, owner), []);
    const sessions = db.prepare("SELECT session_id AS id FROM project_turns ORDER BY rowid").all();
    assert.equal(sessions.length, 7);
    assert.equal(sessions[0].id, sessions[6].id);
    assert.equal(sessions[1].id, sessions[5].id);
    assert.equal(sessions[0].id, sessions[2].id);
    assert.equal(new Set(sessions.map(s => s.id)).size, 4);
  } finally { db.close(); }
});

test("only automatic transfers accept an empty optional public draft", async () => {
  const registry = new ToolRegistry([]);
  for (const automatic of [false, true]) {
    const provider = new HandoffTools({ handoffTargets: () => ({ automatic, bots:[{id:"peer", name:"Peer"}] }) });
    const offer = {kind:"scoped", provider, ...provider.definitions({groupId:"room", runId:"run"}).at(-1)};
    const args = {bot_id:"peer", instruction:"Review", summary:"Draft", artifact_ids:[], ...(automatic && {project:"Alpha"})};
    assert.ok(registry.valid(offer, args));
    assert.equal(registry.valid(offer, {...args, public_reply:""}), automatic);
    for (const value of ["   ", "\n", null, 3]) assert.ok(!registry.valid(offer, {...args, public_reply:value}));
    assert.ok(!registry.valid(offer, {...args, instruction:""}));
    assert.ok(registry.valid(offer, {...args, public_reply:"Draft"}));
    const send = async public_reply => (await provider.execute(offer, {...args, public_reply},
      {signal:new AbortController().signal})).delegation;
    if (automatic) assert.ok(!("publicReply" in await send("")));
    assert.equal((await send("Draft")).publicReply, "Draft");
  }
});

test("an empty automatic roster describes how to start work without an existing ID", () => {
  const definitions = (automatic, bots) => new HandoffTools({
    handoffTargets: () => ({ automatic, bots }),
  }).definitions({groupId:"team", runId:"home"});
  const delegate = (automatic, bots) => definitions(automatic, bots).find(t => t.definition.name === "delegate")?.definition;
  const first = delegate(true, []);
  const recipient = first.parameters.properties.bot_id;
  assert.deepEqual(recipient.enum, ["new"]);
  assert.match(recipient.description, /bot_id=new.*role/);
  assert.doesNotMatch(recipient.description, /roster: \[\]/);
  assert.match(first.description, /explicit.*teammate/);
  assert.match(first.description, /directly/);
  assert.ok(!first.description.includes("send_bot_message"));
  assert.equal(delegate(false, []), undefined);
  const peer = {id:randomUUID(), name:"Reviewer"};
  const later = delegate(true, [peer]).parameters.properties.bot_id;
  assert.deepEqual(later.enum, [peer.id, "new"]);
  assert.ok(later.description.includes(peer.id));
  const ordinary = delegate(false, [peer]).parameters.properties.bot_id;
  assert.deepEqual(ordinary.enum, [peer.id]);
  assert.doesNotMatch(ordinary.description, /bot_id=new/);
});

test("only automatic public delegation can omit file selection, and omission passes no files", async () => {
  const registry = new ToolRegistry([]);
  const id = randomUUID();
  for (const automatic of [false, true]) {
    const peer = { id:"peer", name:"Reviewer" };
    const provider = new HandoffTools({
      handoffTargets: () => ({ automatic, bots:[peer] }),
      privateBotTargets: () => [{...peer, projects:[], receipts:[]}], sendPrivateBotMessage() {}, privateBotReply() {},
    });
    const definitions = provider.definitions({groupId:"room", runId:"home"});
    const tool = name => ({kind:"scoped", provider, ...definitions.find(t => t.definition.name === name)});
    const offer = tool("delegate");
    const args = {bot_id:peer.id, instruction:"Review", summary:"Draft", ...(automatic && {project:"Alpha"})};
    assert.equal(registry.valid(offer, args), automatic);
    for (const value of [null, "", id, [id, id], ["invalid"], Array.from({length:9}, () => randomUUID())]) {
      assert.equal(registry.valid(offer, {...args, artifact_ids:value}), false);
    }
    const files = async input => (await provider.execute(offer, input, {runId:"home", signal:new AbortController().signal})).delegation.artifactIds;
    for (const list of [[], [id]]) {
      const explicit = {...args, artifact_ids:list};
      assert.ok(registry.valid(offer, explicit));
      assert.deepEqual(await files(explicit), list);
    }
    if (!automatic) continue;
    assert.deepEqual(await files(args), []);
    const send = tool("send_bot_message");
    const message = {bot_id:peer.id, project:"Alpha", message:"Review"};
    assert.ok(!registry.valid(send, message));
    assert.ok(!registry.valid(send, {...message, artifact_ids:[id]}));
    assert.ok(registry.valid(send, {...message, artifact_ids:[]}));
  }
});
