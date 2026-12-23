import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { Store } from "../packages/persistence/dist/store.js";
import { localAdmin } from "../packages/persistence/dist/access.js";

const { userId } = localAdmin;

test("late or unauthorized replacements cannot supersede a newer decision", t => {
  const store = new Store(":memory:");
  t.after(() => store.close());
  const a = store.createBot("A", "Assist").id;
  const b = store.createBot("B", "Assist").id;
  const room = store.groups.create("Team", userId).id;
  const other = store.groups.create("Other", userId).id;
  for (const id of [room, other]) for (const bot of [a, b]) store.groups.addMember(id, "bot", bot);
  const run = (bot, groupId = room) => {
    const { dispatch } = store.postGroup(groupId, "Our team agreed to review.", [bot], null, randomUUID(), localAdmin);
    const claim = store.claim();
    const runId = dispatch.runs[0].id;
    store.finish(runId, "succeeded", "OK", null);
    store.releaseRunLease(claim);
    return { kind: "agent", ownership: "group", groupId, userId, runId, actionId: null };
  };
  const delayed = run(b);
  store.reconcileCapturedMemories(a, [{ text: "Our team agreed on Friday." }], run(a));
  const [record] = store.groupDecisions(room);
  const replace = (source, version = 1, id = record.id) => store.reconcileCapturedMemories(b, [{
    text: "Our team agreed on Sunday.", replace: { id, version },
  }], source);
  replace(delayed);
  replace(run(b, other));
  replace({ ...run(b), userId: "other" });
  replace(run(b), 2);
  assert.deepEqual(store.groupDecisions(room), [record]);
  store.updateMemory(a, record.id, { pinned: true }, { kind: "manual", userId, actionId: null, runId: null });
  replace(run(b), 2);
  assert.equal(store.groupDecisions(room)[0].text, record.text);
  assert.deepEqual(store.groupDecisions(other), []);
});
