import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { nativeProduct, modelTurn, answer } from "../../apps/chat/test/advanced-product-native-fixture.mjs";

test("session cache covers only reported main input and keeps provider zeros separate from missing data", { timeout: 35000 }, async t => {
  let index = 0;
  const { client } = await nativeProduct(t, () => {
    const cached = [0, 60, undefined, 15, 20][index++];
    const input = index === 1 ? 50 : 100;
    return { ...answer("Noted."), usage: { prompt_tokens: input, completion_tokens: 4, total_tokens: input + 4,
      ...(cached === undefined ? {} : { prompt_cache_hit_tokens: cached, prompt_cache_miss_tokens: input - cached }) } };
  }, { models: ["gpt-4o", "gpt-3.5-turbo"], workerEnv: { HYPERBOT_MODEL: "gpt-4o" } });
  const bot = await client.createBot("Analyst", "Keep data private.");
  const a = await client.createConversation(bot.id);
  const b = await client.createConversation(bot.id);
  for (const chat of [a, a, a, b, a]) {
    if (index === 4) await client.updateBot(bot.id, { modelId: "gpt-3.5-turbo" });
    const run = await client.sendMessage(chat.id, "Note the latest record " + index, randomUUID());
    assert.equal((await client.waitForRun(run.id, undefined, t.signal)).state, "succeeded");
  }
  const { cache, totals } = await client.usage({ conversationId: a.id, groupBy: "purpose" });
  assert.equal(totals.cachedInputTokens, null);
  assert.equal(cache.calls, 4);
  assert.equal(cache.measuredCalls, 3);
  assert.equal(cache.cachedInputTokens, 80);
  assert.equal(cache.uncachedInputTokens, 170);
  assert.equal(cache.hitRatio, 80 / 250);
  assert.equal(cache.changes.model, 1);
  assert.equal(cache.byModelPurpose.length, 2);
  assert.equal((await client.usage({ conversationId: b.id })).cache.cachedInputTokens, 15);
  assert.equal((await client.usage({ conversationId: randomUUID() })).cache.hitRatio, null);
  await assert.rejects(client.usage({ conversationId: "" }), { status: 400 });
});

test("16K pressure preserves the first decision on every tool return and reuses the main prefix for compaction", { timeout: 60000 }, async t => {
  const calls = [];
  let i;
  const { client } = await nativeProduct(t, body => {
    const { call, results } = modelTurn(body);
    const summary = body.messages.at(-1).content?.includes("Respond with TEXT ONLY");
    const text = JSON.stringify(body.messages);
    calls.push({ i, summary, returned: !!results.length, marker: text.includes("EARLY-1"), tools: body.tools,
      system: body.messages[0], messages: body.messages });
    const reply = summary ? answer(text.includes("EARLY-1") ? "<summary>EARLY-1 record.</summary>" : "<summary>No marker.</summary>") :
      !results.length && i % 4 === 0 ? call("tool-" + i, "search_sessions", { query: "R78" }) :
        answer("Record " + i + " " + Array.from({ length: 110 }, (_, k) => "Item " + i + " reference " + k + ".").join(" "));
    return { ...reply, usage: { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110, prompt_tokens_details: { cached_tokens: 30 } } };
  }, { workerEnv: { HYPERBOT_MODEL: "gpt-3.5-turbo" } });
  const bot = await client.createBot("Researcher", "Read prior records.");
  const chat = await client.createConversation(bot.id);
  for (i = 1; i <= 27; i++) {
    const run = await client.sendMessage(chat.id, i === 1 ? "Start EARLY-1" : "Read record " + i, randomUUID());
    const result = await client.waitForRun(run.id, undefined, t.signal);
    assert.equal(result.state, "succeeded", result.error);
  }
  assert.equal(calls.filter(c => c.returned).length, 6);
  assert.ok(calls.every(c => c.marker));
  const summaries = calls.filter(c => c.summary);
  assert.ok(summaries.length > 0);
  for (const row of summaries) {
    const prior = calls[calls.indexOf(row) - 1];
    assert.deepEqual(row.tools, prior.tools);
    assert.deepEqual(row.system, prior.system);
    assert.ok(prior.messages[1].content.startsWith(row.messages[1].content.slice(0, -2)));
    assert.ok(!JSON.stringify(row.messages).includes("Read record " + row.i + '"'));
  }
  const { cache } = await client.usage({ conversationId: chat.id });
  assert.equal(cache.calls, 33);
  assert.equal(cache.changes.compactions, summaries.length);
  assert.equal(cache.changes.system, 0);
  assert.equal(cache.changes.tools, 0);
  assert.equal(cache.byModelPurpose.find(b => b.purpose === "context_compaction").calls, summaries.length);
});

