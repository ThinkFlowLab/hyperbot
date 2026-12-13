import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import test from "node:test";
import { localAdmin } from "../packages/persistence/dist/access.js";
import { Store } from "../packages/persistence/dist/store.js";
import { startFakeModel, modelReply } from "./support/openai.mjs";
import { launchStack, stop, testDirectory } from "./support/process.mjs";
import { writeProfile } from "./support/profiles.mjs";

test("native compaction carries linked work through three cold starts", { timeout: 90_000 }, async t => {
  const root = await testDirectory(t, "hyperbot-native-rolling-");
  const database = join(root, "state.sqlite");
  const profile = await writeProfile(root, [], [], "minimal");
  const tokens = { api: randomUUID(), worker: randomUUID() };
  const facts = [
    "Goal: audit the Marlin release.", "Constraint: keep the report offline.",
    "Decision: select candidate R17.", "Pending: verify checksum C942.",
  ];
  const excluded = "Unrelated conversation LARK-982";
  const helpers = [];
  const requests = [];
  const name = "native-rolling-fixture";
  const fixture = await startFakeModel(t, (body, response) => {
    const helper = body.messages.some(({ role, content }) => role === "system" && content.includes("Respond with TEXT ONLY"));
    const prompt = body.messages.map(({ content }) => content).join("\n");
    (helper ? helpers : requests).push(prompt);
    const content = helper ? `<summary>${facts.filter(fact => prompt.includes(fact)).join(" ")}</summary>` : "Received.";
    modelReply(response, body, { role: "assistant", content }, {
      id: randomUUID(), model: name, usage: { prompt_tokens: 4, completion_tokens: 2, total_tokens: 6 },
    });
  });
  const initial = new Store(database);
  const bot = initial.createBot("Auditor", "Use the recorded decisions.");
  const chat = initial.createConversation(bot.id, localAdmin.userId);
  const other = initial.createConversation(bot.id, localAdmin.userId);
  initial.close();

  function seed(store, conversation, text) {
    const { run } = store.enqueue(bot.id, conversation.id, text, randomUUID(), localAdmin);
    const lease = store.claim();
    assert.equal(lease.id, run.id);
    store.finish(run.id, "succeeded", "Acknowledged.", null);
    store.releaseRunLease(lease);
    return run.id;
  }

  const origins = [];
  for (let round = 0; round < 3; round++) {
    const store = new Store(database);
    try {
      seed(store, other, excluded);
      const update = round === 0 ? facts.slice(0, 2).join(" ") : facts[round + 1];
      origins.push(seed(store, chat, update));
      for (let i = 0; i < 6; i++) seed(store, chat, `Progress ${round}-${i} ${"x".repeat(2500)}`);
    } finally { store.close(); }

    const { client, server, worker } = await launchStack(t, {
      database, tokens, profile, model: { name, url: fixture.url },
      env: { worker: { HYPERBOT_WORKER_HISTORY_PREFIX: "1" } },
    });
    const run = await client.sendMessage(chat.id, `Review progress ${round}.`, randomUUID());
    const result = await client.waitForRun(run.id, undefined, AbortSignal.timeout(15_000));
    assert.equal(result.state, "succeeded", result.error);
    const context = await client.runContext(run.id);
    assert.equal(context.strategy.id, "agent-core-full-compact");
    assert(context.estimatedTokens <= context.tokenBudget);
    const summary = context.fragments[0];
    assert.equal(summary.kind, "summary");
    for (const origin of origins) assert(summary.sourceIds.includes(origin));
    assert.equal(helpers.length, round + 1);
    assert.equal(requests.length, round + 1);
    if (round) assert(helpers[round].includes("Prior conversation summary"));
    for (const text of [helpers[round], summary.text, requests[round]]) {
      assert(!text.includes(excluded));
      for (const fact of facts.slice(0, round + 2)) assert(text.includes(fact), fact);
    }
    const usage = await client.runUsage(run.id);
    assert.equal(usage.buckets.find(({ key }) => key === "context_compaction")?.measuredCalls, 1);
    await stop(server.child);
    await stop(worker.child);
  }
});
