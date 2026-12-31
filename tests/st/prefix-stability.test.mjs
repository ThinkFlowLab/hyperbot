import { historyOf, historyPrefix } from "../support/bot-call.mjs";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { answer, modelTurn, nativeProduct } from "../../apps/chat/test/advanced-product-native-fixture.mjs";
import { skillFixture } from "../support/skills.mjs";

test("a refreshed Skill changes the next prefix but cannot execute under its old binding", { timeout: 45_000 }, async t => {
  let bot, file;
  const prefixes = [];
  const results = [];
  const { client } = await nativeProduct(t, async body => {
    prefixes.push(JSON.stringify([body.messages.filter(m => m.role === "system"), body.tools]));
    const turn = modelTurn(body);
    if (prefixes.length === 1) {
      await writeFile(file, "---\nname: status-report\ndescription: Updated instructions.\n---\nPRIVATE-NEW-BODY");
      return turn.call("old-binding", "read_skill", { name: "status-report" });
    }
    results.push(turn.results);
    return answer("Done.");
  }, {
    async configure({ directory }) {
      const fixture = await skillFixture(directory, "original");
      bot = fixture.allowed;
      file = join(directory, "SKILL.md");
      return { HYPERBOT_DB: fixture.database, HYPERBOT_PROFILE: fixture.profile };
    },
  });
  const ask = async () => {
    const run = await client.createRun(bot.id, "Give me a status report.", randomUUID());
    assert.equal((await client.waitForRun(run.id, undefined, t.signal)).output, "Done.");
  };
  await ask();
  assert.equal(prefixes.length, 2);
  assert.match(prefixes[0], /Provide the single required output/);
  assert.equal(prefixes[1], prefixes[0]);
  assert.doesNotMatch(JSON.stringify(results), /PRIVATE-NEW-BODY/);
  assert.match(JSON.stringify(results), /unavailable|denied|invalid/i);
  await ask();
  assert.match(prefixes[2], /Updated instructions/);
  assert.notEqual(prefixes[2], prefixes[0]);
});

test("prefix diagnostics count retried declarations and exclude volatile context and other runs", async () => {
  const { Sqlite } = await import("../../packages/persistence/dist/database.js");
  const { prefixInvalidations } = await import("../../packages/persistence/dist/run-diagnostics.js");
  const db = new Sqlite(":memory:");
  try {
    db.exec("CREATE TABLE agent_requests(run_id TEXT, attempt INTEGER, body TEXT)");
    const insert = db.prepare("INSERT INTO agent_requests VALUES (?, ?, ?)");
    const request = { bot: { instructions: "fixed" }, tools: [{ name: "read" }] };
    insert.run("a", 0, JSON.stringify(request));
    insert.run("b", 0, JSON.stringify({ bot: { instructions: "other" } }));
    insert.run("a", 1, JSON.stringify({ ...request, input: "again", memories: ["new"] }));
    insert.run("a", 2, JSON.stringify({ ...request, tools: [] }));
    insert.run("a", 3, JSON.stringify(request));
    assert.deepEqual([0, 1, 2, 3].map(attempt => prefixInvalidations(db, "a", attempt)), [0, 0, 1, 2]);
  } finally { db.close(); }
});

test("a changing private request keeps shared conversation bytes in the provider prefix", { timeout: 45_000 }, async t => {
  const requests = [];
  const { client } = await nativeProduct(t, body => {
    requests.push(body);
    return answer("Reviewed.");
  });
  const bot = await client.createBot("Reader", "Review the record.");
  const chat = await client.createConversation(bot.id);
  const other = await client.createConversation(bot.id);
  const record = "Record A77 " + "核对".repeat(350);
  async function send(room, input) {
    const run = await client.sendMessage(room.id, input, randomUUID());
    assert.equal((await client.waitForRun(run.id, undefined, t.signal)).output, "Reviewed.");
  }
  await send(chat, record);
  await send(chat, "Which section needs revision?");
  await send(chat, "Explain the first entry.");
  await send(other, "Summarize this new conversation.");
  assert.equal(requests.length, 4);
  const [, first, next, isolated] = requests;
  assert.deepEqual(first.tools, next.tools);
  assert.deepEqual(first.messages.slice(0, -2), next.messages.slice(0, first.messages.length - 2));
  assert(!JSON.stringify(isolated).includes("Record A77"));
  const pair = [first, next].map(body => {
    const [header, current] = body.messages.slice(-2);
    const background = historyPrefix(body.messages);
    assert.deepEqual(background.slice(1, 3).map(m => m.role), ["user", "assistant"]);
    assert.equal(background[1].content, record);
    assert.match(header.content, /request_id.*execution_id/);
    const history = historyOf(body.messages);
    const { current_request, bot_notes } = JSON.parse(current.content);
    assert.deepEqual(JSON.parse(current.content), { current_request, bot_notes: [] });
    const data = { current_request, ...history, bot_notes };
    return { header: header.content, data, prefix: JSON.stringify(background) };
  });
  assert.notEqual(pair[0].header, pair[1].header);
  const before = pair.map(({ header, data }) => header + JSON.stringify(data));
  const [a, b] = pair.map(item => item.data);
  assert.equal(a.current_request, "Which section needs revision?");
  assert.equal(b.current_request, "Explain the first entry.");
  assert.deepEqual(a.prior_turns, [{ input: record, output: "Reviewed." }]);
  assert.deepEqual(b.prior_turns, [...a.prior_turns, { input: a.current_request, output: "Reviewed." }]);
  function common(texts) {
    const [x, y] = texts.map(text => Buffer.from(text));
    let i = 0;
    while (i < x.length && x[i] === y[i]) i++;
    return i;
  }
  const after = pair.map(item => item.prefix);
  t.diagnostic(`Shared user content in bytes: ${common(before)} before, ${common(after)} now`);
  assert(common(after) >= common(before) + Buffer.byteLength(record));
});

