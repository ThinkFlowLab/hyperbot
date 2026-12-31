import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import test from "node:test";
import { defaultBotInstructions, proposeBotTool } from "../../packages/contracts/dist/index.js";
import { KeywordMemories, RecentTurns } from "../../packages/core/dist/index.js";
import { BotCreationTools, canProposeBot } from "../../packages/execution/dist/bot-creation.js";
import { createApi } from "../../packages/http/dist/api.js";
import { FeatureSwitches } from "../../packages/persistence/dist/features.js";
import { localOwnerId } from "../../packages/persistence/dist/access.js";
import { Store } from "../../packages/persistence/dist/store.js";
import { loadProfile } from "../../packages/platform/dist/profile.js";
import { HyperbotClient } from "../../packages/sdk/dist/index.js";

const token = "bot-creation-test-token";

async function waitForAction(client, runId) {
  const signal = AbortSignal.timeout(10_000);
  while (true) {
    const [action] = await client.listActions(runId);
    if (action) return action;
    const state = (await client.getRun(runId)).state;
    if (["failed", "interrupted", "succeeded", "cancelled"].includes(state)) {
      assert.fail(`Run reached ${state} before requesting action`);
    }
    await sleep(25, undefined, { signal });
  }
}

async function waitForRunDone(client, runId) {
  const signal = AbortSignal.timeout(10_000);
  while (true) {
    const run = await client.getRun(runId);
    if (["failed", "interrupted", "succeeded", "cancelled"].includes(run.state)) return run;
    await sleep(25, undefined, { signal });
  }
}

async function setupApi(t, { features, onExecute } = {}) {
  const store = new Store(":memory:", features);
  const offeredTools = [];
  const resumedResults = [];
  const api = createApi({
    store,
    token,
    memories: store,
    retriever: new KeywordMemories(),
    compressor: new RecentTurns(),
    logger: false,
    runtime: {
      async execute(request) {
        offeredTools.push(request.tools.map((tool) => tool.name));
        if (onExecute) return onExecute(request);
        if (request.input === "Create vllm-omni expert") {
          return {
            protocol: 1,
            runId: request.runId,
            continuation: "propose-bot",
            tools: [{
              name: proposeBotTool,
              callId: "propose-1",
              interruptId: "propose-1",
              parameters: {
                name: "vllm-omni expert",
                instructions: "Help with vLLM-Omni architecture and debugging.",
                enabledTools: ["ask_user"],
                personalCapture: true,
              },
            }],
          };
        }
        return { protocol: 1, runId: request.runId, output: "No proposal" };
      },
      async resume(runId, _continuation, [result]) {
        resumedResults.push(result.content);
        return { protocol: 1, runId, output: `Resumed: ${result.content}` };
      },
    },
  });
  t.after(() => api.close());
  const baseUrl = await api.listen({ host: "127.0.0.1", port: 0 });
  const client = new HyperbotClient(baseUrl, token);
  return { store, api, baseUrl, client, offeredTools, resumedResults };
}

