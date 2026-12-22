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

test("missed durable changes get one scoped recheck and still require conflict review", async t => {
  const { createMemoryCaptureRunner } = await import("../packages/execution/dist/index.js");
  const { setTimeout: wait } = await import("node:timers/promises");
  const store = new Store(":memory:");
  t.after(() => store.close());
  const bot = store.createBot("Guide", "Assist.");
  store.setMemoryCapture(bot.id, true);
  const chat = store.createConversation(bot.id, localAdmin.userId);
  const initial = "我的默认窗口是下午。", change = "我的默认窗口改为清晨。";
  const ignored = "我的默认窗口改为周末。", reports = [], extracted = [];
  let reviewed = 0, closed = 0;
  const runner = createMemoryCaptureRunner(store, store, {
    id: "capture", version: "1",
    async extract(text, signal, model, grant) {
      extracted.push(text);
      if (text === initial || text === change) return [text, "invented"];
      return [];
    },
    async review(text, existing) {
      reviewed++;
      assert.equal(text, change);
      assert.deepEqual(existing, [initial]);
      return { kind: "replace", index: 0 };
    },
  })({ report: id => reports.push(id), openBudget: () => ({ grant: {}, close: () => closed++ }) });
  t.after(() => runner.stop());
  function send(text) {
    const { run } = store.enqueue(bot.id, chat.id, text, randomUUID(), localAdmin);
    const lease = store.claim();
    store.finish(run.id, "succeeded", "OK", null);
    store.releaseRunLease(lease);
    return run.id;
  }
  send(initial);
  const correction = send(change + "我喜欢散步。这次改为晚上。");
  const unresolved = send(ignored);
  runner.start();
  for (let i = 0; i < 100 && closed < 3; i++) await wait(10);
  assert.equal(closed, 3);
  assert.deepEqual(extracted, [initial, change + "\n我喜欢散步。", change, ignored, ignored]);
  assert.deepEqual(reports, [unresolved]);
  assert.equal(reviewed, 1);
  const notes = store.listMemories(bot.id);
  assert.deepEqual(notes.map(m => [m.text, m.version, m.updatedFrom.runId]), [[change, 2, correction]]);
});

test("idle capture keeps the original private request and excludes steering and quoted corrections", t => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const store = new Store(":memory:");
  t.after(() => store.close());
  store.configureMemoryCapture({ id: "native", version: "1" });
  const bot = store.createBot("Guide", "Help.");
  store.setMemoryCapture(bot.id, true);
  const chat = store.createConversation(bot.id, localAdmin.userId);
  const send = (text, options) => store.enqueue(bot.id, chat.id, text, randomUUID(), localAdmin, options).run;
  function finish(run, state = "succeeded") {
    const lease = store.claim();
    store.finish(run.id, state, state === "succeeded" ? "OK" : null, state === "failed" ? "execution_failed" : null);
    store.releaseRunLease(lease);
    t.mock.timers.tick(60001);
  }
  const first = send("I always prefer trains.");
  const active = store.claim();
  const steering = store.steerConversation(chat.id, false, localAdmin, randomUUID(), "Correction: I always prefer buses.", [], () => true);
  assert.equal(steering.dispatch.steering.runId, first.id);
  assert.equal(store.claimMemoryCapture(60000), undefined);
  store.finish(first.id, "succeeded", "OK", null);
  store.releaseRunLease(active);
  t.mock.timers.tick(60001);
  const job = store.claimMemoryCapture(60000);
  assert.equal(job.runId, first.id);
  assert.equal(store.memoryCaptureSource(job.runId).message, "I always prefer trains.");
  store.finishMemoryCapture(job);
  assert.equal(store.claimMemoryCapture(60000), undefined);

  function excluded(run, state) {
    finish(run, state);
    assert.equal(store.memoryCaptureSource(run.id), undefined);
    assert.equal(store.claimMemoryCapture(60000), undefined);
  }
  excluded(send("I always prefer buses.", { replyToMessageId: steering.dispatch.message.id }));
  excluded(send("I always prefer ferries."), "failed");
  const { file } = store.saveUpload({ put() {} }, localAdmin, randomUUID(), null, "note.txt", Buffer.from("data"));
  excluded(send("I always travel alone.", { artifactIds: [file.id] }));
  const group = store.groups.create("Team", localAdmin.userId);
  store.groups.addMember(group.id, "bot", bot.id);
  excluded(store.postGroup(group.id, "I always prefer walking.", [bot.id], null, randomUUID(), localAdmin).dispatch.runs[0]);
});

test("owner decisions on either write tool exclude the turn from automatic capture", async t => {
  const { createApi } = await import("../packages/http/dist/api.js");
  const { HyperbotClient } = await import("../packages/sdk/dist/index.js");
  const { KeywordMemories, RecentTurns } = await import("../packages/core/dist/index.js");
  const { setTimeout: sleep } = await import("node:timers/promises");
  const store = new Store(":memory:");
  const token = randomUUID();
  const proposal = "propose_bot_memory", revision = "revise_bot_memory";
  let tool, note;
  const app = createApi({ store, token, memories: store, compressor: new RecentTurns(), retriever: new KeywordMemories(),
    runtime: {
      async execute({ runId }) {
        const parameters = { text: "Prefer short captions.", ...(tool === revision && {
          memory_id: note.id, expected_version: note.version }) };
        return { protocol: 1, runId, continuation: "owner", tools: [
          { name: tool, callId: "save", interruptId: "approval", parameters },
        ] };
      },
      async resume(runId) { return { protocol: 1, runId, output: "Done." }; },
    },
  });
  t.after(() => app.close());
  store.configureMemoryCapture({ id: "fixture", version: "1" });
  const client = new HyperbotClient(await app.listen({ host: "127.0.0.1", port: 0 }), token);
  const bot = await client.createBot("Guide", "Assist.", { enabledTools: [proposal, revision] });
  store.setMemoryCapture(bot.id, true);
  const chat = await client.createConversation(bot.id);
  for (const [name, decision] of [[proposal, "deny"], [proposal, "approve"], [revision, "deny"], [proposal, "approve"]]) {
    tool = name;
    const run = await client.sendMessage(chat.id, "I always prefer short captions.", randomUUID());
    const signal = AbortSignal.timeout(6000);
    let action;
    while (!(action = (await client.listActions(run.id))[0])) await sleep(20, undefined, { signal });
    assert.equal(action.toolName, name);
    await client.resolveAction(action.id, { decision });
    assert.equal((await client.waitForRun(run.id, undefined, signal)).state, "succeeded");
    assert.equal(store.memoryCaptureSource(run.id), undefined);
    assert.equal(store.claimMemoryCapture(0), undefined);
    const notes = await client.listMemories(bot.id);
    assert.equal(notes.length, note || decision === "approve" ? 1 : 0);
    note = notes[0];
  }
});