test("history layout comparisons keep warmup costs and reject missing cache evidence", async () => {
  const { prefixUsage } = await import("../support/prefix-usage.mjs");
  const row = { calls: 1, measuredCalls: 1, inputTokens: 20, cachedInputTokens: 0, outputTokens: 1 };
  const last = { ...row, cachedInputTokens: 10 };
  assert.deepEqual(prefixUsage([row, row, last]), {
    final: { input: 20, cached: 10, output: 1, weightedTenths: 140 },
    full: { input: 60, cached: 10, output: 3, weightedTenths: 600 },
  });
  for (const change of [{ measuredCalls: 0 }, { calls: 2 }, { cachedInputTokens: null },
    { cachedInputTokens: 21 }, { outputTokens: -1 }]) {
    assert.throws(() => prefixUsage([row, { ...row, ...change }, last]));
  }
});

test("the native window plugin can opt out without disabling conversation history", { timeout: 45_000 }, async t => {
  const { writeProfile } = await import("../support/profiles.mjs");
  const calls = [];
  const { client } = await nativeProduct(t, body => {
    calls.push(body.messages);
    return answer("Recorded.");
  }, { async configure({ directory }) {
    const file = join(directory, "window-off.mjs");
    await writeFile(file, `import { nativeWindowPlugin } from ${JSON.stringify(new URL("../../packages/agent-core/dist/index.js", import.meta.url).href)};
      export default { apiVersion: 1, id: "window-off", version: "1", plugins: [nativeWindowPlugin("off")] };`);
    return { HYPERBOT_PROFILE: await writeProfile(directory, [file]) };
  } });
  const bot = await client.createBot("Profile", "Help.");
  const chat = await client.createConversation(bot.id);
  for (const text of ["Note XR77", "Recall the previous note"]) {
    const run = await client.sendMessage(chat.id, text, randomUUID());
    assert.equal((await client.waitForRun(run.id, undefined, t.signal)).state, "succeeded");
  }
  assert.match(JSON.stringify(calls.at(-1)), /XR77/);
  assert.doesNotMatch(JSON.stringify(calls), /Proactive window switching is currently disabled/);
});

test("warm history retains at least 95 percent of the token-weighted baseline", async () => {
  const { warmCacheRates } = await import("../support/prefix-usage.mjs");
  const rows = [
    { pair: 0, enabled: 0, final: { input: 100, cached: 100 } },
    { pair: 0, enabled: 1, final: { input: 100, cached: 20 } },
    { pair: 1, enabled: 1, final: { input: 900, cached: 740 } },
    { pair: 1, enabled: 0, final: { input: 900, cached: 700 } },
  ];
  assert.deepEqual(warmCacheRates(rows), { baseline: 0.8, current: 0.76, retained: true });
  rows[2].final.cached--;
  assert.equal(warmCacheRates(rows).retained, false);
  assert.throws(() => warmCacheRates(rows.slice(1)), /both comparison/);
  for (const row of rows) row.final.cached = 0;
  assert.equal(warmCacheRates(rows).retained, false);
  rows[0].final.input = 0;
  assert.throws(() => warmCacheRates(rows), /Invalid/);
});

test("history delivery diagnostics include only the failed stage and bounded model reason", async () => {
  const { historyDelivery } = await import("../support/prefix-usage.mjs");
  const result = { lastModelFailure: "output_truncated", output: "private table", error: "provider body" };
  for (const reason of ["extra-request", "upstream", "auth", "limit"]) {
    assert.equal(historyDelivery({ lastModelFailure: "model_http_403" }, 0, 1, 3, 6, reason),
      "pair=0 layout=split turn=3 calls=6 failure=model_http_403 relay=" + reason);
  }
  assert.equal(historyDelivery(result, 0, 1, 2, 5), "pair=0 layout=split turn=2 calls=5 failure=output_truncated");
  assert.equal(historyDelivery({ ...result, lastModelFailure: "model_http_429 private" }, 1, 0, 1, 7, "provider response"),
    "pair=1 layout=inline turn=1 calls=7 failure=unclassified");
});
