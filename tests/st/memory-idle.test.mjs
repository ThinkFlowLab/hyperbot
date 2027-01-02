import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { testDirectory } from "../support/process.mjs";
import { localAdmin } from "../../packages/persistence/dist/access.js";
import { Store } from "../../packages/persistence/dist/store.js";
import { idleMemoryCapturePlugin, memoryCaptureRunnerPlugin } from "../../packages/execution/dist/index.js";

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
  const { activatePlugins } = await import("../../packages/runtime/dist/index.js");
  const { agentServices } = await import("../../packages/core/dist/index.js");
  const { persistenceServices } = await import("../../packages/persistence/dist/ports.js");
  const { executionServices } = await import("../../packages/execution/dist/index.js");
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

test("Agent Core receives the full turn and a rejection cannot be retried out of context", async t => {
  const { createMemoryCaptureRunner } = await import("../../packages/execution/dist/index.js");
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
      if (text === initial) return [text, "invented"];
      if (text.startsWith(change)) return [change, "invented"];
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
  send(ignored);
  runner.start();
  for (let i = 0; i < 100 && closed < 3; i++) await wait(10);
  assert.equal(closed, 3);
  assert.deepEqual(extracted, [initial, change + "\n我喜欢散步。\n这次改为晚上。", ignored]);
  assert.deepEqual(reports, []);
  assert.equal(reviewed, 1);
  const notes = store.listMemories(bot.id);
  assert.deepEqual(notes.map(m => [m.text, m.version, m.updatedFrom.runId]), [[change, 2, correction]]);
});

