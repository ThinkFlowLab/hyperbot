import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { writeProfile } from "../support/profiles.mjs";
import { setTimeout as sleep } from "node:timers/promises";
import { answer, modelTurn, nativeProduct } from "../../apps/chat/test/advanced-product-native-fixture.mjs";
import { historyWindow, NativeHistory } from "../../packages/agent-core/dist/history-window.js";
import { localAdmin } from "../../packages/persistence/dist/access.js";
import { Store } from "../../packages/persistence/dist/store.js";

test("pressure reserves generation and headroom before the 80 percent ceiling", async t => {
  assert.deepEqual(historyWindow("deepseek-flash", 1048576), { budget: 727040 * 3, retain: 126812 * 3 });
  assert.equal(historyWindow("generic", 1000000).budget, 800000 * 3);
  assert.equal(historyWindow("large", 2000000).budget, 2400000);
  assert.deepEqual(historyWindow("large-output", 32768, 16384), { budget: 36864, retain: 7863 });
  assert.equal(historyWindow("deepseek-flash", 32768, 16384).budget, 36864);
  const advertised = new NativeHistory({ compactContext: assert.fail,
    contextLimits: async () => ({ capacity: 32768, output: 16384 }), historyCost: async () => 5000 });
  assert.equal((await advertised.forModel({ id: "route" }, t.signal, 24576, {})).tokenBudget, (8192 - 5000 - 2457) * 3);
  const policy = new NativeHistory({ compactContext: assert.fail, contextWindow: async () => 128000 });
  const explicit = await policy.forModel({ id: "small" }, t.signal, 16384);
  assert.equal(explicit.tokenBudget, 12288 * 3);
  assert.equal(policy.tokenBudget, 32000);
});

test("native history keeps the configured exact exchanges out of the helper across routes", async t => {
  const { nativeHistoryPlugin } = await import("../../packages/agent-core/dist/index.js");
  const calls = [];
  const agent = { contextWindow: async model => model.id === "known" ? 8000 : undefined,
    compactContext: async ({ sources }) => { calls.push(sources); return "Earlier topics."; } };
  let policy;
  const host = { require: () => agent, provide: (_, value) => { policy = value; } };
  assert.throws(() => nativeHistoryPlugin(undefined, { minimumRecentTurns: 5 }).activate(host), /recent turns/);
  nativeHistoryPlugin(undefined, { minimumRecentTurns: 4 }).activate(host);
  assert.notEqual(policy.version, new NativeHistory(agent).version);
  const history = Array.from({ length: 40 }, (_, i) => ({ kind: "turn", id: String(i),
    value: { input: "review", output: i === 36 ? "line 73 @ 12abcde" : "x".repeat(1400) } }));
  for (const [id, frame] of [["known", {}], ["known"], ["unknown"]]) {
    const route = await policy.forModel({ id }, t.signal, undefined, frame);
    const fragments = await route.compact(history, route.tokenBudget, t.signal);
    assert.deepEqual(fragments.slice(-4).map(f => f.sourceId), ["36", "37", "38", "39"]);
    assert.ok(calls.at(-1).every(source => Number(source.id) < 36));
    const followUp = [...history, { kind: "turn", id: "40", value: { input: "post it", output: "OK" } }];
    const before = calls.length;
    const reused = await route.compact(followUp, route.tokenBudget, t.signal, fragments[0]);
    assert.ok(reused.some(f => f.sourceId === "36"));
    assert.equal(calls.length, before);
  }
  assert.equal(calls.length, 3);
});

test("the configured recent turns can share a tight window with a smaller complete checkpoint", async t => {
  const calls = [];
  const policy = new NativeHistory({
    contextWindow: async () => 8192, historyCost: async () => 1289,
    compactContext: async input => { calls.push(input); return "Verified reference Q89"; },
  }, undefined, 4);
  const route = await policy.forModel({ id: "deepseek-flash" }, t.signal, 8192, {});
  const history = Array.from({ length: 10 }, (_, i) => ({ kind: "turn", id: String(i),
    value: { input: "Review", output: "稿".repeat(1000) } }));
  const fragments = await route.compact(history, route.tokenBudget, t.signal);
  assert.deepEqual(fragments.slice(1).map(f => f.sourceId), ["6", "7", "8", "9"]);
  assert.deepEqual(calls[0].sources, history.slice(0, 6));
  assert.ok(calls[0].budget >= 1024 && calls[0].budget < 1300);
  assert.equal(fragments[0].text, "Verified reference Q89");
  history.at(-1).value.output += "x".repeat(1600);
  const smaller = await route.compact(history, route.tokenBudget, t.signal);
  assert.deepEqual(smaller.slice(1).map(f => f.sourceId), ["7", "8", "9"]);
  assert.deepEqual(calls[1].sources, history.slice(0, 7));
});

