import test from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { testDirectory } from "../support/process.mjs";
import { Store } from "../../packages/persistence/dist/store.js";
import { localAdmin } from "../../packages/persistence/dist/access.js";
import { ScheduleChecks } from "../../packages/persistence/dist/schedule-checks.js";

const day = n => Date.parse("2027-01-01T00:00Z") + n * 86400000;
async function fixture(t, snapshot) {
  const file = join(await testDirectory(t, "check-state-"), "state.sqlite");
  let store;
  function open() {
    store?.close();
    store = new Store(file);
    store.schedules.monitor.sources = new ScheduleChecks(new Map([["issues", {
      effect: "read", granted: scope => scope.userId === localAdmin.userId, snapshot,
    }]]));
  }
  open();
  t.after(() => store.close());
  const bot = store.createBot("Watcher", "Monitor issues");
  const chat = store.createConversation(bot.id, localAdmin.userId);
  const { id } = store.schedules.create({ botId: bot.id, conversationId: chat.id, name: "Monitor", instruction: "Review",
    startAtLocal: "2027-01-01T00:00", timeZone: "UTC", cadence: "daily" }, localAdmin, day(0));
  const rule = () => store.schedules.get(id);
  store.schedules.monitor.configure(rule(), ["issues"]);
  return { open, rule, get store() { return store; }, tick: n => store.processScheduledRun(id, day(n), day(n)),
    runs: () => store.listRuns(chat.id), status: () => store.schedules.monitor.status(id) };
}

test("silent checks enqueue nothing and atomic cursor and wake survive reopening and duplicate ticks", async t => {
  let value = { wake: false, summary: "Nothing new" };
  const ctx = await fixture(t, () => value);
  assert.equal(ctx.tick(0), undefined);
  assert.equal(ctx.tick(0), undefined);
  assert.deepEqual(ctx.runs(), []);
  assert.equal(ctx.store.claim(), undefined);
  assert.deepEqual(ctx.status(), { reads: ["issues"], checks: 1, wakes: 0, errors: 0, summary: "Nothing new" });
  value = { prompt: "Review issue", key: "77" };
  const first = ctx.tick(1);
  assert.equal(first.status, "enqueued");
  const claim = ctx.store.claim();
  assert.equal(claim.id, first.runId);
  assert.equal(claim.input, value.prompt);
  ctx.store.finish(first.runId, "succeeded", "Done", null);
  ctx.store.releaseRunLease(claim);
  ctx.open();
  assert.equal(ctx.tick(1), undefined);
  assert.equal(ctx.tick(2), undefined);
  assert.equal(ctx.runs().length, 1);
  assert.equal(ctx.status().wakes, 1);
  assert.equal(ctx.status().checks, 3);
  value.key = "78";
  assert.equal(ctx.tick(3).status, "enqueued");
  assert.equal(ctx.runs().length, 2);
});

test("three consecutive errors pause and alert exactly once across restarts", async t => {
  let fails = true;
  const ctx = await fixture(t, () => { if (fails) throw new Error("private diagnostic"); return false; });
  ctx.tick(0);
  fails = false;
  ctx.tick(1);
  assert.equal(ctx.status().errors, 0);
  fails = true;
  ctx.tick(2);
  ctx.tick(3);
  ctx.open();
  assert.deepEqual(ctx.runs(), []);
  assert.equal(ctx.tick(4).status, "enqueued");
  ctx.open();
  assert.equal(ctx.tick(4), undefined);
  assert.equal(ctx.tick(5), undefined);
  assert.equal(ctx.rule().enabled, 0);
  assert.equal(ctx.status().summary, "error_limit");
  assert.equal(ctx.runs().length, 1);
  assert.doesNotMatch(ctx.runs()[0].input, /private diagnostic/);
  ctx.store.setScheduleEnabled(ctx.rule().id, true, day(5));
  assert.equal(ctx.status().errors, 0);
});
