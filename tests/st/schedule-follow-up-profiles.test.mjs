import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { execFile } from "node:child_process";
import test from "node:test";
import { Store } from "../../packages/persistence/dist/store.js";
import { HyperbotClient } from "../../packages/sdk/dist/index.js";
import { openPersonalBot } from "../../examples/personal-profile.mjs";
import { openFullLocalBot } from "../../examples/full-local-profile.mjs";
import { conversationScheduleProfile, waitForScheduleApproval } from "../support/conversation-schedule.mjs";
import { writeProfile } from "../support/profiles.mjs";
import { startFakeModel, modelReply } from "../support/openai.mjs";
import { testDirectory, spawnApi, spawnWorker, start } from "../support/process.mjs";

const fullProfile = resolve("examples/full-local.profile.json");
const python = process.env.HYPERBOT_TEST_PYTHON ?? ".venv/bin/python";

/** Fake model: proposes a follow-up when asked and offered schedule_follow_up, otherwise answers plainly. */
async function scheduleModel(t, requests) {
  return startFakeModel(t, (body, res) => {
    if (!body?.messages) { res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ data: [{ id: "schedule-profile-fixture" }] })); return; }
    const input = body.messages.findLast(({ role }) => role === "user")?.content ?? "";
    const hasSchedule = !!body.tools?.some(({ function: fn }) => fn.name === "schedule_follow_up");
    const tool = body.messages.findLast(({ role }) => role === "tool");
    const options = { model: "schedule-profile-fixture", id: randomUUID() };
    requests.push({ input, hasSchedule, tool });
    if (!tool && hasSchedule && input.includes("Propose a follow-up")) {
      const startAtLocal = new Date(Date.now() + 3_600_000).toISOString().slice(0, 16);
      const proposal = { name: "Weekday reminder", instruction: "Reply with FOLLOW-UP-RESULT.", startAtLocal, timeZone: "UTC", cadence: "weekdays" };
      return modelReply(res, body, { role: "assistant", content: null, tool_calls: [{ id: randomUUID(), type: "function",
        function: { name: "schedule_follow_up", arguments: JSON.stringify(proposal) } }] }, options);
    }
    const content = input.includes("FOLLOW-UP-RESULT") && !tool ? "FOLLOW-UP-RESULT" : tool?.content ?? "No scheduled work.";
    modelReply(res, body, { role: "assistant", content }, options);
  });
}

async function diagnosticsPlugins(address, token) {
  const response = await fetch(`${address}/v1/diagnostics`, { headers: { authorization: `Bearer ${token}` } });
  assert.equal(response.status, 200);
  return (await response.json()).plugins.map(({ id }) => id);
}

const enabledTools = async (client, botId) =>
  (await client.listBotTools(botId)).filter(({ enabled }) => enabled).map(({ name }) => name).sort();

const done = (client, runId) => client.waitForRun(runId, undefined, AbortSignal.timeout(10_000));

async function launch(t, database, profile, model) {
  const token = randomUUID().replaceAll("-", "") + randomUUID().replaceAll("-", "");
  const workerToken = randomUUID();
  const worker = await spawnWorker(t, workerToken, { name: "schedule-profile-fixture", url: model.url });
  const server = await spawnApi(t, worker, { api: token, worker: workerToken }, database,
    { ...(profile !== undefined && { HYPERBOT_PROFILE: profile }), DEEPSEEK_API_KEY: "fixture-search-key",
      HYPERBOT_COMPOSIO_API_KEY: "", HYPERBOT_COMPOSIO_TOOLKITS: "", HYPERBOT_DESKTOP_IMAGE: "" });
  return { server, worker, token, client: new HyperbotClient(server.address, token) };
}

for (const [label, profile] of [["default personal", undefined], ["application", "application"], ["full-local", fullProfile]]) {
  test(`the ${label} profile registers conversation-schedules and lists schedule_follow_up`, { timeout: 40_000 }, async (t) => {
    const folder = await testDirectory(t, "hyperbot-schedule-profile-");
    const requests = [];
    const model = await scheduleModel(t, requests);
    const { server, token, client } = await launch(t, join(folder, "state.sqlite"), profile, model);
    const plugins = await diagnosticsPlugins(server.address, token);
    assert(plugins.includes("conversation-schedules"), `conversation-schedules missing: ${plugins.join(", ")}`);
    assert(plugins.includes("sqlite-conversation-schedules"));
    assert(plugins.includes("schedule-runner"));
    const { botTools } = await client.capabilities();
    assert(botTools.includes("schedule_follow_up"), `schedule_follow_up missing from capabilities: ${botTools.join(", ")}`);

    // A Bot created without an explicit enabledTools list gets schedule_follow_up by default.
    const defaultBot = await client.createBot("Default", "Reply briefly.");
    const defaultListed = (await client.listBotTools(defaultBot.id)).find(({ name }) => name === "schedule_follow_up");
    assert.equal(defaultListed?.enabled, true);

    // An explicit empty enabledTools list opts out of schedule_follow_up.
    const ungranted = await client.createBot("Ungranted", "Reply briefly.", { enabledTools: [] });
    const listed = (await client.listBotTools(ungranted.id)).find(({ name }) => name === "schedule_follow_up");
    assert.equal(listed?.enabled, false);
    const ungrantedChat = await client.createConversation(ungranted.id);
    const plain = await client.sendMessage(ungrantedChat.id, "Propose a follow-up", randomUUID());
    assert.equal((await done(client, plain.id)).state, "succeeded");
    assert.equal(requests.at(-1).hasSchedule, false, "an ungranted Bot must not be offered schedule_follow_up");

    const granted = await client.createBot("Granted", "Reply briefly.", { enabledTools: ["schedule_follow_up"] });
    const grantedChat = await client.createConversation(granted.id);
    const run = await client.sendMessage(grantedChat.id, "Propose a follow-up", randomUUID());
    const approval = await waitForScheduleApproval(client, run.id);
    assert.equal(requests.at(-1).hasSchedule, true);
    assert.deepEqual([approval.kind, approval.toolName], ["approval", "schedule_follow_up"]);
  });
}

