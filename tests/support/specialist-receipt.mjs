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
