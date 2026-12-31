import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { Store } from "../../packages/persistence/dist/store.js";
import { localAdmin } from "../../packages/persistence/dist/access.js";

function fixture(t) {
  const store = new Store(":memory:", undefined, undefined, { scopedGroupMemory: true });
  t.after(() => store.close());
  const a = store.createBot("Guide", "Assist").id;
  const b = store.createBot("Reviewer", "Assist").id;
  const room = store.groups.create("Plans", localAdmin.userId).id;
  for (const id of [a, b]) store.groups.addMember(room, "bot", id);
  function source(bot = a, groupId) {
    if (groupId) store.postGroup(groupId, "A new decision.", [bot], null, randomUUID(), localAdmin);
    else store.enqueue(bot, store.createConversation(bot, localAdmin.userId).id, "Update.", randomUUID(), localAdmin);
    const lease = store.claim();
    assert.equal(lease.botId, bot);
    store.finish(lease.id, "succeeded", "OK", null);
    store.releaseRunLease(lease);
    return { kind: "agent", userId: localAdmin.userId, runId: lease.id, actionId: null,
      ...(groupId && { groupId, ownership: "group" }) };
  }
  return { store, a, b, room, source };
}

const ref = ({ id, version }) => ({ id, version });
const original = ["We meet on Tuesday.", "Tuesday is our meeting day."];
const change = "We meet on Monday.";

for (const shared of [false, true]) {
  test("consolidation retains source history, suppresses replays and allows a later correction in " +
    (shared ? "a room across recorders" : "private memory"), t => {
    const { store, a, b, room, source } = fixture(t);
    const group = shared ? room : undefined;
    const second = shared ? b : a;
    const list = () => group ? store.groupDecisions(group) : store.listMemories(a);
    store.captureMemories(a, [original[0]], source(a, group));
    store.captureMemories(second, [original[1]], source(second, group));
    const [main, duplicate] = list();
    const update = source(second, group);
    const changes = [{ text: change, replace: ref(main), retire: [ref(duplicate)] }];
    store.reconcileCapturedMemories(second, changes, update);
    store.reconcileCapturedMemories(second, changes, update);
    assert.deepEqual(list().map(n => [n.id, n.text, n.version]), [[main.id, change, 2]]);
    assert.equal(store.memoryHistory(duplicate.botId, duplicate.id).at(-1).source.runId, update.runId);
    assert.deepEqual(store.findMemories(duplicate.botId, duplicate.id), []);
    store.captureMemories(a, original, source(a, group));
    assert.deepEqual(list().map(n => n.text), [change]);
    store.reconcileCapturedMemories(a, [{ text: duplicate.text, replace: ref(list()[0]) }], source(a, group));
    assert.deepEqual(list().map(n => n.text), [duplicate.text]);
  });
}

for (const scenario of ["pinned", "edited", "stale", "other bot", "other scope", "deleted", "duplicate ID", "newer"]) {
  test("invalid consolidation target cancels every write: " + scenario, t => {
    const { store, a, b, room, source } = fixture(t);
    store.captureMemories(a, [original[0]], source());
    const [main] = store.listMemories(a);
    const early = source();
    const bot = scenario === "other bot" ? b : a;
    const group = scenario === "other scope" ? room : undefined;
    store.captureMemories(bot, [original[1]], source(bot, group));
    let [peer] = store.findMemories(bot, original[1]);
    if (scenario === "pinned") peer = store.updateMemory(bot, peer.id, { pinned: true });
    if (scenario === "edited") peer = store.updateMemory(bot, peer.id, { text: "Manual correction" });
    if (scenario === "stale") store.updateMemory(bot, peer.id, { text: "Edited during review" });
    if (scenario === "deleted") store.deleteMemory(bot, peer.id);
    const target = scenario === "duplicate ID" ? main : peer;
    const previous = [a, b].map(id => store.listMemories(id));
    store.reconcileCapturedMemories(a, [{ text: change, replace: ref(main), retire: [ref(target)] }],
      scenario === "newer" ? early : source());
    assert.deepEqual([a, b].map(id => store.listMemories(id)), previous);
    store.captureMemories(a, [change], source());
    assert.equal(store.findMemories(a, change).length, 1);
  });
}

test("capture retention affects only newly captured rows and manual edits can keep a note", async t => {
  const { createMemoryCaptureRunner, retainedMemoryCapturePlugin } = await import("../../packages/execution/dist/index.js");
  const { setTimeout: wait } = await import("node:timers/promises");
  for (const days of [0, NaN, -1, 0.1, Infinity]) assert.throws(() => retainedMemoryCapturePlugin(days), RangeError);
  const { store, a, room, source } = fixture(t);
  const now = Date.parse("2031-02-01T10:00:00Z");
  t.mock.timers.enable({ apis: ["Date"], now });
  const manual = store.addMemory(a, "Keep this.");
  store.captureMemories(a, ["Earlier capture."], source());
  const extract = async () => ["A new decision."];
  const review = async () => ({ kind: "add" });
  store.setMemoryCapture(a, true);
  const errors = [];
  const runner = createMemoryCaptureRunner(store, store, {
    id: "fixture", version: "1", extract: async () => ["Update."], extractGroup: extract, review, reviewGroup: review,
  }, 0, 1000)({ report: id => errors.push(id) });
  source();
  source(a, room);
  runner.start();
  try {
    for (let i = 0; i < 100 && store.db.get("SELECT 1 FROM memory_capture_jobs"); i++) await wait(10);
  } finally { await runner.stop(); }
  assert.deepEqual(errors, []);
  const [privateNote] = store.findMemories(a, "Update.");
  const [groupNote] = store.groupDecisions(room);
  for (const row of [privateNote, groupNote]) assert.equal(row.expiresAt, new Date(now + 1000).toISOString());
  assert.equal(store.updateMemory(a, privateNote.id, { pinned: true }).expiresAt, undefined);
  t.mock.timers.tick(1000);
  assert.deepEqual(store.groupDecisions(room), []);
  assert.deepEqual(store.searchGroupMemories(room, [a], "decision"), []);
  assert.equal(store.findMemories(a, privateNote.id).length, 1);
  assert.equal(store.findMemories(a, "Earlier capture.").length, 1);
  assert.deepEqual(store.findMemories(a, manual.id), [manual]);
  assert.ok(!store.exportMemoryPage(a).notes.some(note => note.id === groupNote.id));
});