test("profiles without schedules or local tools do not register conversation-schedules", { timeout: 40_000 }, async (t) => {
  const folder = await testDirectory(t, "hyperbot-schedule-disabled-");
  const model = await scheduleModel(t, []);
  for (const feature of ["schedules", "local-tools"]) {
    const profile = await writeProfile(folder, [], [feature]);
    const { server, token, client } = await launch(t, join(await testDirectory(t, `hyperbot-schedule-no-${feature}-`), "state.sqlite"), profile, model);
    const plugins = await diagnosticsPlugins(server.address, token);
    assert(!plugins.includes("conversation-schedules"), `${feature} disabled but conversation-schedules loaded`);
    assert(!(await client.capabilities()).botTools.includes("schedule_follow_up"));
  }
});

test("an extension that registers conversation-schedules with Bot IDs replaces the default", { timeout: 40_000 }, async (t) => {
  const folder = await testDirectory(t, "hyperbot-schedule-override-");
  const database = join(folder, "state.sqlite");
  const store = new Store(database);
  const chosen = store.createBot("Chosen", "Reply briefly.");
  const other = store.createBot("Other", "Reply briefly.", undefined, null, ["schedule_follow_up"]);
  store.close();
  const requests = [];
  const model = await scheduleModel(t, requests);
  const { server, token, client } = await launch(t, database, await conversationScheduleProfile(folder, [chosen.id]), model);
  assert.equal((await diagnosticsPlugins(server.address, token)).filter((id) => id === "conversation-schedules").length, 1);
  // The Bot-ID mode has no catalog entry, so the default's schedule_follow_up listing is gone.
  assert(!(await client.capabilities()).botTools.includes("schedule_follow_up"));
  const otherChat = await client.createConversation(other.id);
  const run = await client.sendMessage(otherChat.id, "Propose a follow-up", randomUUID());
  assert.equal((await done(client, run.id)).state, "succeeded");
  assert.equal(requests.at(-1).hasSchedule, false, "a Bot outside the extension's botIds must not be offered the tool");
  const chosenChat = await client.createConversation(chosen.id);
  const chosenRun = await client.sendMessage(chosenChat.id, "Propose a follow-up", randomUUID());
  const approval = await waitForScheduleApproval(client, chosenRun.id);
  assert.equal(requests.at(-1).hasSchedule, true, "a Bot listed in the extension's botIds keeps the tool without a grant");
  assert.equal(approval.toolName, "schedule_follow_up");
});

test("the personal launcher grants schedule_follow_up to a new Bot but keeps an existing Bot's grants", { timeout: 40_000 }, async (t) => {
  const folder = await testDirectory(t, "hyperbot-schedule-personal-");
  const database = join(folder, "state.sqlite");
  const store = new Store(database);
  const legacy = store.createBot("Legacy", "Reply briefly.", undefined, null, ["ask_user"]);
  store.close();
  const model = await scheduleModel(t, []);
  const { client } = await launch(t, database, undefined, model);
  assert.equal((await openPersonalBot(client)).id, legacy.id);
  assert.deepEqual(await enabledTools(client, legacy.id), ["ask_user"]);

  const second = await launch(t, join(await testDirectory(t, "hyperbot-schedule-personal-fresh-"), "state.sqlite"), undefined, model);
  const bot = await openPersonalBot(second.client);
  const { botTools } = await second.client.capabilities();
  assert.deepEqual(await enabledTools(second.client, bot.id), [...new Set(botTools)].sort());
});

