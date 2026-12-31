import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import test from "node:test";
import { answer, modelTurn, nativeProduct } from "../../apps/chat/test/advanced-product-native-fixture.mjs";
import { Store } from "../../packages/persistence/dist/store.js";
import { Sqlite } from "../../packages/persistence/dist/database.js";
import { ModelUsageStore } from "../../packages/persistence/dist/model-usage.js";
import { testDirectory } from "../support/process.mjs";
import { usageProfile } from "../support/usage.mjs";

test("task limits pool specialist receipts by root attempt and respect model selection", async t => {
  const path = join(await testDirectory(t, "task-budget-"), "state.sqlite");
  const store = new Store(path);
  const botId = store.createBot("Clerk", "Verify").id;
  const create = () => store.enqueue(botId, null, "Verify", randomUUID()).run.id;
  const root = create(), first = create(), second = create(), separate = create();
  store.close();
  const db = new Sqlite(path);
  t.after(() => db.close());
  const bind = db.prepare("INSERT INTO subagent_tasks(child_id,root_id,attempt,name,mode,role) VALUES (?,?,?,?, 'spawn','research')");
  bind.run(first, root, 0, "a");
  bind.run(second, root, 0, "b");
  let limit = { scope: "bot", period: "attempt", calls: 1 };
  const usage = new ModelUsageStore(db, { limits: () => [limit] });
  assert.equal(usage.currentLimits("local-owner", null, botId, { where: "1", bindings: [] }), undefined);
  const admit = (runId, callId, modelId = "main", attempt = 0) => db.transaction(() => usage.admit({
    runId, botId, modelId, attempt, purpose: "agent", userId: "local-owner", appId: null, automated: false,
  }, "execution", callId));
  assert.equal(admit(root, "one"), true);
  assert.equal(admit(first, "two", "helper"), true);
  assert.equal(usage.forRun(root, 0).totals.calls, 2);
  limit = { scope: "bot", period: "task", calls: 2 };
  assert.equal(admit(first, "two", "helper"), true);
  assert.equal(admit(second, "three"), false);
  assert.equal(admit(root, "four"), false);
  assert.equal(admit(separate, "five"), true);
  assert.equal(admit(root, "six", "main", 1), true);
  limit = { scope: "model", period: "task", calls: 2 };
  assert.equal(admit(second, "seven", "helper"), true);
  assert.equal(admit(root, "eight", "helper"), false);
  usage.report(first, "execution", "two", { status: "known", input_tokens: 4, output_tokens: 3 });
  limit = { scope: "server", period: "task", tokens: 7 };
  assert.equal(admit(root, "nine"), false);
  assert.equal(admit(second, "ten"), false);
  const { totals } = usage.forRun(root, 0);
  assert.deepEqual([totals.calls, totals.deniedCalls, totals.inputTokens, totals.outputTokens], [3, 5, 4, 3]);
});

test("an exhausted coordinator budget stops a private specialist before model dispatch", { timeout: 45_000 }, async t => {
  const seen = [];
  const { client, boot } = await nativeProduct(t, body => {
    const { call, context, results } = modelTurn(body);
    seen.push(context.current_request);
    if (context.current_request === "New task") return answer("Ready");
    if (!results.length) return call("start", "spawn_agent", { name: "read", task: "Read a receipt." });
    return call("wait", "wait_agent", { name: "read" });
  }, {
    apiEnv: { HYPERBOT_MAX_ACTIVE_RUNS: "1" },
    configure: async ({ directory }) => ({
      HYPERBOT_PROFILE: await usageProfile(directory, { server: [{ period: "task", calls: 2 }] }),
    }),
  });
  const bot = await client.createBot("Coordinator", "Use one specialist.");
  const chat = await client.createConversation(bot.id);
  const run = await client.sendMessage(chat.id, "Check the receipt", randomUUID());
  const final = await client.waitForRun(run.id, undefined, t.signal);
  assert.equal(final.error, "model_budget_exceeded");
  const { client: next } = await boot({ replaceWorker: true });
  const [child] = await next.listSubagents(run.id);
  assert.equal(child.error, "model_budget_exceeded");
  const { totals, byRun } = await next.runUsage(run.id, 0);
  assert.deepEqual([totals.calls, totals.deniedCalls], [2, 2]);
  assert.equal(byRun.find(row => row.runId === child.id).calls, 0);
  assert.equal(seen.length, 2);
  const other = await next.createRun(bot.id, "New task", randomUUID());
  assert.equal((await next.waitForRun(other.id, undefined, t.signal)).output, "Ready");
});

test("extended admissions apply only to private checkpoints and each call ID is charged once", async t => {
  const path = join(await testDirectory(t, "checkpoint-budget-"), "state.sqlite");
  const store = new Store(path);
  const botId = store.createBot("Analyst", "Record findings").id;
  const runId = store.enqueue(botId, null, "Continue reading", randomUUID()).run.id;
  store.close();
  const db = new Sqlite(path);
  t.after(() => db.close());
  const usage = new ModelUsageStore(db);
  for (const [purpose, checkpoint, hostLimit, max] of [
    ["agent", true, undefined, 12], ["memory_capture", true, undefined, 12],
    ["context_compaction", false, undefined, 12], ["context_compaction", true, 500, 12],
    ["context_compaction", true, undefined, 32],
  ]) {
    const execution = randomUUID();
    const admit = id => db.transaction(() => usage.admit({
      runId, botId, modelId: "small", attempt: 0, purpose, userId: "local-owner", appId: null, automated: false,
    }, execution, String(id), Date.now(), false, hostLimit, checkpoint));
    for (let i = 0; i < max; i++) assert.equal(admit(i), true);
    assert.equal(admit(max), false);
    assert.equal(admit(0), true);
    assert.equal(admit(max), false);
  }
  assert.equal(usage.forRun(runId, 0).totals.calls, 80);
});

