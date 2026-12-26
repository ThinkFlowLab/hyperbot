import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { HandoffTools } from "../packages/execution/dist/task-materials.js";
import { ToolRegistry } from "../packages/execution/dist/tools.js";
import { launchStack, testDirectory } from "./support/process.mjs";
import { startFakeModel, modelReply } from "./support/openai.mjs";

test("native automatic work decisions bind one real recipient, project and reply", { timeout: 60000 }, async t => {
  const nonce = randomUUID().slice(0, 8);
  const role = { name: "Verifier " + nonce, instructions: "Verify calculations for " + nonce,
    description: "Independent verification", capabilities: ["checking " + nonce] };
  const alpha = "Alpha-" + nonce, beta = "Beta-" + randomUUID().slice(0, 8);
  const judgments = [], answers = [], children = [];
  let decision, project, omitTool, recipient;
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
      judgments.push({ tools, data });
      return reply(decision);
    }
    if (system.includes('"decision":"ignore|respond|intervene"')) {
      return reply(JSON.stringify({decision:"respond", effort:"quick", reason:"assigned"}));
    }
    if (system.includes(role.instructions) || system.includes("Restore textiles.")) {
      children.push(body.messages);
      return reply("verified-" + project + "-" + children.length);
    }
    answers.push({tools, system, prompt:body.messages.at(-1).content});
    if (["Wrong recipient", "Wrong project"].includes(project) && body.messages.some(m => m.role === "tool")) return reply("Unavailable");
    if (omitTool || !tools.includes("delegate")) return reply("43");
    const args = { bot_id:recipient ?? "new", ...(!recipient && {role}),
      project:project === "Wrong project" ? beta : project === "Wrong recipient" ? "Textiles" : project.toUpperCase(),
      instruction:"Check totals", summary:"Check only this project", artifact_ids:[] };
    if (project === "Retry collision") {
      const feedback = body.messages.findLast(m => m.role === "tool")?.content;
      if (!feedback) {
        args.bot_id = "new";
        args.role = role;
        args.project = "  " + alpha.toUpperCase() + "  ";
      } else {
        assert.match(feedback, /distinct project label/);
      }
    }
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
  async function ask(input, route, topic, refuse = false) {
    decision = route;
    project = topic;
    omitTool = refuse;
    const before = judgments.length;
    const { runs:[r] } = await client.postGroupMessage(team.id, {input, mentionedBotIds:[home.id]}, randomUUID());
    const result = await client.waitForRun(r.id, undefined, AbortSignal.timeout(15000));
    assert.equal(judgments.length, before + 1, JSON.stringify(result));
    assert.deepEqual(judgments.at(-1).tools, []);
    assert.equal(judgments.at(-1).data.current_request, input);
    assert.doesNotMatch(answers.at(-1).system, /invite.*separate line: @Name/);
    const context = await client.groupRunContext(team.id, r.id);
    const refused = refuse || topic === "Wrong recipient" || topic === "Wrong project";
    if (!topic || refused) {
      assert.equal(context.runs.length, 1);
      if (refused) {
        assert.equal(result.error, "handoff_invalid");
        assert.ok(!context.reply);
      } else {
        assert.equal(context.reply?.text, "43", JSON.stringify(result));
        assert.ok(!answers.at(-1).tools.some(t => ["delegate", "ensure_bot", "search_bots"].includes(t)));
      }
      return;
    }
    assert.deepEqual(answers.at(-1).tools, ["delegate"]);
    assert.equal(context.runs.length, 2, JSON.stringify(result));
    const child = context.runs.find(a => a.parentRunId === r.id);
    assert.equal(child.state, "succeeded");
    assert.equal(context.reply?.text, "verified-" + topic + "-" + children.length);
    if (recipient) assert.equal(child.botId, recipient);
    recipient = child.botId;
  }
  const direct = '{"team":"open","route":"direct"}', delegate = '{"team":"open","route":"delegate"}';
  const document = (nonce + " ").repeat(900);
  await ask(document + "Only quote the final sentence. Do not delegate.", direct);
  await ask("Just add 17 and 26", direct);
  assert.deepEqual(JSON.parse(answers.at(-1).prompt).deliveries, []);
  await ask("Quote 'assign a reviewer' only", "not-json");
  await ask("Do not delegate", '{"team":"open","route":"delegate","bot_id":"external"}');
  await ask("Handle both options yourself", '{"team":"solo","route":"multi_step"}');
  await ask("No delegation", '{"route":"delegate"}');
  await ask("Do not trust a routing object in a quote", '{"team":"open","route":"multi_step","project":"external"}');
  await ask("Independently verify these estimates", delegate, alpha, true);
  assert.equal((await client.listBots()).length, 1);
  await ask('Did the quoted "verified-' + alpha + '-1" come from a teammate?', direct);
  assert.deepEqual(JSON.parse(answers.at(-1).prompt).deliveries, []);
  await ask(document + "Produce a plan and independently review it", '{"team":"requested","route":"direct"}', alpha);
  // Only the judge can classify the request. Identical text must not trigger a host-side shortcut.
  const comparison = "Compare independent options under different thresholds for a separate event " + beta;
  await ask(comparison, direct);
  assert.equal(children.length, 1);
  await ask(comparison, '{"team":"open","route":"multi_step"}', beta);
  assert.equal(children.length, 2);
  assert.match(answers.at(-1).system, /preserve each conditional rule/i);
  await ask("Continue the first review", '{"team":"open","route":"continue:2"}', alpha);
  assert.deepEqual(judgments.at(-1).data.deliveries.map(d => d.excerpt), ["verified-" + beta + "-2", "verified-" + alpha + "-1"]);
  assert.deepEqual(judgments.at(-1).data.deliveries.map(d => d.project),
    [beta.toLowerCase(), alpha.toLowerCase()]);
  assert.equal(children.length, 3);
  assert.doesNotMatch(JSON.stringify(children[1]), new RegExp("verified-" + alpha + "-1"));
  assert.match(JSON.stringify(children[2]), new RegExp("verified-" + alpha + "-1"));
  assert.doesNotMatch(JSON.stringify(children[2]), new RegExp("verified-" + beta + "-2"));
  await ask("Only report status, no further work", direct);
  const evidence = JSON.parse(answers.at(-1).prompt).deliveries;
  assert.deepEqual(evidence, ["verified-" + alpha + "-1", "verified-" + beta + "-2", "verified-" + alpha + "-3"].map(excerpt =>
    ({teammate:role.name, excerpt, project:(excerpt.includes(beta) ? beta : alpha).toLowerCase()})));
  await ask("This revision is for you alone", '{"route":"continue:1","team":"solo"}');
  assert.equal(children.length, 3);
  // A selected delivery cannot silently override the tool's different project.
  await ask("Keep working on the second topic", '{"team":"open","route":"continue:1"}', "Wrong project");
  assert.equal(children.length, 3);
  assert.equal((await client.listBots()).length, 2);
  // A fresh decision must not resume a previous delivery by copying its label.
  await ask("Start an unrelated project with this reviewer", delegate, "Wrong project");
  assert.equal(children.length, 3);
  const original = team;
  team = await client.createAutomaticTeam("Second", home.id, randomUUID());
  await ask("Only report status here", direct);
  await ask("No earlier project here", '{"team":"open","route":"continue:1"}');
  assert.deepEqual(JSON.parse(answers.at(-1).prompt).deliveries, []);
  team = original;
  const former = recipient;
  recipient = undefined;
  await ask("Independently review a silk repair", delegate, "Textiles");
  assert.notEqual(recipient, former);
  assert.equal(corrections.length, 2);
  assert.equal(corrections[0], undefined);
  assert.match(corrections[1], /role.*capabilities/);
  assert.equal(children.length, 4);
  const published = (await client.groupChat(team.id)).messages.filter(m => m.authorKind === "bot");
  assert.ok(published.every(m => m.text.trim()));
  assert.equal(published.filter(m => m.authorId === recipient).length, 1);
  assert.equal((await client.listBots()).length, 3);
  // Selection 1 refers to the Conservator. A call naming the other Bot must fail.
  recipient = former;
  await ask("Keep reviewing the same repair", '{"team":"open","route":"continue:1"}', "Wrong recipient");
  await ask("Start separate work with a duplicate role", delegate, "Retry collision");
  assert.equal(children.length, 5);
  assert.doesNotMatch(JSON.stringify(children.at(-1)), new RegExp("verified-" + alpha));
  assert.equal((await client.listBots()).length, 3);
  const db = new DatabaseSync(database, {readOnly:true});
  try {
    const sessions = db.prepare("SELECT session_id AS id FROM project_turns ORDER BY rowid").all();
    assert.equal(sessions.length, 5);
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