test("a Bot schedules a weekday follow-up from chat after approval in the default profile", { timeout: 60_000 }, async (t) => {
  const folder = await testDirectory(t, "hyperbot-schedule-default-e2e-");
  const requests = [];
  const model = await scheduleModel(t, requests);
  const { client, server, worker } = await launch(t, join(folder, "state.sqlite"), undefined, model);
  const bot = await openPersonalBot(client);
  assert((await enabledTools(client, bot.id)).includes("schedule_follow_up"));
  const chat = await client.createConversation(bot.id);

  const denied = await client.sendMessage(chat.id, "Propose a follow-up to decline", randomUUID());
  const refusal = await waitForScheduleApproval(client, denied.id);
  await client.resolveAction(refusal.id, { decision: "deny" });
  assert.equal((await done(client, denied.id)).state, "succeeded");
  assert.deepEqual(await client.listSchedules(), []);

  const asked = await client.sendMessage(chat.id, "Propose a follow-up every weekday", randomUUID());
  const approval = await waitForScheduleApproval(client, asked.id);
  assert.deepEqual([approval.kind, approval.toolName], ["approval", "schedule_follow_up"]);
  assert.equal(approval.parameters.cadence, "weekdays");
  assert.deepEqual(await client.listSchedules(), [], "nothing is scheduled before approval");
  await client.resolveAction(approval.id, { decision: "approve" });
  const completed = await done(client, asked.id);
  assert.equal(completed.state, "succeeded", `${server.diagnostics()}\n${worker.diagnostics()}`);

  const schedules = await client.listSchedules();
  assert.equal(schedules.length, 1);
  const [schedule] = schedules;
  assert.deepEqual([schedule.botId, schedule.conversationId, schedule.cadence, schedule.name],
    [bot.id, chat.id, "weekdays", "Weekday reminder"]);
  assert.match(completed.output, new RegExp(schedule.id));
  // Approving again is idempotent: the receipt and schedule were committed together once.
  await client.resolveAction(approval.id, { decision: "approve" });
  assert.equal((await client.listSchedules()).length, 1);

  const occurrence = await client.runScheduleNow(schedule.id, randomUUID());
  const result = await done(client, occurrence.runId);
  assert.deepEqual([result.state, result.output], ["succeeded", "FOLLOW-UP-RESULT"]);
  assert.equal(requests.at(-1).hasSchedule, false, "a follow-up run must not schedule another one");
  assert((await client.conversationChat(chat.id)).messages.some(({ runId, text }) => runId === occurrence.runId && text === "FOLLOW-UP-RESULT"));
});

test("pnpm full grants schedule_follow_up and lets the launcher Bot schedule from chat", { timeout: 120_000 }, async (t) => {
  const directory = await testDirectory(t, "hyperbot-schedule-full-");
  const requests = [];
  const model = await scheduleModel(t, requests);
  if (!existsSync("apps/chat/dist/main.js")) {
    await promisify(execFile)(process.execPath, ["node_modules/typescript/bin/tsc", "-b", "apps/chat", "--force"], { timeout: 120_000 });
  }
  await start(t, process.execPath, "examples/full-local-server.mjs", {
    HYPERBOT_FULL_DIR: directory, HYPERBOT_PERSONAL_DIR: directory, HYPERBOT_PROFILE: "",
    HYPERBOT_MODEL: "schedule-profile-fixture", HYPERBOT_MODEL_URL: model.url, HYPERBOT_MODEL_KEY: "fixture",
    HYPERBOT_CHAT_PORT: "0", HYPERBOT_API_URL: "", HYPERBOT_API_TOKEN: "", HYPERBOT_CHAT_CREDENTIAL: "",
    HYPERBOT_CHAT_ACCESS_KEY: "", HYPERBOT_BOT_ID: "", HYPERBOT_COMPOSIO_API_KEY: "", HYPERBOT_COMPOSIO_TOOLKITS: "",
    HYPERBOT_DESKTOP_IMAGE: "", DEEPSEEK_API_KEY: "fixture-search-key", HYPERBOT_PYTHON: python,
  }, "Hyperbot full local ready at ");
  const session = JSON.parse(await readFile(join(directory, "session.json"), "utf8"));
  const client = new HyperbotClient(session.baseUrl, session.token);
  assert((await diagnosticsPlugins(session.baseUrl, session.token)).includes("conversation-schedules"));
  assert((await client.capabilities()).botTools.includes("schedule_follow_up"));
  assert((await enabledTools(client, session.botId)).includes("schedule_follow_up"));
  assert.equal((await openFullLocalBot(client)).id, session.botId);

  const asked = await client.sendMessage(session.conversationId, "Propose a follow-up every weekday", randomUUID());
  const approval = await waitForScheduleApproval(client, asked.id);
  assert.deepEqual([approval.kind, approval.toolName], ["approval", "schedule_follow_up"]);
  await client.resolveAction(approval.id, { decision: "approve" });
  assert.equal((await done(client, asked.id)).state, "succeeded");
  const [schedule] = await client.listSchedules();
  assert.deepEqual([schedule.botId, schedule.conversationId, schedule.cadence], [session.botId, session.conversationId, "weekdays"]);
  const occurrence = await client.runScheduleNow(schedule.id, randomUUID());
  assert.equal((await done(client, occurrence.runId)).output, "FOLLOW-UP-RESULT");
  assert((await client.conversationChat(session.conversationId)).messages
    .some(({ runId, text }) => runId === occurrence.runId && text === "FOLLOW-UP-RESULT"));
});