test("weekly call and token caps survive restart and reset at Monday UTC in all scopes", async t => {
  const { modelCapsPlugin } = await import("../../packages/usage/dist/index.js");
  const path = join(await testDirectory(t, "weekly-"), "state.sqlite");
  const store = new Store(path);
  const botId = store.createBot("Clerk", "Verify").id;
  const runId = store.enqueue(botId, null, "Verify", randomUUID()).run.id;
  store.close();
  const scope = { runId, botId, modelId: "main", attempt: 0, purpose: "agent", userId: "local-owner", appId: null, automated: false };
  let monday = Date.parse("2027-01-04T00:00:00.000Z");
  for (const [target, id] of [["server"], ["users", scope.userId], ["bots", botId], ["models", scope.modelId]]) {
    for (const cap of [{ calls: 1 }, { tokens: 7 }]) {
      const limits = [{ period: "week", ...cap }];
      let policy;
      modelCapsPlugin({ [target]: id ? { [id]: limits } : limits }).activate({ provide: (_, value) => { policy = value; } });
      const execution = randomUUID();
      const admit = (call, now) => {
        const db = new Sqlite(path);
        try {
          const usage = new ModelUsageStore(db, policy);
          const ok = db.transaction(() => usage.admit(scope, execution, call, now));
          if (ok) usage.report(runId, execution, call, { status: "known", input_tokens: 4, output_tokens: 3 });
          return ok;
        } finally { db.close(); }
      };
      assert.equal(admit("first", monday - 7 * 86400000), true);
      assert.equal(admit("sunday", monday - 1), false);
      assert.equal(admit("monday", monday), true);
      monday += 14 * 86400000;
    }
  }
});

test("the state bridge attributes each helper without trusting a worker model ID", async t => {
  const { AgentStateBridge } = await import("../../packages/execution/dist/agent-state.js");
  const { localAdmin } = await import("../../packages/persistence/dist/access.js");
  const store = new Store(":memory:");
  t.after(() => store.close());
  store.configureMemoryCapture({ id: "native", version: "1" });
  const bot = store.createBot("Analyst", "Help.");
  store.setMemoryCapture(bot.id, true);
  const chat = store.createConversation(bot.id, localAdmin.userId);
  const { run } = store.enqueue(bot.id, chat.id, "I always prefer numbered lists.", randomUUID());
  const lease = store.claim();
  const routes = { replyOpening: "fast", roomRouting: "judge", memoryExtraction: "memory", compactionFallback: "short" };
  const bridge = new AgentStateBridge(store, () => ({ port: 4321 }), undefined, routes);
  const agent = bridge.open(lease, localAdmin.userId, () => []);
  assert.deepEqual(agent.grant.auxiliaryModels, routes);
  const admit = (handle, modelCallId, auxiliary) => bridge.apply("Bearer " + handle.grant.token,
    { operation: "admit", modelCallId, ...(auxiliary && { auxiliary }) });
  assert.equal(admit(agent, "opening", "reply_opening"), true);
  assert.equal(admit(agent, "judge", "room_routing"), true);
  assert.equal(admit(agent, "wrong", "compaction_fallback"), false);
  assert.equal(admit(agent, "response"), true);
  const checkpoint = bridge.openBudget({ claim: lease, summaryModelId: "main" });
  assert.equal(admit(checkpoint, "aligned"), true);
  assert.equal(admit(checkpoint, "rolling", "compaction_fallback"), true);
  checkpoint.close();
  agent.close();
  store.finish(run.id, "succeeded", "OK", null);
  store.releaseRunLease(lease);
  const memory = bridge.openBudget({ job: store.claimMemoryCapture() });
  assert.equal(admit(memory, "extract"), true);
  assert.equal(admit(memory, "review"), true);
  memory.close();
  const calls = store.db.prepare("SELECT call_id, model_id FROM agent_model_calls").all();
  assert.deepEqual(Object.fromEntries(calls.map(r => [r.call_id, r.model_id])), {
    opening: "fast", judge: "judge", response: null, aligned: "main", rolling: "short", extract: "memory", review: "memory",
  });
});

test("optional room routing leaves room for participation and the response", async t => {
  const path = join(await testDirectory(t, "room-budget-"), "state.sqlite");
  const store = new Store(path);
  const botId = store.createBot("Host", "Speak").id;
  const runId = store.enqueue(botId, null, "Discuss", randomUUID()).run.id;
  store.close();
  const db = new Sqlite(path);
  t.after(() => db.close());
  const usage = new ModelUsageStore(db);
  const scope = { runId, botId, modelId: "main", attempt: 0, purpose: "agent", userId: "local-owner", appId: null, automated: false };
  const admit = (id, budget, auxiliary = false) => db.transaction(() =>
    usage.admit(scope, "execution", id, Date.now(), auxiliary, budget));
  assert.equal(admit("skip", 2, "room_routing"), false);
  assert.equal(admit("route", 3, "room_routing"), true);
  assert.equal(admit("participation", 3), true);
  assert.equal(admit("answer", 3), true);
  assert.equal(usage.forRun(runId, 0).totals.calls, 3);
});
