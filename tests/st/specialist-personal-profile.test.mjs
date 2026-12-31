import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { localAdmin } from "../../packages/persistence/dist/access.js";
import { FeatureSwitches } from "../../packages/persistence/dist/features.js";
import { Store } from "../../packages/persistence/dist/store.js";

async function fixture(t, disabled) {
  const folder = await mkdtemp(join(tmpdir(), "hyperbot-specialist-profile-"));
  const path = join(folder, "state.sqlite");
  const store = new Store(path, new FeatureSwitches(disabled));
  t.after(async () => { store.close?.(); await rm(folder, { recursive: true, force: true }); });
  const bot = store.createBot("Coordinator", "Delegate private work.");
  const conversation = store.createConversation(bot.id, localAdmin.userId);
  const root = store.enqueue(bot.id, conversation.id, "Ask a reviewer", randomUUID()).run;
  const childId = randomUUID();
  const db = new DatabaseSync(path);
  try {
    db.prepare(`INSERT INTO runs (id, bot_id, conversation_id, input, state, request_key, owner_id, parent_run_id)
      VALUES (?, ?, NULL, 'Repeat the code.', 'queued', ?, ?, ?)`)
      .run(childId, bot.id, `subagent:${childId}`, localAdmin.userId, root.id);
    db.prepare("INSERT INTO subagent_tasks (child_id, root_id, attempt, name, mode, role) VALUES (?, ?, 0, 'audit', 'spawn', 'review')")
      .run(childId, root.id);
  } finally { db.close(); }
  return { store, root, childId };
}

test("a private specialist keeps executing under the personal profile", async (t) => {
  // The personal profile disables group-chat, which also disables bot-handoff.
  const { store, root, childId } = await fixture(t, "group-chat");
  assert.equal(store.features.enabled("bot-handoff"), false);
  assert.equal(store.canExecute(root.id), true);
  assert.equal(store.disabledRunFeature(childId), undefined);
  assert.equal(store.canExecute(childId), true);
});

test("a private specialist is still blocked when subagents are disabled", async (t) => {
  const { store, childId } = await fixture(t, "subagents");
  assert.equal(store.disabledRunFeature(childId), "subagents");
  assert.equal(store.canExecute(childId), false);
});