test("Worker targets must be unique and refer only to supplied candidates", async t => {
  const { WorkerRuntime } = await import("../../packages/agent-core/dist/worker-runtime.js");
  const runtime = new WorkerRuntime(new URL("http://localhost"), "fixture");
  let value;
  t.mock.method(globalThis, "fetch", async (_url, { body }) =>
    Response.json({ protocol: 1, runId: JSON.parse(body).runId, ...value }));
  const review = () => runtime.reviewMemory("new", ["old", "other"]);
  value = { kind: "replace", index: 1, also: [0] };
  assert.deepEqual(await review(), value);
  for (value of [{ kind: "skip", also: [0] }, { kind: "replace", index: 1, also: [1] },
    { kind: "replace", index: 0, also: [2] }, { kind: "add", also: [] }]) {
    await assert.rejects(review(), error => error.message.includes("Agent Core memory"));
  }
});

test("merging expiring captures keeps the earliest deadline and cannot prolong retention", t => {
  const { store, a, source } = fixture(t);
  const now = Date.parse("2031-02-01T10:00:00Z");
  t.mock.timers.enable({ apis: ["Date"], now });
  for (const [i, text] of original.entries()) {
    store.reconcileCapturedMemories(a, [{ text, expiresAt: new Date(now + 1000 * (i + 1)).toISOString() }], source());
  }
  const [main, duplicate] = store.listMemories(a);
  store.reconcileCapturedMemories(a, [{ text: change, replace: ref(main), retire: [ref(duplicate)] }], source());
  assert.deepEqual(store.listMemories(a).map(m => m.text), [change]);
  t.mock.timers.tick(1000);
  assert.deepEqual(store.listMemories(a), []);
});

test("same-turn corrections reuse the original target and keep a separate pending topic", async t => {
  const { createMemoryCaptureRunner } = await import("../../packages/execution/dist/index.js");
  const { setTimeout: wait } = await import("node:timers/promises");
  const { store, a, source } = fixture(t);
  const old = "I use red.", first = "I use blue.", second = "I read daily.", last = "I use green.";
  store.captureMemories(a, [old], source());
  const [before] = store.listMemories(a);
  const reviewed = [], errors = [];
  store.setMemoryCapture(a, true);
  const runner = createMemoryCaptureRunner(store, store, {
    id: "fixture", version: "1",
    async extract() { return [first, second, last]; },
    async review(text, candidates) {
      reviewed.push(candidates);
      return text === second ? { kind: "add" } : { kind: "replace", index: 0 };
    },
  })({ report: id => errors.push(id) });
  store.enqueue(a, store.createConversation(a, localAdmin.userId).id, [first, second, last].join(" "), randomUUID(), localAdmin);
  const run = store.claim();
  store.finish(run.id, "succeeded", "OK", null);
  store.releaseRunLease(run);
  runner.start();
  try {
    for (let i = 0; i < 100 && store.db.get("SELECT 1 FROM memory_capture_jobs"); i++) await wait(10);
  } finally { await runner.stop(); }
  assert.deepEqual(errors, []);
  assert.deepEqual(reviewed, [[old], [first], [first, second]]);
  assert.deepEqual(store.listMemories(a).map(note => note.text).sort(), [second, last].sort());
  assert.equal(store.findMemories(a, before.id)[0].version, 2);
});

test("the application profile applies configured retention to new room decisions", { timeout: 60000 }, async t => {
  const { modelReply, startFakeModel } = await import("../support/openai.mjs");
  const { launchStack } = await import("../support/process.mjs");
  const { setTimeout: wait } = await import("node:timers/promises");
  const model = await startFakeModel(t, (body, response) => {
    const system = body.messages.filter(m => m.role === "system").map(m => m.content).join(" ");
    const content = system.includes("standing decisions") ? '{"labels":["RULE"]}'
      : system.includes("Verify group memory") ? '{"approved":true}' : "OK";
    modelReply(response, body, { role: "assistant", content }, { id: randomUUID(), model: "fixture" });
  });
  const { client } = await launchStack(t, {
    profile: "application", database: ":memory:", model: { ...model, name: "fixture" },
    env: { server: { HYPERBOT_SCOPED_GROUP_MEMORY: "1", HYPERBOT_CAPTURE_RETENTION_DAYS: "7" } },
  });
  const bot = (await client.createBot("Planner", "Assist")).id;
  const room = (await client.createGroup("Planning")).id;
  await client.addGroupMember(room, "bot", bot);
  const started = Date.now();
  const { runs } = await client.postGroupMessage(room, { input: change, mentionedBotIds: [bot] }, randomUUID());
  assert.equal((await client.waitForRun(runs[0].id, undefined, t.signal)).state, "succeeded");
  for (let i = 0; i < 200 && !(await client.listGroupDecisions(room)).length; i++) await wait(30);
  const [decision] = await client.listGroupDecisions(room);
  assert.equal(decision.text, change);
  const inserted = Date.parse(decision.expiresAt) - 7 * 86_400_000;
  assert.ok(inserted >= started && inserted <= Date.now());
});
