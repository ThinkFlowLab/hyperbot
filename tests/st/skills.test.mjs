import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { WorkerRuntime } from "../../packages/agent-core/dist/index.js";
import { HyperbotClient } from "../../packages/sdk/dist/index.js";
import { startFakeModel, modelReply } from "../support/openai.mjs";
import { spawnApi, spawnWorker, stop } from "../support/process.mjs";
import { skillFixture } from "../support/skills.mjs";

test("native Skills reach authorized PersistentAgent runs and stay outside other Bot or group contexts", { timeout: 45_000 }, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "hyperbot-skills-"));
  const marker = `FORMAT-${randomBytes(6).toString("hex")}`;
  const { allowed, other, database, profile } = await skillFixture(directory, marker, 11);
  const token = randomBytes(32).toString("hex");
  const workerToken = randomBytes(32).toString("hex");
  const seen = [];
  const model = await startFakeModel(t, (body, response) => {
    const skill = body.tools?.find(({ function: tool }) => tool.name === "read_skill");
    const reply = body.messages.findLast(({ role }) => role === "tool");
    seen.push({ skill, body, reply });
    let message = { role: "assistant", content: "Unavailable." };
    if (reply?.content.includes(marker)) {
      message.content = marker;
    } else if (skill && !reply) {
      message = { role: "assistant", content: null, tool_calls: [{
        id: "read-report-skill", type: "function", function: { name: "read_skill", arguments: '{"name":"status-report"}' },
      }] };
    } else if (skill && reply?.content.includes("references/format.txt")) {
      message = { role: "assistant", content: null, tool_calls: [{
        id: "read-report-format", type: "function", function: { name: "read_skill",
          arguments: '{"name":"status-report","path":"references/format.txt"}' },
      }] };
    }
    modelReply(response, body, message, { id: randomUUID(), model: "test-skills" });
  });
  let worker, server;
  t.after(async () => {
    if (server) await stop(server.child);
    if (worker) await stop(worker.child);
    await rm(directory, { recursive: true, force: true });
  });
  worker = await spawnWorker(t, workerToken, { name: "test-skills", url: model.url, key: "loopback-fixture" });
  const runtime = new WorkerRuntime(new URL(worker.address), workerToken);
  const hits = await runtime.discoverSkills("report-987", Array.from({ length: 1000 }, (_, i) =>
    ({ name: `report-${i}`, description: `Prepare document ${i}` })), AbortSignal.timeout(8_000));
  assert.equal(hits[0], "report-987");
  assert(hits.length <= 5);
  await assert.rejects(runtime.loadSkill("not-status-report", "---\nname: status-report\ndescription: Report\n---\nScope.", AbortSignal.timeout(5_000)));
  await assert.rejects(runtime.loadSkill("status-report", "---\nname: status-report\ndescription: Report\n---\nScope.", AbortSignal.timeout(5_000),
    [{ path: "references/../outside", content: "Out of scope" }]));
  await assert.rejects(runtime.loadSkill("status-report", "---\nname: status-report\ndescription: Report\n---\nScope.", AbortSignal.timeout(5_000),
    [{ path: "references/Guide.txt", content: "First" }, { path: "references/guide.txt", content: "Second" }]));
  const launch = () => spawnApi(t, worker, { api: token, worker: workerToken }, database, { HYPERBOT_PROFILE: profile });
  server = await launch();
  const client = new HyperbotClient(server.address, token);
  const wait = (id) => client.waitForRun(id, undefined, AbortSignal.timeout(15_000));
  const conversation = await client.createConversation(allowed.id);
  const target = { conversationId: conversation.id };
  const catalog = await client.listBotSkills(allowed.id, target);
  assert.equal(catalog.length, 1);
  assert.deepEqual(Object.keys(catalog[0]).sort(), ["description", "name", "revision"]);
  assert.equal(catalog[0].name, "status-report");
  assert.match(catalog[0].description, /single required output/);
  assert.match(catalog[0].revision, /^[a-f0-9]{64}$/);
  assert.deepEqual(await client.listBotSkills(allowed.id, target), catalog);
  await assert.rejects(client.listBotSkills(other.id, target), /skill_target_not_found/);
  await assert.rejects(client.listBotSkills(allowed.id, {}), /invalid_skill_target/);
  await assert.rejects(client.listBotSkills(allowed.id, { ...target, groupId: "other" }), /invalid_skill_target/);
  assert.equal(seen.length, 0);
  const before = seen.length;
  const granted = await wait((await client.sendMessage(conversation.id, "Give me a status report.", randomUUID())).id);
  assert.equal(granted.state, "succeeded", granted.error);
  assert.equal(granted.output?.trim(), marker);
  assert(!JSON.stringify(seen[before].body).includes(marker), "skill content stays out of the initial model request");
  assert.deepEqual(seen[before].skill.function.parameters.properties.name.enum, ["status-report"]);
  assert(seen[before].skill.function.parameters.properties.path);
  const guidance = seen[before].skill.function.description;
  assert.match(guidance, /only when the user requests the matching workflow/i);
  assert.match(guidance, /explicitly invokes \/name/i);
  assert.match(guidance, /skip .*informational questions/i);
  const root = seen.slice(before).find(({ reply }) => reply?.content.includes("Read an attached Skill resource"));
  assert(root?.reply.content.includes("references/format.txt"));
  assert(root.reply.content.includes("references/part-11.txt"));
  assert(!root.reply.content.includes(marker));
  assert(seen.slice(before).some(({ reply }) => reply?.content.includes(marker)));

  const accessCheck = seen.length;
  const ungranted = await wait((await client.createRun(other.id, "Give me a status report.", randomUUID())).id);
  assert.equal(ungranted.output?.trim(), "Unavailable.");
  const group = await client.createGroup("Reports room");
  await client.addGroupMember(group.id, "bot", allowed.id);
  assert.deepEqual(await client.listBotSkills(allowed.id, { groupId: group.id }), []);
  const dispatched = await client.postGroupMessage(group.id, { input: "Give me a status report.", mentionedBotIds: [allowed.id] }, randomUUID());
  assert.equal(dispatched.runs.length, 1);
  assert.equal((await wait(dispatched.runs[0].id)).output?.trim(), "Unavailable.");
  assert(seen.slice(accessCheck).every(({ skill, body }) => !skill && !JSON.stringify(body).includes(marker)));
  await client.removeGroupMember(group.id, "bot", allowed.id);
  await assert.rejects(client.listBotSkills(allowed.id, { groupId: group.id }), /skill_target_not_found/);
  await stop(server.child);
});