test("a summary tool request cannot dispatch or publish a digest", { timeout: 45000 }, async t => {
  let summaries = 0, dispatches = 0, main = 0;
  const { client } = await nativeProduct(t, body => {
    const turn = modelTurn(body);
    if (body.messages.at(-1).content?.includes("Respond with TEXT ONLY")) {
      summaries++;
      return { ...turn.call("forbidden", "search_sessions", { query: "private" }),
        content: "<summary>REJECTED</summary>" };
    }
    dispatches += turn.results.length;
    main++;
    return answer("Record " + main + " " + Array.from({ length: 140 }, (_, i) => "Marker " + main + " reference " + i + ".").join(" "));
  }, { workerEnv: { HYPERBOT_MODEL: "gpt-3.5-turbo" } });
  const bot = await client.createBot("Analyst", "Read the supplied record.");
  const chat = await client.createConversation(bot.id);
  let snapshot;
  for (let i = 0; i < 15 && !summaries; i++) {
    const run = await client.sendMessage(chat.id, "Review record " + i, randomUUID());
    const result = await client.waitForRun(run.id, undefined, t.signal);
    assert.equal(result.state, "succeeded", JSON.stringify({ i, summaries, main, error: result.error }));
    snapshot = await client.runContext(run.id);
  }
  assert.equal(summaries, 1);
  assert.equal(dispatches, 0);
  assert.equal(snapshot.fallbackFrom.id, "agent-core-full-compact");
  assert.doesNotMatch(JSON.stringify(snapshot), /REJECTED/);
  assert.equal((await client.usage({ conversationId: chat.id })).cache.calls, main);
});

test("conversation totals include private specialist usage without changing the coordinator cache", { timeout: 40000 }, async t => {
  const { client, directory } = await nativeProduct(t, body => {
    const { call, results, context } = modelTurn(body);
    const child = context.current_request.includes("private research");
    const message = child ? answer("Found 42.") :
      !results.length ? call("lookup", "spawn_agent", { name: "lookup", role: "research", task: "Find the count." }) :
      results.length === 1 ? call("wait", "wait_agent", { name: "lookup" }) : answer("Total 42.");
    const input = child ? 200 : 100;
    return { ...message, usage: { prompt_tokens: input, completion_tokens: 4, total_tokens: input + 4,
      prompt_tokens_details: { cached_tokens: child ? 40 : 10 } } };
  });
  const bot = await client.createBot("Counter", "Delegate the count.");
  const chat = await client.createConversation(bot.id);
  const run = await client.sendMessage(chat.id, "Check the count.", randomUUID());
  assert.equal((await client.waitForRun(run.id, undefined, t.signal)).output, "Total 42.");
  const [child] = await client.listSubagents(run.id);
  assert.equal(child.state, "succeeded");
  const db = new DatabaseSync(join(directory, "state.sqlite"));
  try {
    db.prepare("UPDATE agent_model_calls SET model_id = 'specialist' WHERE run_id = ?").run(child.id);
    db.prepare(`INSERT INTO agent_model_calls(run_id,execution_id,call_id,attempt,purpose,model_id,started_at,denied)
      VALUES (?, 'fixture', 'denied', 0, 'agent', 'specialist', ?, 1)`).run(child.id, Date.now());
  } finally { db.close(); }
  const query = { conversationId: chat.id, groupBy: "model" };
  const report = await client.usage(query);
  const task = await client.runUsage(run.id);
  assert.deepEqual(report.totals, task.totals);
  assert.deepEqual(report.buckets, task.byModel);
  const specialist = report.buckets.find(row => row.key === "specialist");
  assert.deepEqual([specialist.inputTokens, specialist.outputTokens, specialist.cachedInputTokens, specialist.deniedCalls], [200, 4, 40, 1]);
  assert.equal(report.cache.calls, 3);
  assert.deepEqual(report.cache.changes, { model: 0, system: 0, tools: 0, compactions: 0 });
  assert.equal(report.cache.byModelPurpose.find(row => row.model === "specialist").cachedInputTokens, 40);
  const other = await client.createBot("Other", "Keep separate.");
  for (const filter of [{ botId: other.id }, { conversationId: (await client.createConversation(bot.id)).id }]) {
    const isolated = await client.usage({ ...query, ...filter });
    assert.equal(isolated.totals.calls + isolated.totals.deniedCalls, 0);
    assert.deepEqual(isolated.cache.byModelPurpose, []);
  }

  // Simulate inconsistent legacy links. Both ends must remain in scope.
  const legacy = new DatabaseSync(join(directory, "state.sqlite"));
  try {
    legacy.exec("INSERT INTO applications(id, name, scopes) VALUES ('foreign', 'Foreign', '[]')");
    const bind = legacy.prepare("UPDATE runs SET application_id = ? WHERE id = ?");
    bind.run("foreign", child.id);
    const direct = (await client.usage(query)).totals;
    assert.deepEqual([direct.calls, direct.deniedCalls, direct.inputTokens], [3, 0, 300]);
    bind.run(null, child.id);
    legacy.prepare("UPDATE runs SET owner_id = 'another-owner' WHERE id = ?").run(run.id);
    const hidden = await client.usage(query);
    assert.equal(hidden.totals.calls + hidden.totals.deniedCalls, 0);
    assert.deepEqual(hidden.cache.byModelPurpose, []);
  } finally { legacy.close(); }
});
