import { DatabaseSync } from "node:sqlite";

// Inspect only the test-owned database. A completed wait can return an error
// for an unknown name. Its status alone cannot prove which output was returned.
function returnedResult(database, parent, child) {
  const db = new DatabaseSync(database, { readOnly: true });
  try {
    return !!db.prepare(`
      SELECT 1 FROM tool_calls
      WHERE run_id = ? AND attempt = ? AND name = 'wait_agent' AND status = 'complete'
        AND json_extract(parameters, '$.name') = ?
        AND json_extract(content, '$.id') = ? AND json_extract(content, '$.state') = 'succeeded'
        AND json_extract(content, '$.output') = ?
      LIMIT 1
    `).get(parent.id, parent.attempt ?? 0, child.name, child.id, child.output);
  } finally { db.close(); }
}

export async function auditHandoff(client, database, parent, code) {
  const tasks = await client.listSubagents(parent.id);
  const child = tasks.length === 1 ? tasks[0] : undefined;
  const assignment = child && await client.getRun(child.id);
  return {
    oneSpecialist: !!child,
    spawnedReviewer: child?.mode === "spawn" && child.role === "review" && child.name === "audit",
    codeInAssignment: assignment?.input.includes(code) ?? false,
    specialistSucceeded: child?.state === "succeeded",
    codeInSpecialistReply: child?.output?.includes(code) ?? false,
    matchingWait: child?.state === "succeeded" && returnedResult(database, parent, child),
    parentSucceeded: parent.state === "succeeded",
    exactParentReply: parent.output?.trim() === code,
  };
}

// Failure diagnostics only. Records states, error codes and tool names, never
// assignment text, replies or tool arguments, so a failed live handoff shows
// whether the specialist failed, was interrupted, or was never waited for.
export function handoffDiagnostics(database, parent) {
  const db = new DatabaseSync(database, { readOnly: true });
  try {
    const specialists = db.prepare(`
      SELECT s.name, s.mode, s.role, r.state, r.error FROM subagent_tasks s JOIN runs r ON r.id = s.child_id
      WHERE s.root_id = ? AND s.attempt = ? ORDER BY s.rowid
    `).all(parent.id, parent.attempt ?? 0).map(row => ({ ...row }));
    const parentCalls = db.prepare(`
      SELECT name, status FROM tool_calls WHERE run_id = ? AND attempt = ?
        AND name IN ('spawn_agent', 'fork_agent', 'wait_agent', 'message_agent', 'interrupt_agent') ORDER BY rowid
    `).all(parent.id, parent.attempt ?? 0).map(row => ({ ...row }));
    const childIds = db.prepare("SELECT child_id AS id FROM subagent_tasks WHERE root_id = ? AND attempt = ?")
      .all(parent.id, parent.attempt ?? 0);
    const specialistModelCalls = childIds.map(({ id }) => ({ ...db.prepare(`
      SELECT COUNT(*) AS calls, COUNT(CASE WHEN json_extract(usage, '$.status') = 'unknown' THEN 1 END) AS unknown
      FROM agent_model_calls WHERE run_id = ? AND denied = 0
    `).get(id) }));
    return { parentState: parent.state, parentError: parent.error ?? null, specialists, parentCalls, specialistModelCalls };
  } finally { db.close(); }
}