test("charge the observed fixed inputs against the smaller active window before selecting history", async t => {
  const frame = { input: "Review this.", history: [], memories: ["Pinned note"] };
  const policy = new NativeHistory({
    contextWindow: async () => 128000, compactContext: assert.fail,
    historyCost: async (request, signal) => {
      assert.equal(signal, t.signal);
      assert.deepEqual(request, frame);
      return 4200;
    },
  });
  const select = limit => policy.forModel({ id: "small" }, t.signal, limit, frame);
  assert.equal((await select(16384)).tokenBudget, (13107 - 4200 - 1638) * 3);
  assert.equal((await select(4096)).tokenBudget, 0);
  // 8000 rollover minus 4200 of fixed input leaves the full reserve intact.
  assert.equal((await select(10000)).tokenBudget, 2800 * 3);
  // Only 601 tokens remain. Keep a bounded history and round up the reserve.
  assert.equal((await select(6002)).tokenBudget, 120 * 3);
  assert.equal((await select(5250)).tokenBudget, 0);
  assert.equal((await select(128000)).tokenBudget, (102400 - 4200 - 4096) * 3);
});

test("per-Bot routes resolve native, provider and unknown windows independently", { timeout: 35000 }, async t => {
  const { client } = await nativeProduct(t, () => answer("Received."), {
    models: ["deepseek-flash", "gpt-4o", { id: "large-output", context_length: 32768, max_tokens: 16384 },
      { id: "completion", context_length: 32768, max_tokens: null, max_completion_tokens: 16384 },
      { id: "custom", context_length: 32768 }, { id: "unknown", context_length: -8 }],
    // Keep the fixed prompt cost independent of the optional Docker image installed on the test host.
    async configure({ directory }) {
      return { HYPERBOT_PROFILE: await writeProfile(directory, [], ["local-tools"], "minimal") };
    },
  });
  const bot = await client.createBot("Analyst", "Review text.", { enabledTools: [] });
  const chat = await client.createConversation(bot.id);
  const snapshots = [];
  for (const [modelId, budget] of [["deepseek-flash", 2181120], ["large-output", 36864], ["completion", 36864], ["custom", 73728], ["unknown", 32000], ["gpt-4o", 288000]]) {
    await client.updateBot(bot.id, { modelId });
    const run = await client.sendMessage(chat.id, "Review the last entry.", randomUUID());
    const result = await client.waitForRun(run.id, undefined, t.signal);
    assert.equal(result.state, "succeeded", result.error);
    const snapshot = await client.runContext(run.id);
    if (["unknown", "deepseek-flash", "large-output", "completion"].includes(modelId)) assert.equal(snapshot.tokenBudget, budget, modelId);
    else assert.ok(snapshot.tokenBudget > budget * 0.6 && snapshot.tokenBudget <= budget, modelId);
    snapshots.push(snapshot);
  }
  assert.deepEqual(await client.runContext(snapshots[0].runId), snapshots[0]);
});

