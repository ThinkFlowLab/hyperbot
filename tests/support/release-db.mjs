import { Sqlite } from "../../packages/persistence/dist/database.js";
import { migrateBaseline } from "../../packages/persistence/dist/baseline.js";

// Old versions had all optional tables before accepting any writes.
export function seedEmptyRelease(path) {
  const db = new Sqlite(path);
  try { migrateBaseline(db); } finally { db.close(); }
}

export function seedReleaseDatabase(path) {
  const db = new Sqlite(path);
  try {
    migrateBaseline(db);
    db.transaction(() => db.exec(`
      PRAGMA defer_foreign_keys = ON;
      INSERT INTO bots (id, name, instructions, owner_id, profile_version)
        VALUES ('legacy-bot', 'Legacy', 'Legacy instructions', 'local-owner', 1);
      INSERT INTO memories (id, bot_id, text, tags, visibility, pinned, version)
        VALUES ('legacy-memory', 'legacy-bot', 'old note', '[]', 'private', 0, 1);
      INSERT INTO runs (id, bot_id, conversation_id, input, state, output, request_key, owner_id, origin_message_id, output_revision, memory_command, execution_attempt, bot_profile_version, queue_order, desktop_input_started)
        VALUES ('legacy-run', 'legacy-bot', 'legacy-private', 'hello', 'succeeded', 'old answer', 'old-key', 'local-owner', 'input-legacy-run', 0, 0, 0, 1, 1, 0);
      INSERT INTO events (id, run_id, state, at, kind)
        VALUES (1, 'legacy-run', 'succeeded', '2026-11-28T00:00:00Z', 'run.state_changed');
      INSERT INTO bot_computers (id, bot_id)
        VALUES ('de72a277-c69d-48dd-acaa-14f41a3b3614', 'legacy-bot');
      INSERT INTO memory_revisions (memory_id, version, operation, source)
        VALUES ('legacy-memory', 1, 'created', '{"kind":"legacy","userId":null,"runId":null,"actionId":null}');
      INSERT INTO bot_profile_revisions (bot_id, version, name, instructions)
        VALUES ('legacy-bot', 1, 'Legacy', 'Legacy instructions');
      INSERT INTO conversations (id, kind, bot_id, owner_id, workspace_id)
        VALUES ('legacy-private', 'private', 'legacy-bot', 'local-owner', 'local-workspace');
      INSERT INTO conversation_members (conversation_id, kind, member_id, role)
        VALUES ('legacy-private', 'user', 'local-owner', 'owner');
      INSERT INTO conversation_members (conversation_id, kind, member_id, role)
        VALUES ('legacy-private', 'bot', 'legacy-bot', 'member');
      INSERT INTO messages (sequence, id, conversation_id, author_kind, author_id, author_name, text, mentions, at, source, attachments)
        VALUES (1, 'input-legacy-run', 'legacy-private', 'user', 'local-owner', 'Local owner', 'hello', '[]', '2026-11-28T00:00:00Z', 'chat', '[]');
      INSERT INTO messages (sequence, id, conversation_id, author_kind, author_id, author_name, text, mentions, at, run_id, source, attachments)
        VALUES (2, 'reply-legacy-run', 'legacy-private', 'bot', 'legacy-bot', 'Legacy', 'old answer', '[]', '2026-11-28T00:00:00Z', 'legacy-run', 'chat', '[]');
    `));
  } finally { db.close(); }
}
