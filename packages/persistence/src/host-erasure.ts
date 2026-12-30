import type { Sqlite } from "./database.js";
import { checkpointWalTruncate } from "./wal-checkpoint.js";

/** Offline only. The embedding host has already fenced dispatch and proven durable settlement. */
export function eraseCheckpoint(db: Sqlite, authorize: () => { id: string; externalId: string; revision: string } | undefined) {
  db.exec("PRAGMA secure_delete = ON");
  const result = db.transaction(() => {
    const target = authorize();
    if (!target) return "unavailable" as const;
    const { id, externalId, revision } = target;
    // Keep effects with uncertain outcomes and executions with independent owners intact.
    if (db.get(`SELECT 1 FROM run_leases WHERE run_id = ?
        UNION ALL SELECT 1 FROM tool_pauses WHERE run_id = ?
        UNION ALL SELECT 1 FROM tool_calls WHERE run_id = ? AND status NOT IN ('complete','denied','failed')
        UNION ALL SELECT 1 FROM action_requests a JOIN tool_calls c ON c.id = a.id
          WHERE c.run_id = ? AND a.status = 'pending'
        UNION ALL SELECT 1 FROM host_tool_waits WHERE child_run_id = ? OR
          (run_id = ? AND (child_run_id IS NOT NULL OR (resolution_hash IS NULL AND cancelled = 0)))
        UNION ALL SELECT 1 FROM subagent_tasks WHERE child_id = ? OR root_id = ?
        UNION ALL SELECT 1 FROM artifacts WHERE run_id = ?
        UNION ALL SELECT 1 FROM memory_capture_jobs WHERE run_id = ?
        UNION ALL SELECT 1 FROM private_reply_waits WHERE recipient_run = ? LIMIT 1`,
        id, id, id, id, id, id, id, id, id, id, id)) return "in_use" as const;

    // Remove payloads, including the records which back tool-result pagination. Keep
    // model metering and the original run/key pair. No other Run can claim this key.
    db.run("DELETE FROM agent_pause_receipts WHERE event_id IN (SELECT event_id FROM agent_events WHERE run_id = ?)", id);
    db.run("DELETE FROM action_requests WHERE id IN (SELECT id FROM tool_calls WHERE run_id = ?)", id);
    for (const table of ["agent_requests", "context_snapshots", "agent_windows", "agent_events", "run_steering",
      "harness_sessions", "host_tool_waits", "tool_calls", "run_execution_events"]) {
      db.run(`DELETE FROM ${table} WHERE run_id = ?`, id);
    }
    db.run("UPDATE events SET payload = NULL, reference_id = NULL WHERE run_id = ?", id);
    db.run(`UPDATE runs SET input = '', output = NULL, output_preview = NULL, handoff_text = NULL,
      handoff_instruction = NULL, model = NULL WHERE id = ?`, id);
    // No valid submission can equal this marker. Existing readers still have the
    // external identity and context revision needed to reject stale submissions.
    db.run(`UPDATE host_executions SET request = ?, submitted_tool_catalog = NULL, route_version = NULL
      WHERE run_id = ?`, JSON.stringify({ erased: true, version: 1, externalId, input: "", context: { revision, history: [] } }), id);
    return "erased" as const;
  });
  if (result !== "erased") return result;
  // Include free pages from older versions with secure_delete disabled. A busy
  // reader can delay the truncate. Repeating the same operation is safe.
  db.exec("VACUUM");
  const checkpoint = checkpointWalTruncate(db);
  return checkpoint?.busy === 0 && checkpoint.log === 0 ? result : "checkpoint_pending" as const;
}