test("cold private routes size history before catalog UI access and preserve a short acceptance", { timeout: 45000 }, async t => {
  const calls = [];
  const offer = "要我继续处理 LATEST-9 吗？";
  const stack = await nativeProduct(t, body => {
    calls.push(body);
    const turn = modelTurn(body);
    if (turn.results.at(-1)?.tool_call_id === "load") return turn.call("read", "search_sessions", { query: "sample" });
    if (body.messages.at(-1).content?.includes?.("Find the sample")) {
      return turn.call("load", "tool_search", { query: "select:search_sessions" });
    }
    return answer(offer);
  }, { workerEnv: { HYPERBOT_MODEL: "deepseek-flash" },
    models: [{ id: "deepseek-flash", context_window: 4096 }] });
  let client = stack.client;
  const bot = await client.createBot("Analyst", "Read prior records.", { enabledTools: [] });
  const chat = await client.createConversation(bot.id);
  for (const phase of ["cold", "catalog", "restart"]) {
    if (phase === "catalog") await client.listModels();
    if (phase === "restart") client = (await stack.boot({ replaceWorker: true })).client;
    const run = await client.sendMessage(chat.id, phase === "cold" ? "给我提个建议" : "好", randomUUID());
    assert.equal((await client.waitForRun(run.id, undefined, t.signal)).state, "succeeded");
    const snapshot = await client.runContext(run.id);
    assert.ok(snapshot.tokenBudget > 0 && snapshot.tokenBudget <= historyWindow("deepseek-flash", 4096).budget);
    assert.ok(calls.at(-1).tools.some(tool => tool.function.name === "tool_search"));
    if (phase !== "cold") {
      assert(calls.at(-1).messages.some(m => m.role === "assistant" && m.content === offer));
      assert.equal(JSON.parse(calls.at(-1).messages.at(-1).content).current_request, "好");
    }
  }
  const lookup = await client.createConversation(bot.id);
  const search = await client.sendMessage(lookup.id, "Find the sample", randomUUID());
  assert.equal((await client.waitForRun(search.id, undefined, t.signal)).state, "succeeded");
  const loaded = calls.find(call => call.messages.at(-1)?.tool_call_id === "load");
  const schema = loaded.tools.find(t => t.function.name === "search_sessions").function;
  assert.ok(schema.parameters.properties.around);
  assert.ok(schema.description.length > 0);
  assert.ok(!loaded.messages.at(-1).content.includes(schema.description));
  assert.equal(calls.at(-1).messages.at(-1).tool_call_id, "read");
});

test("a 1.6 MB chat keeps its first and last exchange through a tool pause and cold restart", { timeout: 45000 }, async t => {
  let chat, calls = 0;
  const stack = await nativeProduct(t, body => {
    const { call, results } = modelTurn(body);
    const messages = JSON.stringify(body.messages);
    assert(messages.includes("FIRST-86") && messages.includes("LAST-57"));
    calls++;
    return results.length ? answer("Restored.") : call("format", "ask_user", { question: "Format?", options: ["Text", "Markdown"] });
  }, { workerEnv: { HYPERBOT_MODEL: "deepseek-flash" }, configure({ database }) {
    const store = new Store(database);
    try {
      const bot = store.createBot("Reviewer", "Check prior messages.");
      store.setBotTool(bot.id, "ask_user", true);
      chat = store.createConversation(bot.id, localAdmin.userId);
      for (let i = 0; i < 40; i++) {
        const { run } = store.enqueue(bot.id, chat.id, i ? "Update " + i : "FIRST-86", randomUUID(), localAdmin);
        const lease = store.claim();
        store.finish(run.id, "succeeded", "x".repeat(40000) + (i === 39 ? "LAST-57" : ""), null);
        store.releaseRunLease(lease);
      }
    } finally { store.close(); }
  } });
  const run = await stack.client.sendMessage(chat.id, "Pick the output format.", randomUUID());
  let state;
  do {
    await sleep(30, undefined, { signal: t.signal });
    state = (await stack.client.getRun(run.id)).state;
  } while (["queued", "running"].includes(state));
  assert.equal(state, "waiting_user");
  const [action] = await stack.client.listActions(run.id);
  const { client } = await stack.boot({ replaceWorker: true });
  assert.equal((await client.runContext(run.id)).modelHistory.history.length, 40);
  await client.resolveAction(action.id, { decision: "answer", text: "Markdown" });
  assert.equal((await client.waitForRun(run.id, undefined, t.signal)).output, "Restored.");
  assert.equal(calls, 2);
});

