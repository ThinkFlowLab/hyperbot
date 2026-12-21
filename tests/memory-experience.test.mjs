import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { localAdmin } from "../packages/persistence/dist/access.js";
import { Store } from "../packages/persistence/dist/store.js";
import { recoveryDrafts } from "../packages/session-search/dist/experience.js";

test("historical time and tool search derives review-only patterns across distinct private turns", t => {
  const store = new Store(":memory:");
  t.after(() => store.close());
  function turn(bot, steps) {
    const chat = store.createConversation(bot.id, localAdmin.userId);
    const { run } = store.enqueue(bot.id, chat.id, "look up", randomUUID(), localAdmin);
    const lease = store.claim();
    for (const [name, status] of steps) store.db.prepare(`INSERT INTO tool_calls
      (id,run_id,continuation,interrupt_id,model_call_id,name,version,parameters,status,content,attempt)
      VALUES (?,?,?, ?,?,?,'1','private-argument',?,'private-result',?)`)
      .run(randomUUID(), run.id, "pause", randomUUID(), randomUUID(), name, status, store.runRecord(run.id).attempt);
    if (steps.length) {
      store.finish(run.id, "succeeded", "answer", null);
      store.releaseRunLease(lease);
    }
    return run.id;
  }
  const bot = store.createBot("Guide", "Help.");
  const steps = [["fetch", "failed"], ["search", "complete"]];
  turn(store.createBot("Other", "Help."), steps);
  const a = turn(bot, [...steps, ...steps]);
  const b = turn(bot, steps);
  const id = turn(bot, []);
  const past = filter => store.previousTurns(id, filter);
  const rows = past({ tool: "fetch" });
  assert.deepEqual(rows.map(row => row.id), [b, a]);
  assert.doesNotMatch(JSON.stringify(rows), /private-/);
  assert.deepEqual(past({ until: rows[1].at }), []);
  assert.equal(past({ since: rows[1].at }).length, 2);
  assert.deepEqual(past({ since: "bad" }), []);
  assert.deepEqual(past({ tool: "missing" }), []);
  assert.deepEqual(recoveryDrafts(rows.slice(1)), []);
  assert.deepEqual(recoveryDrafts(rows)[0].sources, [b, a]);
  assert.match(recoveryDrafts(rows)[0].draft, /fetch failed/);
  assert.deepEqual(recoveryDrafts(rows.map(r => ({ ...r, steps: [{ name:"x", status:"denied" }, ...r.steps.slice(-1)] }))), []);
});
