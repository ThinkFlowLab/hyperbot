import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import { localAdmin } from "../packages/persistence/dist/access.js";
import { Store } from "../packages/persistence/dist/store.js";
import { idleMemoryCapturePlugin, memoryCaptureRunnerPlugin } from "../packages/execution/dist/index.js";

test("idle consolidation defers per Bot, survives interruptions and respects revocation", t => {
  assert.deepEqual(idleMemoryCapturePlugin().provides, memoryCaptureRunnerPlugin.provides);
  assert.throws(() => idleMemoryCapturePlugin(-1), RangeError);
  t.mock.timers.enable({ apis:["Date"], now: Date.now() });
  const store = new Store(":memory:");
  t.after(() => store.close());
  store.configureMemoryCapture({ id: "native", version: "1" });
  function completed() {
    const bot = store.createBot("Private", "Help.");
    const chat = store.createConversation(bot.id, localAdmin.userId);
    store.setMemoryCapture(bot.id, true);
    const { run } = store.enqueue(bot.id, chat.id, "I always prefer numbered lists.", randomUUID(), localAdmin);
    const lease = store.claim();
    store.finish(run.id, "succeeded", "OK", null);
    store.releaseRunLease(lease);
    return run;
  }
  const first = completed();
  assert.equal(store.claimMemoryCapture(60000), undefined);
  t.mock.timers.tick(60001);
  const recent = completed();
  const job = store.claimMemoryCapture(60000);
  assert.equal(job.runId, first.id);
  store.finishMemoryCapture(job, 0);
  const resumed = store.claimMemoryCapture(60000);
  assert.equal(resumed.runId, first.id);
  assert.equal(resumed.attempts, 2);
  store.finishMemoryCapture(resumed);
  assert.equal(store.claimMemoryCapture(60000), undefined);
  store.setMemoryEnabled(recent.botId, false);
  t.mock.timers.tick(60001);
  store.setMemoryEnabled(recent.botId, true);
  assert.equal(store.claimMemoryCapture(60000), undefined);
});

test("the replacement plugin processes each pending source once via the installed extractor", async t => {
  const { activatePlugins } = await import("../packages/runtime/dist/index.js");
  const { agentServices } = await import("../packages/core/dist/index.js");
  const { persistenceServices } = await import("../packages/persistence/dist/ports.js");
  const { executionServices } = await import("../packages/execution/dist/index.js");
  const store = new Store(":memory:");
  t.after(() => store.close());
  let calls = 0;
  const plugins = await activatePlugins([idleMemoryCapturePlugin(1), {
    id: "fixture-storage", version: "1",
    provides: [persistenceServices.store, persistenceServices.memories, agentServices.memoryCapture],
    activate(host) {
      host.provide(persistenceServices.store, store);
      host.provide(persistenceServices.memories, store);
      host.provide(agentServices.memoryCapture, {
        id: "test-capture", version: "1", async extract(text) { calls++; return [text]; },
      });
    },
  }]);
  t.after(() => plugins.close());
  const runner = plugins.require(executionServices.memoryCaptureRunner)({ report: () => assert.fail() });
  const bot = store.createBot("Guide", "Assist.");
  store.setMemoryCapture(bot.id, true);
  const chat = store.createConversation(bot.id, localAdmin.userId);
  const { run } = store.enqueue(bot.id, chat.id, "I prefer diagrams.", randomUUID(), localAdmin);
  const lease = store.claim();
  store.finish(run.id, "succeeded", "Understood", null);
  store.releaseRunLease(lease);
  const { setTimeout: wait } = await import("node:timers/promises");
  await wait(8);
  runner.start();
  for (let i = 0; i < 100 && !store.listMemories(bot.id).length; i++) await wait(10);
  await plugins.close();
  assert.equal(calls, 1);
  assert.equal(store.listMemories(bot.id)[0].createdFrom.runId, run.id);
});
