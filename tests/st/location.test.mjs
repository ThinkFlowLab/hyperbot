import assert from "node:assert/strict";
import test from "node:test";
import { locationPlugin } from "../../packages/execution/dist/location.js";

test("location checks current grants on execution and excludes groups and external triggers", async () => {
  let provider, saved = { source: "manual", place: "Lisbon" };
  const scope = { botId: "bot", userId: "owner", conversationId: "chat", appId: "local", runId: "run" };
  const store = { ownsBot: (_, user) => user === "owner", isTeamDraft: () => false,
    access: { isHuman: () => true }, toolScope: () => scope,
    location: (_, app, bot) => app === "local" && bot === "bot" ? saved : null };
  locationPlugin.activate({ require: () => store, contribute: (_, value) => { provider = value; } });
  for (const patch of [{ groupId: "room" }, { triggerSource: "webhook" }, { userId: "peer" },
    { botId: "other" }, { appId: "other" }, { hostExecution: {} }]) {
    assert.deepEqual(provider.definitions({ ...scope, ...patch }), []);
  }
  assert.equal(provider.definitions({ ...scope, triggerSource: "schedule", conversationId: null }).length, 1);
  const [offer] = provider.definitions(scope);
  const read = async () => JSON.parse((await provider.execute(offer, {}, { runId: "run", signal: AbortSignal.timeout(1000) })).content);
  assert.deepEqual(await read(), saved);
  saved = null;
  assert.deepEqual(await read(), { status: "unavailable" });
  assert.deepEqual(provider.definitions(scope), []);
});

test("the native Worker can request the granted location and loses discovery after revocation", { timeout: 30000 }, async t => {
  const { launchStack } = await import("../support/process.mjs");
  const { modelReply, startFakeModel } = await import("../support/openai.mjs");
  const { randomUUID } = await import("node:crypto");
  const model = await startFakeModel(t, (body, response) => {
    const name = "get_user_location";
    const offered = body.tools?.some(tool => tool.function?.name === name);
    const result = body.messages.find(message => message.role === "tool" && message.content.includes("Lisbon"));
    modelReply(response, body, offered && !result ? {
      role: "assistant", content: null, tool_calls: [{ id: randomUUID(), type: "function", function: { name, arguments: "{}" } }],
    } : { role: "assistant", content: result ? "Lisbon" : "No location" }, { id: randomUUID(), model: "fixture" });
  });
  const { client } = await launchStack(t, {
    database: ":memory:", profile: "personal", model: { name: "fixture", url: model.url, key: "fixture" },
  });
  const bot = await client.createBot("Guide", "Help with local questions.");
  async function ask() {
    const chat = await client.createConversation(bot.id);
    const run = await client.sendMessage(chat.id, "Where should I check the weather?", randomUUID());
    return (await client.waitForRun(run.id, undefined, t.signal)).output;
  }
  assert.equal(await ask(), "No location");
  await client.setBotLocation(bot.id, { source: "manual", place: "Lisbon" });
  assert.equal(await ask(), "Lisbon");
  await client.setBotLocation(bot.id, null);
  assert.equal(await ask(), "No location");
});
