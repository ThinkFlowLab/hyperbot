import test from "node:test";
import assert from "node:assert/strict";
import { setTimeout as sleep } from "node:timers/promises";
import { Store } from "../../packages/persistence/dist/store.js";
import { persistenceServices } from "../../packages/persistence/dist/ports.js";
import { scheduleChecksPlugin } from "../../packages/automation/dist/index.js";
import { activatePlugins } from "../../packages/runtime/dist/index.js";
import { createApi } from "../../packages/http/dist/api.js";
import { KeywordMemories, RecentTurns } from "../../packages/core/dist/index.js";
import { HyperbotClient } from "../../packages/sdk/dist/index.js";

test("approved checks run through SDK and polling without model calls or chat messages on a quiet day", { timeout: 15000 }, async t => {
  const store = new Store(":memory:");
  const token = "fixture-monitor-operator";
  let now = Date.parse("2027-01-01T00:00Z");
  let calls = 0, grant = true, change = false;
  const host = await activatePlugins([{ id: "store", version: "1", provides: [persistenceServices.store],
    activate: host => host.provide(persistenceServices.store, store) }, scheduleChecksPlugin(new Map([
      ["issues", { effect: "read", granted: () => grant,
        snapshot: () => change ? { prompt: "Review update", key: "77" } : { wake: false, summary: "No issues" } }],
      ["offline", { effect: "read", granted: () => { throw new Error("offline"); }, snapshot: () => assert.fail() }],
      ["hidden", { effect: "read", granted: () => false, snapshot: () => assert.fail() }],
    ]))]);
  const api = createApi({ store, token, clock: () => now, schedulePollMs: 20, memories: store, logger: false,
    retriever: new KeywordMemories(), compressor: new RecentTurns(),
    runtime: { async execute({ runId }) { calls++; return { protocol: 1, runId, output: "Ready" }; } } });
  t.after(async () => { await host.close(); await api.close(); });
  const client = new HyperbotClient(await api.listen({ host: "127.0.0.1", port: 0 }), token);
  const bot = await client.createBot("Watcher", "Monitor");
  const chat = await client.createConversation(bot.id);
  const { id } = await client.createSchedule({ name: "Monitor", botId: bot.id, conversationId: chat.id,
    instruction: "Review", cadence: "daily", startAtLocal: "2027-01-01T00:01", timeZone: "UTC" });
  const check = async () => (await client.listSchedules({ includeLatest: true }))[0].check;
  assert.deepEqual((await check()).available, ["issues"]);
  await assert.rejects(client.setScheduleCheck(id, ["issues"], false), { status: 403 });
  await assert.rejects(client.setScheduleCheck(id, ["hidden"], true), { status: 400 });
  assert.deepEqual(await client.testScheduleCheck(id, ["issues"]), { wake: false, summary: "No issues" });
  assert.equal((await check()).configured, undefined);
  await client.setScheduleCheck(id, ["issues"], true);
  now += 60000;
  const signal = AbortSignal.timeout(7000);
  while ((await check()).configured.checks !== 1) await sleep(20, undefined, { signal });
  assert.equal(calls, 0);
  assert.deepEqual(await client.listRuns(chat.id), []);
  change = true;
  assert.equal((await client.testScheduleCheck(id, ["issues"])).wake, true);
  assert.equal((await check()).configured.wakes, 0);
  now += 86400000;
  while (!calls) await sleep(20, undefined, { signal });
  assert.equal(calls, 1);
  assert.equal((await check()).configured.wakes, 1);
  assert.equal((await client.testScheduleCheck(id, ["issues"])).wake, false);
  grant = false;
  await assert.rejects(client.testScheduleCheck(id, ["issues"]), { status: 400 });
  assert.equal((await client.setScheduleCheck(id, null, true)).check.configured, undefined);
});