test("switching to a smaller window summarizes the prefix and keeps recent turns intact", { timeout: 35000 }, async t => {
  const requests = [];
  let summaries = 0;
  const { client } = await nativeProduct(t, body => {
    const text = JSON.stringify(body.messages);
    requests.push(text);
    if (body.messages.some(m => m.role === "system" && m.content.includes("Respond with TEXT ONLY"))) {

      summaries++;
      return answer("<summary>START-902 is the project identifier.</summary>");
    }
    return answer("Recorded.");
  }, { models: ["gpt-4o", { id: "compact-route", context_window: 16384 }], apiEnv: { HYPERBOT_PROFILE: "minimal" } });
  const bot = await client.createBot("Analyst", "Review text.", { enabledTools: [] });
  const chat = await client.createConversation(bot.id);
  const send = async input => {
    const run = await client.sendMessage(chat.id, input, randomUUID());
    const result = await client.waitForRun(run.id, undefined, t.signal);
    assert.equal(result.state, "succeeded", result.error);
    return client.runContext(run.id);
  };
  await client.updateBot(bot.id, { modelId: "gpt-4o" });
  for (let i = 0; i < 10; i++) await send((i ? "Note " + i : "START-902") + "x".repeat(3900));
  const large = await send("END-346");
  assert.equal(large.modelHistory.history.length, 10);
  assert.equal(summaries, 0);
  await client.updateBot(bot.id, { modelId: "compact-route" });
  const small = await send("Check the identifier.");
  assert.ok(small.tokenBudget > 0 && small.tokenBudget < 36864);
  assert.ok(small.estimatedTokens <= small.tokenBudget);
  assert.match(small.modelHistory.historySummaries[0], /START-902/);
  assert.equal(small.modelHistory.history.at(-1).input, "END-346");
  assert.equal(summaries, 1);
  assert.equal(requests.length, 13);
  assert.ok(requests.every(text => text.includes("START-902")));
  assert.ok(!requests.at(-2).includes("END-346"));
  assert.ok(requests.at(-1).includes("END-346"));
});

test("every claimed source reaches the helper across a route shrink and an oversized reply", { timeout: 45000 }, async t => {
  const helpers = [], main = [], ids = [];
  let bot, chat, failAt;
  const { client } = await nativeProduct(t, body => {
    const text = body.messages.map(m => m.content).join("\n");
    if (text.includes("Respond with TEXT ONLY")) {
      helpers.push({ text, output: body.max_tokens });
      if (helpers.length === failAt) return answer("");
      return answer("<summary>" + (text.includes("PIN-87") ? "PIN-87" : "missing") + "</summary>");
    }
    main.push(text);
    return answer("Done.");
  }, { apiEnv: { HYPERBOT_PROFILE: "minimal" }, models: [{ id: "small", context_window: 8192 }, "gpt-4o"],
    configure({ database }) {
      const store = new Store(database);
      try {
        bot = store.createBot("Analyst", "Preserve the PIN.");
        chat = store.createConversation(bot.id, localAdmin.userId);
        for (let i = 0; i < 20; i++) {
          const label = "SRC-" + i + "-" + (i ? "note" : "PIN-87");
          const { run } = store.enqueue(bot.id, chat.id, label, randomUUID(), localAdmin);
          ids.push(run.id);
          const lease = store.claim();
          store.finish(run.id, "succeeded", i === 4 ? "BEGIN-42" + "x".repeat(56000) + "END-42" : "part-".repeat(490), null);
          store.releaseRunLease(lease);
        }
      } finally { store.close(); }
    } });
  for (const id of ["gpt-4o", "small", "small"]) {
    await client.updateBot(bot.id, { modelId: id });
    const run = await client.sendMessage(chat.id, "Read prior notes.", randomUUID());
    assert.equal((await client.waitForRun(run.id, undefined, t.signal)).state, "succeeded");
    const snapshot = await client.runContext(run.id);
    assert.equal(snapshot.fallbackFrom, undefined);
    assert.match(main.at(-1), /PIN-87/);
    if (id === "gpt-4o") { assert.equal(helpers.length, 0); continue; }
    assert.ok(helpers.length > 1);
    const digest = snapshot.fragments[0];
    assert.equal(digest.kind, "summary");
    const text = helpers.map(h => h.text).join("\n");
    assert.ok(digest.sourceIds.includes(ids[4]));
    for (const source of digest.sourceIds) assert.ok(text.includes("SRC-" + ids.indexOf(source) + "-"));
    assert.match(text, /BEGIN-42[\s\S]*END-42/);
    for (const helper of helpers) assert.ok(Math.ceil(helper.text.length / 3) + helper.output <= 8192);
  }
  // A failure midway through a new digest must not publish the first batch.
  const second = await client.createConversation(bot.id);
  await client.updateBot(bot.id, { modelId: "gpt-4o" });
  for (let i = 0; i < 10; i++) {
    const run = await client.sendMessage(second.id, "excerpt " + i + "x".repeat(3500), randomUUID());
    assert.equal((await client.waitForRun(run.id, undefined, t.signal)).state, "succeeded");
  }
  await client.updateBot(bot.id, { modelId: "small" });
  failAt = helpers.length + 2;
  const run = await client.sendMessage(second.id, "Summarize.", randomUUID());
  assert.equal((await client.waitForRun(run.id, undefined, t.signal)).state, "succeeded");
  const ctx = await client.runContext(run.id);
  assert.equal(helpers.length, failAt);
  assert.equal(ctx.fallbackFrom.id, "agent-core-full-compact");
  assert.ok(ctx.fragments.every(f => f.kind === "source"));
});

