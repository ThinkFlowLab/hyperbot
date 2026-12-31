import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import test from "node:test";
import { localAdmin } from "../../packages/persistence/dist/access.js";
import { Store } from "../../packages/persistence/dist/store.js";
import { startFakeModel, modelReply } from "../support/openai.mjs";
import { launchStack, stop, testDirectory } from "../support/process.mjs";
import { writeProfile } from "../support/profiles.mjs";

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
      for (let i = 0; i < 6; i++) seed(store, chat, `Progress ${round}-${i} ${"x".repeat(5500)}`);
    } finally { store.close(); }

    const { client, server, worker } = await launchStack(t, {
      database, tokens, profile, model: { name, url: fixture.url },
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
  const { RollingSummary, estimateContextTokens, materializeContext } = await import("../../packages/core/dist/index.js");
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
  const exchanges = [];
  const fixture = await startFakeModel(t, (body, response) => {
    if (body.messages.some(m => m.content?.includes("Respond with TEXT ONLY"))) {
      return modelReply(response, body, { role: "assistant", content: "<summary>Older records.</summary>" },
        { id: randomUUID(), model: name });
    }
    exchanges.push(body.messages);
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
    const context = await client.runContext(run.id);
    assert.equal(context.strategy.id, "agent-core-full-compact");
    assert.ok(context.fragments.some(fragment => fragment.sourceId === draft));
  }
  assert.equal(calls, 5);
  for (const messages of exchanges) {
    assert.equal(messages.filter(m => m.role === "assistant" && m.content === marker + "\nShould I post these comments?").length, 1);
    assert.doesNotMatch(JSON.stringify(messages), /Continue that offer|affirmative reply/);
  }
});

test("short turns fit without a model call even after the eighth fragment", async () => {
  const { RollingSummary, materializeContext, estimateContextTokens } = await import("../../packages/core/dist/index.js");
  const compressor = new RollingSummary(() => assert.fail("a short transcript needs no model"));
  const history = [];
  for (let i = 0; i < 16; i++) {
    history.push({ kind: "turn", id: String(i), value: { input: "go", output: i === 12 ? "稿".repeat(2000) : "OK" } });
    const fragments = await compressor.compact(history, 12000);
    const context = materializeContext(history, fragments);
    assert.deepEqual(context.history.at(-1), history.at(-1).value);
    assert.ok(estimateContextTokens(context) <= 12000);
    if (i >= 12) assert.ok(context.history.some(turn => turn.output === history[12].value.output));
    assert.deepEqual(context.history, history.map(turn => turn.value));
  }
});

test("native compaction excludes a long recent exchange even without draft or confirmation keywords", async () => {
  const { RollingSummary, materializeContext, estimateContextTokens } = await import("../../packages/core/dist/index.js");
  const history = Array.from({ length: 10 }, (_, i) => ({ kind: "turn", id: String(i),
    value: { input: "next", output: i === 8 ? "汉".repeat(2100) : i === 9 ? "line 41" : "x".repeat(1200) } }));
  for (const minimum of [1, 2]) {
    const requests = [];
    const compressor = new RollingSummary(request => { requests.push(request); return "摘要".repeat(2000); },
      "test-recent", "1", 12000, minimum);
    const fragments = await compressor.compact(history, 12000);
    const context = materializeContext(history, fragments);
    assert.deepEqual(context.history, history.slice(-2).map(s => s.value));
    assert.deepEqual(requests[0].sources, history.slice(0, -2));
    assert.ok(estimateContextTokens(context) <= 9600);
  }
});

test("the framed digest must be smaller than the prefix it would replace", async () => {
  const { RollingSummary } = await import("../../packages/core/dist/index.js");
  const history = Array.from({ length: 9 }, (_, i) => ({ kind: "group_message", id: String(i),
    value: { authorKind: "user", authorName: "A", text: "ok" } }));
  let calls = 0;
  const policy = new RollingSummary(() => { calls++; return "汉".repeat(200); });
  const result = await policy.compact(history, 12000);
  assert.equal(calls, 1);
  assert.deepEqual(result.map(f => f.sourceId), history.slice(-8).map(turn => turn.id));
});

test("overflow carries the first private turn into the digest before eviction", async t => {
  const database = join(await testDirectory(t, "carry-overflow-"), "test.sqlite");
  const store = new Store(database);
  t.after(() => store.close());
  const bot = store.createBot("Guide", "Help.");
  const chat = store.createConversation(bot.id, localAdmin.userId);
  for (let i = 0; i < 33; i++) {
    const { run } = store.enqueue(bot.id, chat.id, "input-" + i, randomUUID(), localAdmin);
    const lease = store.claim();
    store.finish(run.id, "succeeded", "Done", null);
    store.releaseRunLease(lease);
  }
  const { run } = store.enqueue(bot.id, chat.id, "Next", randomUUID(), localAdmin);
  const { history } = store.rollingHistoryBefore(run, { id: "rolling-summary", version: "1" });
  assert.equal(history.length, 33);
  assert.equal(history[0].value.input, "input-0");
});

test("sixty short turns pack without a helper call or a missing original", () => verifyPackedTurns(60, 5, 12000));
test("forty medium turns pack without a helper call or a missing original", () => verifyPackedTurns(40, 320, 32000));

async function verifyPackedTurns(turns, length, budget) {
  const { RollingSummary, materializeContext } = await import("../../packages/core/dist/index.js");
  const policy = new RollingSummary(() => assert.fail("unnecessary helper call"));
  const history = [];
  let previous;
  for (let i = 0; i < turns; i++) {
    history.push({ id: String(i), kind: "turn", value: { input: "ok", output: String(i).padEnd(length, "x") } });
    const authorized = history.filter((s, j) => j >= history.length - 33 || previous?.sourceIds.includes(s.id));
    const fragments = await policy.compact(authorized, budget, undefined, previous);
    const context = materializeContext(authorized, fragments);
    previous = fragments[0].kind === "summary" ? fragments[0] : undefined;
    if (previous) {
      const pairs = JSON.parse(previous.text.slice("User/assistant pairs ".length));
      assert.deepEqual(pairs, history.slice(0, pairs.length).map(s => [s.value.input, s.value.output]));
    }
    assert.deepEqual(fragments.flatMap(f => f.sourceIds ?? [f.sourceId]), history.map(s => s.id));
    assert.deepEqual(context.history.at(-1), history.at(-1).value);
  }
}

test("rolling history revalidates the full digest but sends only the delta beyond 256 turns", async t => {
  const { RollingSummary } = await import("../../packages/core/dist/index.js");
  const { ContextBuilder } = await import("../../packages/execution/dist/context.js");
  const database = join(await testDirectory(t, "carry-delta-"), "test.sqlite");
  let store = new Store(database);
  t.after(() => store.close());
  const bot = store.createBot("Guide", "Help.");
  const chat = store.createConversation(bot.id, localAdmin.userId);
  let largestBatch = 0;
  let carried = false;
  const builder = new ContextBuilder(new RollingSummary(({ previous, sources }) => {
    largestBatch = Math.max(largestBatch, sources.length);
    if (previous?.sourceIds.length >= 256) carried = true;
    return previous?.text ?? sources[0].value.input;
  }));
  const ids = [];
  for (let i = 0; i < 266; i++) {
    if (i === 260) {
      store.close();
      store = new Store(database);
    }
    const { run } = store.enqueue(bot.id, chat.id, i ? "Continue " + i : "Keep R-71", randomUUID(), localAdmin);
    const lease = store.claim();
    const { history, previous } = store.rollingHistoryBefore(run, builder.rollingStrategy);
    const { snapshot, modelHistory } = await builder.build(history, t.signal, assert.fail, previous);
    assert.deepEqual(snapshot.fragments.flatMap(f => f.sourceIds ?? [f.sourceId]), ids);
    if (i > 3) assert.deepEqual(modelHistory.historySummaries, ["Keep R-71"]);
    assert(store.saveRunContext(lease, snapshot));
    store.finish(run.id, "succeeded", "x".repeat(4000), null);
    store.releaseRunLease(lease);
    ids.push(run.id);
  }
  assert(carried);
  assert.equal(largestBatch, 1);
});

test("a missing or reordered source invalidates the previous digest", async () => {
  const { RollingSummary } = await import("../../packages/core/dist/index.js");
  const history = Array.from({ length: 10 }, (_, i) => ({ kind: "turn", id: String(i),
    value: { input: "Question", output: "x".repeat(4000) } }));
  const policy = new RollingSummary(({ previous }) => {
    assert.equal(previous, undefined);
    return "Authorized history";
  });
  for (const sourceIds of [["0", "outside"], ["1", "0"]]) {
    const fragments = await policy.compact(history, 32000, undefined, { kind: "summary", text: "Stale", sourceIds });
    assert.equal(fragments[0].text, "Authorized history");
    assert.deepEqual(fragments.slice(1).map(s => s.sourceId), ["8", "9"]);
  }
});

test("the native policy keeps a long Chinese answer through compaction and three follow-ups", async t => {
  const { answer, nativeProduct } = await import("../../apps/chat/test/advanced-product-native-fixture.mjs");
  const original = "初稿 " + "甲乙".repeat(2050) + " 末尾";
  let helpers = 0;
  let chat;
  const { client } = await nativeProduct(t, body => {
    const prompt = body.messages.map(m => m.content).join("\n");
    if (body.messages.some(m => m.role === "system" && m.content.includes("Respond with TEXT ONLY"))) {
      assert(!prompt.includes(original));
      assert(prompt.includes("Keep A-81"));
      helpers++;
      return answer("<summary>Keep A-81</summary>");
    }
    assert(prompt.includes("Keep A-81") && prompt.includes(original));
    return answer("已标注");
  }, { configure({ database }) {
    const store = new Store(database);
    try {
      const bot = store.createBot("Editor", "Review text.");
      chat = store.createConversation(bot.id, localAdmin.userId);
      for (let i = 0; i <= 10; i++) {
        const { run } = store.enqueue(bot.id, chat.id, i ? "Update " + i : "Keep A-81", randomUUID(), localAdmin);
        const lease = store.claim();
        store.finish(run.id, "succeeded", i === 10 ? original : "x".repeat(2200), null);
        store.releaseRunLease(lease);
      }
    } finally { store.close(); }
  } });
  for (const prompt of ["标第 41 行。", "请核对刚才那条记录", "继续"]) {
    const run = await client.sendMessage(chat.id, prompt, randomUUID());
    const final = await client.waitForRun(run.id, undefined, AbortSignal.timeout(15000));
    assert.equal(final.state, "succeeded", final.error);
    const context = await client.runContext(run.id);
    assert(context.modelHistory.history.some(t => t.output === original && t.input === "Update 10"));
    assert(context.estimatedTokens <= context.tokenBudget);
  }
  assert.equal(helpers, 1);
});

test("fragment pressure on a large route leaves room for more than four short exchanges", async t => {
  const { NativeHistory } = await import("../../packages/agent-core/dist/history-window.js");
  let calls = 0, previous;
  const policy = await new NativeHistory({
    contextWindow: async () => 1048576,
    compactContext: async () => { calls++; return "Original PIN-42."; },
  }).forModel({ id: "deepseek-flash" }, t.signal);
  const history = Array.from({ length: 1025 }, (_, i) => ({
    kind: "turn", id: String(i), value: { input: "record " + i, output: "x".repeat(i < 5 ? 1200 : 25) },
  }));
  for (let i = 0; i < 25; i++) {
    const fragments = await policy.compact(history, policy.tokenBudget, t.signal, previous);
    assert.equal(fragments[0].kind, "summary");
    previous = fragments[0];
    assert.deepEqual(fragments.flatMap(f => f.sourceIds ?? [f.sourceId]), history.map(s => s.id));
    history.push({ kind: "turn", id: String(history.length), value: { input: "check", output: "done" } });
  }
  assert.equal(calls, 1);
});

test("post it reuses a multi-step review verbatim without replaying tools or summarizing", { timeout: 45_000 }, async t => {
  const { nativeProduct, answer, modelTurn } = await import("../../apps/chat/test/advanced-product-native-fixture.mjs");
  const { inspect } = await import("../support/bot-call.mjs");
  const sha = randomUUID().replaceAll("-", "") + "0123abcd";
  const comments = ["src/cache.ts:117 — keep the cursor", "src/write.ts:42 — retry only once"];
  const draft = [sha, ...comments].join("\n");
  const calls = [];
  const { client } = await nativeProduct(t, body => {
    const { input, kind } = inspect(body);
    calls.push([kind, input]);
    const { call, results, context } = modelTurn(body);
    if (input === "post it") {
      assert.equal(results.length, 0);
      assert.ok(JSON.stringify(context).includes(JSON.stringify(draft).slice(1, -1)));
      return answer(draft);
    }
    const files = context.input_artifacts.toSorted((a, b) => a.name.localeCompare(b.name));
    if (results.length < 2) return call("read-" + results.length, "read_artifact", { artifact_id: files[results.length].id });
    const text = results.map(result => JSON.parse(result.content).text);
    return answer([sha, ...text].join("\n"));
  });
  const bot = await client.createBot("Reviewer", "Review both files before drafting.");
  const chat = await client.createConversation(bot.id);
  const artifactIds = [];
  for (const comment of comments) {
    const file = await client.uploadArtifact(artifactIds.length + ".txt", new Blob([comment]), randomUUID());
    artifactIds.push(file.id);
  }
  const input = "Draft two inline comments.";
  const { runs: [first] } = await client.postMessage(chat.id, { input, artifactIds }, randomUUID());
  assert.equal((await client.waitForRun(first.id, undefined, t.signal)).output, draft);
  const next = await client.sendMessage(chat.id, "post it", randomUUID());
  assert.equal((await client.waitForRun(next.id, undefined, t.signal)).output, draft);
  assert.deepEqual(calls, [input, input, input, "post it"].map(prompt => ["execution", prompt]));
  assert.ok(!(await client.runUsage(next.id)).buckets.some(b => b.key === "context_compaction" && b.calls));
});
