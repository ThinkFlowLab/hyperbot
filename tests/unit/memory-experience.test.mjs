import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { localAdmin } from "../../packages/persistence/dist/access.js";
import { Store } from "../../packages/persistence/dist/store.js";
import { recoveryDrafts } from "../../packages/session-search/dist/experience.js";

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
  assert.deepEqual(past({ query: "fetch" }).map(row => row.id), [b, a]);
  assert.deepEqual(past({ query: "private-argument" }), []);
  assert.deepEqual(past({ query: "private-result" }), []);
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
  const setResult = (name, value) => store.db.prepare("UPDATE tool_calls SET content = ? WHERE name = ?")
    .run(JSON.stringify(value), name);
  setResult("fetch", { error: "tool_read_failed", message: "private-message" });
  setResult("search", { error: "private-reason" });
  const errors = past({ tool: "fetch" });
  assert.equal(errors[0].steps[0].reason, "tool_read_failed");
  assert.doesNotMatch(JSON.stringify(errors), /private-/);
  assert.deepEqual(recoveryDrafts(errors), []);
  setResult("search", { ok: true });
  store.db.prepare("UPDATE tool_calls SET effect = 'write' WHERE name = 'search'").run();
  assert.deepEqual(recoveryDrafts(past({ tool: "fetch" })), []);
  store.db.prepare(`INSERT INTO artifacts (id, run_id, name, media_type, size, created_at, published)
    SELECT id, run_id, 'private-name', 'text/plain', 5, ?, 1 FROM tool_calls WHERE name = 'search'`)
    .run(new Date().toISOString());
  const [draft] = recoveryDrafts(past({ tool: "fetch" }));
  assert.deepEqual(draft.deliveredIn, [b, a]);
  assert.equal(draft.reason, "tool_read_failed");
  assert.doesNotMatch(JSON.stringify(draft), /private-/);
  assert.deepEqual(recoveryDrafts(rows.map(r => ({ ...r, steps: [{ name:"x", status:"denied" }, ...r.steps.slice(-1)] }))), []);
});