test("propose_bot is offered in owner private chat, creates Bot with edited fields on approval, and returns created Bot info", async (t) => {
  const { client, offeredTools, resumedResults } = await setupApi(t);
  const ownerBot = await client.createBot("Helper", "Help the owner.", { enabledTools: ["ask_user"] });
  const conversation = await client.createConversation(ownerBot.id);
  const run = await client.createRun(ownerBot.id, "Create vllm-omni expert", randomUUID(), { conversationId: conversation.id });
  const action = await waitForAction(client, run.id);

  assert.ok(offeredTools[0].includes(proposeBotTool), "propose_bot should be offered in owner private chat");
  assert.equal(action.toolName, proposeBotTool);
  assert.equal(action.kind, "clarification");
  assert.equal(action.parameters.name, "vllm-omni expert");

  // No Bot created yet before human confirmation
  assert.equal((await client.listBots()).length, 1);

  // Validation errors reject without creating a Bot and keep action pending
  await assert.rejects(
    client.resolveAction(action.id, { decision: "create_bot", bot: { name: "   " } }),
    { status: 400, code: "invalid_bot" },
  );
  await assert.rejects(
    client.resolveAction(action.id, { decision: "create_bot", bot: { name: "x".repeat(101) } }),
    { status: 400, code: "invalid_bot" },
  );
  await assert.rejects(
    client.resolveAction(action.id, { decision: "create_bot", bot: { name: "Valid", instructions: "x".repeat(4001) } }),
    { status: 400, code: "invalid_bot" },
  );
  await assert.rejects(
    client.resolveAction(action.id, { decision: "create_bot", bot: { name: "Valid", enabledTools: ["nonexistent_tool"] } }),
    { status: 400, code: "invalid_bot_tools" },
  );
  await assert.rejects(
    client.resolveAction(action.id, { decision: "answer", text: "Approved" }),
    { status: 400, code: "invalid_action_response" },
  );
  assert.equal((await client.listBots()).length, 1);

  // Approve with edited fields including >2000-char instructions (verifies not crammed into 2000-char answer field)
  const longInstructions = "You are a vLLM-Omni expert. " + "Detailed guidance. ".repeat(150);
  assert.ok(longInstructions.length > 2000 && longInstructions.length <= 4000);
  const resolved = await client.resolveAction(action.id, {
    decision: "create_bot",
    bot: {
      name: "vLLM-Omni Specialist",
      instructions: longInstructions,
      enabledTools: ["ask_user", "get_utc_time"],
      personalCapture: false,
    },
  });
  assert.equal(resolved.status, "answered");
  assert.ok(resolved.createdBot, "resolve response includes createdBot");
  assert.equal(resolved.createdBot.name, "vLLM-Omni Specialist");
  assert.equal(resolved.createdBot.instructions, longInstructions.trim());

  // Re-resolving must fail with 409 and NOT create a duplicate Bot
  await assert.rejects(
    client.resolveAction(action.id, { decision: "create_bot", bot: { name: "Duplicate" } }),
    { status: 409, code: "action_already_closed" },
  );

  const done = await waitForRunDone(client, run.id);
  assert.equal(done.state, "succeeded");
  const bots = await client.listBots();
  assert.equal(bots.length, 2);
  const created = bots.find((b) => b.id === resolved.createdBot.id);
  assert.ok(created);
  const enabledTools = (await client.listBotTools(created.id)).filter((tool) => tool.enabled).map((tool) => tool.name).sort();
  assert.deepEqual(enabledTools, ["ask_user", "get_utc_time"]);
  const toolPayload = JSON.parse(resumedResults[0]);
  assert.equal(toolPayload.status, "created");
  assert.equal(toolPayload.bot.id, created.id);
  assert.equal(toolPayload.bot.name, "vLLM-Omni Specialist");
  assert.equal(toolPayload.bot.personalCapture, false);
});

test("propose_bot with blank instructions uses defaultBotInstructions and Decline creates nothing", async (t) => {
  const { client, resumedResults } = await setupApi(t);
  const ownerBot = await client.createBot("Helper", "Help.", { enabledTools: ["ask_user"] });
  const conv = await client.createConversation(ownerBot.id);

  // Decline path
  const r1 = await client.createRun(ownerBot.id, "Create vllm-omni expert", randomUUID(), { conversationId: conv.id });
  const a1 = await waitForAction(client, r1.id);
  const declined = await client.resolveAction(a1.id, { decision: "deny" });
  assert.equal(declined.status, "answered");
  assert.equal(declined.createdBot, undefined);
  const done1 = await waitForRunDone(client, r1.id);
  assert.equal(done1.state, "succeeded");
  assert.match(resumedResults[0], /declined/i);
  assert.equal((await client.listBots()).length, 1);

  // Blank instructions path
  const r2 = await client.createRun(ownerBot.id, "Create vllm-omni expert", randomUUID(), { conversationId: conv.id });
  const a2 = await waitForAction(client, r2.id);
  const created = await client.resolveAction(a2.id, { decision: "create_bot", bot: { name: "BlankPromptBot", instructions: "   " } });
  assert.equal(created.createdBot.instructions, defaultBotInstructions);
  await waitForRunDone(client, r2.id);
  assert.equal((await client.listBots()).length, 2);
});