test("idle capture excludes the entire steered run, stale retries and quoted corrections", t => {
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
  assert.equal(store.memoryCaptureSource(first.id), undefined);
  assert.equal(store.claimMemoryCapture(60000), undefined);

  // Simulate a retry already queued by an older host before the upgrade.
  store.db.prepare(`INSERT INTO memory_capture_jobs (run_id, implementation, available_at, attempts)
    VALUES (?, ?, ?, 1)`).run(first.id, JSON.stringify(["native", "1"]), Date.now());
  assert.equal(store.claimMemoryCapture(), undefined);
  const next = send("I always prefer buses.");
  finish(next);
  const job = store.claimMemoryCapture(60000);
  assert.equal(job.runId, next.id);
  assert.equal(store.memoryCaptureSource(job.runId).message, "I always prefer buses.");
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

test("resuming capture never backfills paused or in-flight turns in private chats and groups", t => {
  const store = new Store(":memory:", undefined, undefined, { scopedGroupMemory: true });
  t.after(() => store.close());
  store.configureMemoryCapture({ id: "native", version: "1" }, true);
  const bot = store.createBot("Guide", "Assist.").id;
  store.setMemoryCapture(bot, true);
  const chat = store.createConversation(bot, localAdmin.userId);
  const room = store.groups.create("Team", localAdmin.userId).id;
  store.groups.addMember(room, "bot", bot);
  const send = (group, text) => {
    if (group) store.postGroup(room, text, [bot], null, randomUUID(), localAdmin);
    else store.enqueue(bot, chat.id, text, randomUUID(), localAdmin);
    return store.claim();
  };
  const finish = lease => {
    store.finish(lease.id, "succeeded", "OK", null);
    store.releaseRunLease(lease);
    const job = store.claimMemoryCapture();
    if (job) store.finishMemoryCapture(job);
    return job?.runId;
  };
  for (const toggle of [
    enabled => store.updateOwnerMemory(localAdmin.userId, { capture: enabled }),
    enabled => store.setMemoryCapture(bot, enabled),
    enabled => store.setMemoryEnabled(bot, enabled),
  ]) {
    for (const group of [false, true]) {
      const text = group ? "We decided to use UTC for releases." : "I always prefer UTC for releases.";
      const pending = send(group, text);
      toggle(false);
      toggle(true);
      assert.equal(finish(pending), undefined);
      toggle(false);
      const paused = send(group, text);
      toggle(true);
      assert.equal(finish(paused), undefined);
      const fresh = send(group, text);
      toggle(true); // Saving an unchanged setting must not drop a valid message.
      assert.equal(finish(fresh), fresh.id);
    }
    toggle(false);
    assert.equal(finish(send(true, "Proposal: our team should use UTC.")), undefined);
    toggle(true);
    const isolated = send(true, "Approved.");
    assert.equal(finish(isolated), isolated.id);
    assert.deepEqual(store.memoryCaptureSource(isolated.id).evidence.history, []);
    const proposal = send(true, "Proposal: our team should use UTC.");
    assert.equal(finish(proposal), proposal.id);
    const approval = send(true, "@Guide Approved.");
    assert.equal(finish(approval), approval.id);
    assert.equal(store.memoryCaptureSource(approval.id).evidence.history[0].text, "Proposal: our team should use UTC.");
  }
});

test("first opt-in cannot backfill a pending message or interrupt already enabled group learning", t => {
  for (const scopedGroupMemory of [false, true]) {
    const store = new Store(":memory:", undefined, undefined, { scopedGroupMemory });
    t.after(() => store.close());
    store.configureMemoryCapture({ id: "native", version: "1" }, true);
    const bot = store.createBot("Guide", "Assist.").id;
    const chat = store.createConversation(bot, localAdmin.userId);
    const room = store.groups.create("Team", localAdmin.userId).id;
    store.groups.addMember(room, "bot", bot);
    const { run } = store.enqueue(bot, chat.id, "I prefer UTC.", randomUUID(), localAdmin);
    const group = store.postGroup(room, "We decided to use UTC.", [bot], null, randomUUID(), localAdmin);
    store.setMemoryCapture(bot, true);
    for (const id of [run.id, group.dispatch.runs[0].id]) {
      const lease = store.claim();
      assert.equal(lease.id, id);
      store.finish(id, "succeeded", "OK", null);
      store.releaseRunLease(lease);
      assert.equal(store.claimMemoryCapture()?.runId, id !== run.id && scopedGroupMemory ? id : undefined);
    }
  }
});

test("a private correction waits for the earlier turn's retry across chats without blocking other Bots", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const file = join(await testDirectory(t, "memory-retry-"), "db");
  let store = new Store(file);
  t.after(() => store.close());
  store.configureMemoryCapture({ id: "native", version: "1" });
  const bot = store.createBot("Guide", "Assist.").id;
  const peer = store.createBot("Peer", "Assist.").id;
  for (const id of [bot, peer]) store.setMemoryCapture(id, true);
  function complete(id, text) {
    const chat = store.createConversation(id, localAdmin.userId);
    const { run } = store.enqueue(id, chat.id, text, randomUUID(), localAdmin);
    const lease = store.claim();
    store.finish(run.id, "succeeded", "OK", null);
    store.releaseRunLease(lease);
    return run.id;
  }
  const first = complete(bot, "My preferred editor is Vim.");
  const retry = store.claimMemoryCapture();
  assert.equal(retry.runId, first);
  store.finishMemoryCapture(retry, 5000);
  const correction = complete(bot, "My preferred editor is Emacs.");
  store.close();
  store = new Store(file);
  store.configureMemoryCapture({ id: "native", version: "1" });
  const separate = complete(peer, "I bike to work.");
  const unrelated = store.claimMemoryCapture();
  assert.equal(unrelated.runId, separate);
  store.finishMemoryCapture(unrelated);
  assert.equal(store.claimMemoryCapture(), undefined);
  t.mock.timers.tick(5001);
  const resumed = store.claimMemoryCapture();
  assert.equal(resumed.runId, first);
  store.finishMemoryCapture(resumed);
  assert.equal(store.claimMemoryCapture().runId, correction);
});

for (const group of [false, true]) {
  test("out-of-order completion preserves the final repeated value in " + (group ? "a group" : "private chats"), async t => {
    const { createMemoryCaptureRunner } = await import("../../packages/execution/dist/index.js");
    const { setTimeout: wait } = await import("node:timers/promises");
    const store = new Store(":memory:", undefined, undefined, { scopedGroupMemory: true });
    const first = store.createBot("Guide", "Assist.").id;
    const second = group ? store.createBot("Reviewer", "Assist.").id : first;
    const room = store.groups.create("Plans", localAdmin.userId).id;
    for (const id of new Set([first, second])) {
      store.groups.addMember(room, "bot", id);
      store.setMemoryCapture(id, true);
    }
    const original = group ? "We agreed to meet on Monday." : "My editor is Vim.";
    const changed = group ? "We agreed to meet on Friday." : "My editor is Emacs.";
    const extract = async text => [text];
    const review = async () => ({ kind: "replace", index: 0 });
    const failures = [];
    const runner = createMemoryCaptureRunner(store, store, {
      id: "capture", version: "1", extract, extractGroup: extract, review, reviewGroup: review,
    })({ report: id => failures.push(id) });
    t.after(async () => { await runner.stop(); store.close(); });
    function start(bot, text) {
      if (group) store.postGroup(room, text, [bot], null, randomUUID(), localAdmin);
      else store.enqueue(bot, store.createConversation(bot, localAdmin.userId).id, text, randomUUID(), localAdmin);
      const run = store.claim();
      assert.equal(run.botId, bot);
      return run;
    }
    function finish(run) {
      store.finish(run.id, "succeeded", "OK", null);
      store.releaseRunLease(run);
    }
    async function drain() {
      for (let i = 0; i < 100 && store.db.get("SELECT 1 FROM memory_capture_jobs"); i++) await wait(10);
      assert.equal(store.db.get("SELECT 1 FROM memory_capture_jobs"), undefined);
    }
    runner.start();
    finish(start(first, original));
    await drain();
    const earlier = start(first, changed);
    const latest = start(second, original);
    finish(latest);
    assert.equal(store.claimMemoryCapture(), undefined);
    finish(earlier);
    await drain();
    const notes = group ? store.groupDecisions(room) : store.listMemories(first);
    assert.deepEqual(failures, []);
    assert.deepEqual(notes.map(n => n.text), [original]);
    assert.equal(notes[0].updatedFrom.runId, latest.id);
  });
}

test("unfinished runs block only their own capture scope and cannot cross a pause", t => {
  const store = new Store(":memory:", undefined, undefined, { scopedGroupMemory: true });
  t.after(() => store.close());
  store.configureMemoryCapture({ id: "native", version: "1" }, true);
  const a = store.createBot("Guide", "Assist.").id;
  const b = store.createBot("Other", "Assist.").id;
  const [room, other] = ["North", "South"].map(name => store.groups.create(name, localAdmin.userId).id);
  for (const bot of [a, b]) {
    store.setMemoryCapture(bot, true);
    for (const id of [room, other]) store.groups.addMember(id, "bot", bot);
  }
  function begin(bot, group) {
    if (group) store.postGroup(group, "We decided to use UTC.", [bot], null, randomUUID(), localAdmin);
    else store.enqueue(bot, store.createConversation(bot, localAdmin.userId).id, "I prefer UTC.", randomUUID(), localAdmin);
    return store.claim();
  }
  function finish(run, failed = false) {
    if (failed) store.finish(run.id, "failed", null, "execution_failed");
    else store.finish(run.id, "succeeded", "OK", null);
    store.releaseRunLease(run);
    return run.id;
  }
  function take(id) {
    const job = store.claimMemoryCapture();
    assert.equal(job?.runId, id);
    store.finishMemoryCapture(job);
  }
  const slow = begin(a, room);
  const blocked = finish(begin(b, room));
  assert.equal(store.claimMemoryCapture(), undefined);
  take(finish(begin(a, other)));
  take(finish(begin(a)));
  finish(slow, true);
  take(blocked);

  const prePause = begin(a);
  const prePauseRoom = begin(a, room);
  store.setMemoryCapture(a, false);
  take(finish(begin(b, room)));
  store.setMemoryCapture(a, true);
  take(finish(begin(a)));
  take(finish(begin(b, room)));
  finish(prePause);
  finish(prePauseRoom);
  assert.equal(store.claimMemoryCapture(), undefined);
});

test("private memory status distinguishes a pending review from saved notes and honors revocation", async t=>{
  const {FeatureSwitches} = await import("../../packages/persistence/dist/features.js");
  const {BotMemorySearch} = await import("../../packages/execution/dist/memory-search.js");
  const store = new Store(":memory:",new FeatureSwitches("group-chat",true));
  t.after(()=>store.close());
  const bot=store.createBot("Home","Assist");
  const other=store.createBot("Other","Assist");
  store.configureMemoryCapture({id:"test",version:"1"});
  const provider=new BotMemorySearch(store,store,{});
  const begin=(bot,text)=>{
    const chat=store.createConversation(bot.id,localAdmin.userId);
    const {run}=store.enqueue(bot.id,chat.id,text,randomUUID(),localAdmin);
    const lease=store.claim();
    assert.equal(run.id,lease.id);
    const scope=store.toolScope(run.id);
    const tool=provider.definitions(scope).find(t=>t.definition.name==="memory_capture_status");
    assert.ok(tool);
    return {run,lease,read:async()=>JSON.parse((await provider.execute(tool,{}, {...scope,signal:new AbortController().signal})).content)};
  };
  store.setMemoryCapture(bot.id,true);
  const a=begin(bot,"I always prefer the aisle seat.");
  assert.deepEqual(await a.read(),{current:"review_after_success",pending_previous:false});
  store.finish(a.run.id,"succeeded","Understood",null);
  store.releaseRunLease(a.lease);
  const job=store.claimMemoryCapture();
  assert.equal(job.runId,a.run.id);
  const b=begin(bot,"Which seat do I prefer?");
  assert.deepEqual(await b.read(),{current:"review_after_success",pending_previous:true});
  const c=begin(other,"I prefer a desk.");
  assert.equal((await c.read()).pending_previous,false);
  store.finishMemoryCapture(job);
  assert.equal((await b.read()).pending_previous,false);
  store.setMemoryCapture(bot.id,false);
  assert.deepEqual(await b.read(),{current:"disabled",pending_previous:false});
  store.setMemoryEnabled(bot.id,false);
  await assert.rejects(b.read());
});

test("a private chat correction that resolves ask_user preserves the full owner turn for review", () => {
  const store = new Store(":memory:");
  try {
    store.configureMemoryCapture({ id: "native", version: "1" });
    const bot = store.createBot("Guide","Help.");
    store.setMemoryCapture(bot.id,true);
    const chat = store.createConversation(bot.id,localAdmin.userId);
    const send = text => store.enqueue(bot.id,chat.id,text,randomUUID(),localAdmin).run;
    const earlier = "I prefer the aisle.";
    const later = "Correction: I prefer a window seat.";
    function complete(answerInChat) {
      const run = send(earlier);
      const first = store.claim();
      store.startToolPause(run.id,"wait-"+run.id,[{
        interruptId:"ask",callId:"ask",name:"ask_user",parameters:{question:"Anything else?"},
        definition:{name:"ask_user",version:"1",description:"Ask",effect:"user_input",parameters:{}},
      }],Date.now()+10_000);
      store.releaseRunLease(first);
      const [question] = store.tools.calls(store.tools.pause(run.id));
      if (answerInChat) {
        const key = randomUUID();
        assert.equal(store.answerChatQuestion(bot.id,chat.id,later,key,localAdmin).created,true);
        assert.equal(store.answerChatQuestion(bot.id,chat.id,later,key,localAdmin).created,false);
      } else {
        store.resolveAction(store.actions.get(question.id),{decision:"answer",text:"private form value"});
      }
      const last = store.claim();
      assert.equal(last.id,run.id);
      store.finish(run.id,"succeeded","OK",null,{releaseLeaseId:last.leaseId});
      return run;
    }
    const corrected=complete(true);
    const form=complete(false);
    const next=send("Recall my preference");
    assert.equal(store.memoryCaptureSource(corrected.id)?.message,earlier+"\n"+later);
    assert.equal(store.memoryCaptureSource(form.id)?.message,earlier);
    const history=store.historyBefore(next);
    assert.ok(history[0].value.input.endsWith(later));
    assert.equal(history[1].value.input,earlier);
    store.setMemoryCapture(bot.id,false);
    assert.equal(store.memoryCaptureSource(corrected.id),undefined);
  } finally { store.close(); }
});

test("private About respects idle leases, manual edits, profile history and audience changes", async t => {
  const { defaultBotInstructions } = await import("../../packages/contracts/dist/index.js");
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const store = new Store(":memory:");
  t.after(() => store.close());
  store.configureMemoryCapture({ id: "test-about", version: "1" });
  store.enableAbout();
  const owner = localAdmin.userId;
  const bot = store.createBot("Guide", defaultBotInstructions, owner, null, [], true);
  const chat = store.createConversation(bot.id, owner);
  function send(message) {
    const { run } = store.enqueue(bot.id, chat.id, message, randomUUID(), localAdmin);
    const claim = store.claim();
    store.finish(run.id, "succeeded", "Exclude assistant data.", null);
    store.releaseRunLease(claim);
    assert.equal(store.claimMemoryCapture(300000), undefined);
    t.mock.timers.tick(300001);
    return store.claimMemoryCapture(300000);
  }
  const job = send("Always track the hyperbot repository.");
  const first = store.aboutSource(job);
  assert.equal(first.message, "Always track the hyperbot repository.");
  assert.equal(first.current, "");
  assert.equal(store.applyAbout(job, first, "Track hyperbot."), true);
  assert.equal(store.applyAbout(job, first, "Overwritten"), false);
  assert.equal(store.visibleBot(bot.id, localAdmin).learnedAbout, "Track hyperbot.");
  assert.equal(store.runBot(job.runId).learnedAbout, undefined);
  store.finishMemoryCapture(job);
  const later = send("Use English for every report.");
  const next = store.aboutSource(later);
  assert.equal(next.current, "Track hyperbot.");
  assert.equal(store.runBot(later.runId).learnedAbout, next.current);
  assert.equal(store.applyAbout(later, next, next.current), false);
  assert.equal(store.applyAbout(later, next, "API key: sample"), false);
  assert.equal(store.getBot(bot.id).profileVersion, 2);
  store.updateBot(bot.id, owner, { instructions: "Manual", expectedVersion: 2 });
  assert.equal(store.applyAbout(later, next, "Late response"), false);
  assert.equal(store.aboutHistory(bot.id, "another-owner"), undefined);
  assert.equal(store.aboutHistory(bot.id, owner)[0].learnedAbout, null);
  const restored = store.updateBot(bot.id, owner, { restoreAboutVersion: 2, expectedVersion: 3 });
  assert.equal(restored.learnedAbout, next.current);
  store.finishMemoryCapture(later);
  const pending = send("Always include a short summary.");
  const pendingSource = store.aboutSource(pending);
  const group = store.groups.create("Review", owner);
  store.groups.addMember(group.id, "bot", bot.id);
  assert.equal(store.applyAbout(pending, pendingSource, "Summarize."), false);
  assert.equal(store.aboutHistory(bot.id, owner), undefined);
  assert.equal(store.runBot(pending.runId).learnedAbout, undefined);
});
