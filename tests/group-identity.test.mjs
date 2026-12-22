import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { HyperbotClient } from "../packages/sdk/dist/index.js";
import { answer, nativeProduct } from "../apps/chat/test/advanced-product-native-fixture.mjs";

test("native groups keep the addressed Bot identity and never summarize teammates as self", { timeout: 45000 }, async t => {
  const calls = [];
  const { client, address } = await nativeProduct(t, body => {
    const system = body.messages.filter(m => m.role === "system").map(m => m.content).join("\n");
    if (system.startsWith("Write a brief opening line")) return answer("");
    if (JSON.stringify(body.messages).includes('"decision":"ignore|respond|intervene"')) {
      return answer(JSON.stringify({ decision: "ignore", effort: "quick", reason: "fixture" }));
    }
    calls.push(body.messages);
    if (system.includes("Respond with TEXT ONLY")) return answer("<summary>bot-b (me)</summary>");
    const identity = system.match(/Your group identity: (\{[^\n]+\})/);
    return answer(identity ? JSON.parse(identity[1]).name : "bot-b");
  });
  const a = await client.createBot("bot-a", "test bot");
  const b = await client.createBot("bot-b", "bot-b");
  const group = await client.createGroup("Two Bots");
  for (const bot of [a, b]) await client.addGroupMember(group.id, "bot", bot.id);
  async function ask(bot, input) {
    const { runs: [run] } = await client.postGroupMessage(group.id, { input, mentionedBotIds: [bot.id] }, randomUUID());
    return (await client.waitForRun(run.id, undefined, t.signal)).output;
  }
  const service = await client.createServicePrincipal("Notes", (await client.currentUser()).id);
  const feeder = await client.createApplication("Feed", ["groups"]);
  await client.addGroupMember(group.id, "user", service.id);
  const feed = new HyperbotClient(address, await client.issueAppCredential(feeder.id, service.id));
  for (let n = 0; n < 11; n++) await feed.postGroupMessage(group.id, { input: "Note " + n }, randomUUID());
  assert.equal(await ask(b, "Introduce yourself."), b.name);
  assert.equal(await ask(a, "你是谁"), a.name);
  const last = calls.at(-1);
  assert(last.some(m => m.role === "system" && m.content.includes(a.id)));
  assert.match(JSON.stringify(last), /bot-b/);
  assert.doesNotMatch(JSON.stringify(calls), /history_summaries|Respond with TEXT ONLY/);
});

test("fallback compaction preserves teammate attribution without converting it to an assistant claim", async t => {
  const { WorkerRuntime } = await import("../packages/agent-core/dist/index.js");
  const { serveFixture } = await import("./support/openai.mjs");
  let messages;
  const origin = await serveFixture(t, async (req, res) => {
    const body = JSON.parse(Buffer.concat(await Array.fromAsync(req)));
    messages = body.messages;
    res.end(JSON.stringify({ protocol: 1, runId: body.runId, processor: "FullCompactProcessor", output: "Summary" }));
  });
  const runtime = new WorkerRuntime(new URL(origin), "fixture");
  await runtime.compactContext({ budget: 200, sources: [
    { id: "1", kind: "group_message", value: { authorKind: "bot", authorName: "bot-b", text: "I am bot-b" } },
  ] });
  assert.deepEqual(messages, [{ role: "user", text: "[bot] bot-b: I am bot-b" }]);
});
