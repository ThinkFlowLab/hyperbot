import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { AgentCoreMemoryCapture } from "../../packages/agent-core/dist/memory-capture.js";
import { WorkerRuntime } from "../../packages/agent-core/dist/worker-runtime.js";
import { createMemoryCaptureRunner } from "../../packages/execution/dist/index.js";
import { localAdmin } from "../../packages/persistence/dist/access.js";
import { Store } from "../../packages/persistence/dist/store.js";
import { deepSeekSettings } from "../support/live-dependencies.mjs";
import { spawnWorker, testDirectory } from "../support/process.mjs";

test("live consolidation of previously duplicated records across scopes and restart", { timeout: 420_000 }, async t => {
  const { model: name, key, url } = deepSeekSettings();
  const token = randomUUID();
  const worker = await spawnWorker(t, token, { name, key, url: url.href }, {}, process.env.HYPERBOT_TEST_PYTHON,
    { includeDiagnostics: false });
  const capture = new AgentCoreMemoryCapture(new WorkerRuntime(new URL(worker.address), token));
  const path = join(await testDirectory(t, "memory-merge-"), "state.db");
  const open = () => new Store(path, undefined, undefined, { scopedGroupMemory: true });
  let store = open();
  const [a, b, c] = ["Guide", "Reviewer", "Reader"].map(label => store.createBot(label, "Assist").id);
  const [room, other] = ["Plans", "Other"].map(label => store.groups.create(label, localAdmin.userId).id);
  for (const id of [a, b, c]) {
    store.setMemoryCapture(id, true);
    for (const group of [room, other]) store.groups.addMember(group, "bot", id);
  }
  function finish(bot, text, group) {
    if (group) store.postGroup(group, text, [bot], null, randomUUID(), localAdmin);
    else store.enqueue(bot, store.createConversation(bot, localAdmin.userId).id, text, randomUUID(), localAdmin);
    const run = store.claim();
    assert.equal(run.botId, bot);
    store.finish(run.id, "succeeded", "OK", null);
    store.releaseRunLease(run);
    return run.id;
  }
  function seed(bot, rows, groupId) {
    store.captureMemories(bot, rows, { kind: "agent", userId: localAdmin.userId, actionId: null,
      runId: finish(bot, rows.join(" "), groupId), ...(groupId && { groupId, ownership: "group" }) });
  }
  const editor = "My preferred editor is now Emacs.", tea = "My favorite drink is tea.";
  const rule = "We decided to publish Orion reports every Friday.", otherRule = "We decided to publish Vega reports every Tuesday.";
  const home = "我现在常住苏州。", family = "我父母住在南京。";
  seed(a, ["My preferred editor is Vim.", "Vim is my editor of choice.", tea]);
  seed(a, ["We decided to publish Orion reports every Tuesday.", "Our team publishes Orion reports each Tuesday.", otherRule], room);
  seed(b, ["我常住南京。", "我的常住地是南京。", family]);
  const errors = [];
  const runner = createMemoryCaptureRunner(store, store, capture)({ report: id => errors.push(id) });
  t.after(async () => { await runner.stop(); store.close(); });
  const notes = bot => store.listMemories(bot, 100, "private");
  const check = (rows, ...expected) => assert.deepEqual(rows.map(row => row.text).sort(), expected.sort());
  async function save(bot, text, group) {
    finish(bot, text, group);
    for (let n = 0; n < 1500 && store.db.get("SELECT 1 FROM memory_capture_jobs"); n++) await wait(80);
    assert.equal(store.db.get("SELECT 1 FROM memory_capture_jobs"), undefined);
    return group ? store.groupDecisions(group) : notes(bot);
  }
  runner.start();
  await t.test("private paraphrases", async () => check(await save(a, editor), editor, tea));
  await t.test("room correction by a second recorder", async () => check(await save(b, rule, room), rule, otherRule));
  await t.test("another person's location survives", async () => check(await save(b, home), home, family));
  await t.test("other room", async () => check(await save(b, rule, other), rule));
  const short = "I prefer concise replies.", brief = "I like short answers.";
  for (const text of [short + " " + brief, brief]) {
    await t.test(text === brief ? "cross-turn" : "within-turn", async () => {
      const rows = await save(c, text);
      assert.equal(rows.length, 1);
      assert.ok([short, brief].includes(rows[0].text));
    });
  }
  await runner.stop();
  store.close();
  store = open();
  await t.test("private restart", () => check(notes(a), editor, tea));
  await t.test("group restart", () => check(store.groupDecisions(room), rule, otherRule));
  await t.test("no queue errors", () => assert.equal(errors.length, 0));
});