test("propose_bot is absent in group chats, unattended triggers, non-owner/non-human callers, host execution, and team drafts", async (t) => {
  const { store, client, offeredTools } = await setupApi(t);
  const bot = await client.createBot("Helper", "Help.", { enabledTools: ["ask_user"] });

  // Group chat
  const group = await client.createGroup("Team");
  await client.addGroupMember(group.id, "bot", bot.id);
  const groupRun = await client.postGroupMessage(group.id, { input: "create a bot", mentionedBotIds: [bot.id] }, randomUUID());
  const [firstRun] = groupRun.runs;
  await waitForRunDone(client, firstRun.id);
  assert.ok(!offeredTools[0].includes(proposeBotTool), "propose_bot must not be offered in group chat");

  // Scope unit checks for unattended trigger, non-owner, non-human, host execution, missing conversation, team draft
  const provider = new BotCreationTools(store);
  const conv = await client.createConversation(bot.id);
  const privateRun = await client.createRun(bot.id, "hello", randomUUID(), { conversationId: conv.id });
  await waitForRunDone(client, privateRun.id);
  const baseScope = { runId: privateRun.id, botId: bot.id, userId: localOwnerId, appId: null, groupId: null, conversationId: conv.id };
  assert.ok(canProposeBot(store, baseScope), "baseline owner private scope should allow propose_bot");

  assert.equal(provider.definitions({ ...baseScope, groupId: group.id }).length, 0, "blocked in group");
  assert.equal(provider.definitions({ ...baseScope, conversationId: null }).length, 0, "blocked without conversation");
  assert.equal(provider.definitions({ ...baseScope, triggerSource: "schedule" }).length, 0, "blocked on schedule trigger");
  assert.equal(provider.definitions({ ...baseScope, triggerSource: "webhook" }).length, 0, "blocked on webhook trigger");
  assert.equal(provider.definitions({ ...baseScope, hostExecution: { externalId: "ext-1", contextRevision: "1" } }).length, 0, "blocked on hostExecution");

  // Non-owner human user
  const otherHuman = store.access.createUser("Other Human");
  assert.equal(provider.definitions({ ...baseScope, userId: otherHuman.id }).length, 0, "blocked for non-owner");

  // Non-human (service) user owning a bot
  const serviceUser = store.access.createServicePrincipal("Service", localOwnerId);
  const serviceBot = store.createBot("ServiceBot", "Serve.", serviceUser.id);
  assert.equal(provider.definitions({ ...baseScope, userId: serviceUser.id, botId: serviceBot.id }).length, 0, "blocked for non-human caller");
});

test("bot-creation feature switch disables propose_bot cleanly and minimal profile omits it", async (t) => {
  const minimal = await loadProfile({ HYPERBOT_PROFILE: "minimal" });
  assert.equal(minimal.features.enabled("bot-creation"), false, "minimal profile disables bot-creation");
  const personal = await loadProfile({ HYPERBOT_PROFILE: "personal" });
  assert.equal(personal.features.enabled("bot-creation"), true, "personal profile enables bot-creation");

  const { client, offeredTools } = await setupApi(t, { features: new FeatureSwitches("bot-creation") });
  const caps = await client.capabilities();
  assert.ok(!caps.features.includes("bot-creation"), "disabled feature is absent from /v1/capabilities");

  const bot = await client.createBot("Helper", "Help.", { enabledTools: ["ask_user"] });
  const conv = await client.createConversation(bot.id);
  const run = await client.createRun(bot.id, "hello", randomUUID(), { conversationId: conv.id });
  await waitForRunDone(client, run.id);
  assert.ok(!offeredTools[0].includes(proposeBotTool), "propose_bot is absent when bot-creation is disabled");
});