test("two native rollovers keep a live correction and the requested tool schemas", { timeout: 35000 }, async t => {
  const submitted = Promise.withResolvers();
  let database, step = 0;
  const observed = [];
  const stack = await nativeProduct(t, async body => {
    if (!body.tools) return answer("Checking.");
    const { call } = modelTurn(body);
    const tools = body.tools.map(tool => tool.function.name);
    observed.push({ tools, corrections: body.messages.filter(message =>
      message.role === "user" && message.content.includes("Correction V-882")).length });
    switch (step++) {
      case 0: return call("load", "tool_search", { query: "read_file list_files save_text_artifact" });
      case 1: {
        const run = await submitted.promise;
        await stack.client.steerRun(run.id, "Correction V-882: the effective amount for A14 is 975 GBP. "
          + "Cite V-882 and use 975 GBP as the effective amount in audit.md.", randomUUID(), 0);
        return call("superseded", "read_file", {});
      }
      case 2: return call("contract", "read_file", {});
      case 3: return call("signed", "list_files", { key: "Q-936" });
      default: return answer("Complete.");
    }
  }, {
    models: ["deepseek-flash"], workerEnv: { HYPERBOT_MODEL: "deepseek-flash" },
    async configure(options) {
      database = options.database;
      const extension = fileURLToPath(new URL("../support/rollover-registers.mjs", import.meta.url));
      return { HYPERBOT_PROFILE: await writeProfile(options.directory, [extension], [], "minimal") };
    },
  });
  const { client } = stack;
  const bot = await client.createBot("Acceptance", "Follow the current user request and use only the authorized sources.");
  // Keep the unrequested memory reader discoverable while testing schema selection.
  await client.addMemory(bot.id, "Use metric units for distance.");
  for (const name of ["read_file", "list_files", "save_text_artifact"]) await client.setBotTool(bot.id, name, true);
  const chat = await client.createConversation(bot.id);
  // Use the full HX-67 request. The short form fits even with an unused pagination schema.
  const run = await client.sendMessage(chat.id, "Audit order A14 using two registers in sequence. "
    + "Use read_file for the contract and list_files for the signed evidence, using key Q-936. "
    + "A register may need to be reopened after native rollover. The final audit.md must include the order, "
    + "signed approval ID and effective amount, incorporating any live correction. "
    + "Use save_text_artifact with format markdown.", randomUUID());
  submitted.resolve(run);
  const result = await client.waitForRun(run.id, undefined, t.signal);
  assert.equal(result.state, "succeeded", result.error);
  assert.deepEqual(observed.map(o => o.corrections), [0, 0, 1, 1, 1]);
  for (const { tools } of observed.slice(1)) {
    assert(tools.includes("read_file") && tools.includes("list_files") && tools.includes("save_text_artifact"));
    assert(!tools.includes("calculate_arithmetic"));
    assert(!tools.includes("read_bot_memory"));
  }
  const store = new Store(database);
  try {
    assert.equal(store.db.prepare("SELECT COUNT(*) AS n FROM agent_events WHERE run_id = ? AND type = 'window.switched'").get(run.id).n, 2);
  } finally { store.close(); }
});
