import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import test from "node:test";
import { launchStack, testDirectory } from "./support/process.mjs";
import { startFakeModel, modelReply } from "./support/openai.mjs";

test("native automatic work decisions bind one real recipient, project and reply", { timeout: 60000 }, async t => {
  const role = { name: "Verifier", instructions: "Verify calculations.", description: "Independent verification", capabilities: ["checking"] };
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
    if (system.includes("Decide whether this turn needs an independent teammate")) {
      judgments.push({ tools, data:JSON.parse(body.messages.at(-1).content) });
      return reply(decision);
    }
    if (system.includes('"decision":"ignore|respond|intervene"')) {
      return reply(JSON.stringify({decision:"respond", effort:"quick", reason:"assigned"}));
    }
    if (system.includes("Verify calculations.") || system.includes("Restore textiles.")) {
      children.push(body.messages);
      return reply("verified-" + project + "-" + children.length);
    }
    answers.push({tools, system, prompt:body.messages.at(-1).content});
    if (omitTool || !tools.includes("delegate")) return reply("43");
    const args = { bot_id:recipient ?? "new", ...(!recipient && {role}), project,
      instruction:"Check totals", summary:"Check only this project", artifact_ids:[] };
    if (project === "Textiles") {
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
  const {client} = await launchStack(t, { model:{name,url:model.url}, profile:"application",
    database:join(await testDirectory(t, "routing-"), "test.sqlite") });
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
    if (!topic || refuse) {
      assert.equal(context.runs.length, 1);
      if (refuse) {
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
  const direct = '{"route":"direct"}', delegate = '{"route":"delegate"}';
  await ask("Just add 17 and 26", direct);
  assert.deepEqual(JSON.parse(answers.at(-1).prompt).verified_team_deliveries, []);
  await ask("Quote 'assign a reviewer' only", "not-json");
  await ask("Do not delegate", '{"route":"delegate","bot_id":"external"}');
  await ask("Independently verify these estimates", delegate, "Alpha", true);
  assert.equal((await client.listBots()).length, 1);
  await ask('Did the quoted "verified-Alpha-1" come from a teammate?', direct);
  assert.deepEqual(JSON.parse(answers.at(-1).prompt).verified_team_deliveries, []);
  await ask("Produce a plan and independently review it", delegate, "Alpha");
  await ask("Audit the totals for a separate event", delegate, "Beta");
  await ask("Continue the first review", delegate, "Alpha");
  assert.equal(children.length, 3);
  assert.doesNotMatch(JSON.stringify(children[1]), /verified-Alpha-1/);
  assert.match(JSON.stringify(children[2]), /verified-Alpha-1/);
  assert.doesNotMatch(JSON.stringify(children[2]), /verified-Beta-2/);
  await ask("Only report status, no further work", direct);
  const evidence = JSON.parse(answers.at(-1).prompt).verified_team_deliveries;
  assert.deepEqual(evidence, ["verified-Alpha-1", "verified-Beta-2", "verified-Alpha-3"].map(excerpt =>
    ({teammate:role.name, excerpt})));
  assert.equal((await client.listBots()).length, 2);
  const original = team;
  team = await client.createAutomaticTeam("Second", home.id, randomUUID());
  await ask("Only report status here", direct);
  assert.deepEqual(JSON.parse(answers.at(-1).prompt).verified_team_deliveries, []);
  team = original;
  const former = recipient;
  recipient = undefined;
  await ask("Independently review a silk repair", delegate, "Textiles");
  assert.notEqual(recipient, former);
  assert.equal(corrections.length, 2);
  assert.equal(corrections[0], undefined);
  assert.match(corrections[1], /role.*capabilities/);
  assert.equal(children.length, 4);
  assert.equal((await client.listBots()).length, 3);
});
