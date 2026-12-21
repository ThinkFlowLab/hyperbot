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

test("a full multibyte summary leaves space for three short follow-ups", async () => {
  const { RollingSummary, estimateContextTokens, materializeContext } = await import("../packages/core/dist/index.js");
  let calls = 0;
  const compressor = new RollingSummary(() => { calls++; return "总结".repeat(2000); });
  const turn = (input, i) => ({ kind: "turn", id: String(i), value: { input, output: "OK" } });
  const history = Array.from({ length: 10 }, (_, i) => turn("x".repeat(1450), i));
  let selection = await compressor.compact(history, 12000);
  assert.equal(selection[0].kind, "summary");
  assert.ok(estimateContextTokens(materializeContext(history, selection)) <= 9600);
  for (const prompt of ["cool", "who are you", "go"]) {
    history.push(turn(prompt, history.length));
    selection = await compressor.compact(history, 12000, undefined, selection[0]);
    assert.equal(selection.at(-1).sourceId, history.at(-1).id);
    assert.equal(calls, 1);
  }
  history.push(turn("x".repeat(10000), history.length));
  await compressor.compact(history, 12000, undefined, selection[0]);
  assert.equal(calls, 2);
});

test("consecutive confirmations keep the exact private draft and require one write approval", { timeout: 35000 }, async t => {
  const database = join(await testDirectory(t, "draft-replay-"), "test.sqlite");
  const store = new Store(database);
  const bot = store.createBot("Editor", "Use the supplied draft.");
  const chat = store.createConversation(bot.id, localAdmin.userId);
  const marker = "DRAFT-" + randomUUID();
  const seed = (input, output) => {
    const { run } = store.enqueue(bot.id, chat.id, input, randomUUID(), localAdmin);
    const lease = store.claim();
    store.finish(run.id, "succeeded", output, null);
    store.releaseRunLease(lease);
    return run.id;
  };
  for (let i = 0; i < 10; i++) seed("Archived topic " + i, "x".repeat(2200));
  const draft = seed("Review the pull request and draft comments", marker + "\nShould I post these comments?");
  store.close();

  const name = "draft-fixture";
  let calls = 0;
  const fixture = await startFakeModel(t, (body, response) => {
    const text = JSON.stringify(body.messages);
    assert.ok(text.includes(marker));
    assert.ok(!text.includes("Archived topic"));
    const message = ++calls === 4 ? { role: "assistant", content: null, tool_calls: [{
      id: randomUUID(), type: "function", function: { name: "save_text_artifact",
        arguments: JSON.stringify({ name: "draft.txt", text: marker, format: "text" }) },
    }] } : { role: "assistant", content: calls === 5 ? "Saved." : "Should I post these comments?" };
    modelReply(response, body, message, { id: randomUUID(), model: name });
  });
  const { client } = await launchStack(t, { database, profile: "personal", model: { name, url: fixture.url } });
  await client.setBotTool(bot.id, "save_text_artifact", true);
  for (const prompt of ["post top 3 comments", "confirmed", "yes please", "post it"]) {
    const run = await client.sendMessage(chat.id, prompt, randomUUID());
    if (prompt === "post it") {
      while (!(await client.listActions(run.id)).length) {
        assert.ok(["queued", "running", "waiting_user"].includes((await client.getRun(run.id)).state));
        await new Promise(resolve => setTimeout(resolve, 25));
      }
      const actions = await client.listActions(run.id);
      assert.equal(actions.length, 1);
      assert.equal(actions[0].toolName, "save_text_artifact");
      assert.deepEqual(await client.listArtifacts(run.id), []);
      await client.resolveAction(actions[0].id, { decision: "approve" });
    }
    const result = await client.waitForRun(run.id, undefined, t.signal);
    assert.equal(result.state, "succeeded", result.error);
    assert.equal((await client.runContext(run.id)).fragments[0].sourceId, draft);
    assert.ok(!(await client.runUsage(run.id)).buckets.some(b => b.key === "context_compaction" && b.measuredCalls));
  }
  assert.equal(calls, 5);
});
