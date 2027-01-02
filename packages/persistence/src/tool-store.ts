import { isDeepStrictEqual } from "node:util";
import { createHash, randomUUID } from "node:crypto";
import type { ActionResolution, Artifact, ToolDefinition, WorkerToolCall } from "@hyperbot/contracts";
import type { ArtifactStore } from "@hyperbot/core";
import type { Sqlite } from "./database.js";

export type SavedArtifact = Artifact & { sha256: string; intermediate?: boolean };
type ArtifactUpload = { id: string; userId: string; appId: string; groupId: string | null };

export interface ToolPause { runId: string; continuation: string; expiresAt: number; workerId: string | null; nativeExecutionId: string | null }
export interface ToolCallRecord {
  id: string;
  runId: string;
  interruptId: string;
  name: string;
  version: string;
  effect: ToolDefinition["effect"] | null;
  binding: string | null;
  parameters: Record<string, unknown>;
  status: "ready" | "pending" | "executing" | "complete" | "denied" | "failed" | "unknown" | "skipped";
  content: string | null;
  imageRef: string | null;
  hostApproval?: boolean;
  hostWait?: boolean;
}

// Inspect the whole response before the checkpoint truncates or redacts it.
// This is evidence for the next turn only. Never change dispatch, approval,
// retry or paging permissions based on provider-controlled content.
const failedStatuses = new Set([
  "failed", "error", "denied", "timed_out", "package_install_failed", "sandbox_unavailable",
  "output_unavailable", "output_too_large", "invalid_workspace", "invalid_packages", "invalid_artifact_ids",
  "input_unavailable_or_too_large", "invalid_request",
]);

export function reportedFailure(content: string | null): boolean {
  if (!content?.trimStart().startsWith("{")) return false;
  try {
    const data = JSON.parse(content);
    return data.isError === true || data.ok === false || failedStatuses.has(data.status)
      || (Number.isInteger(data.exitCode) && data.exitCode !== 0);
  } catch {
    return false;
  }
}

export interface PreparedCall extends WorkerToolCall {
  definition?: ToolDefinition;
  binding?: string;
  connectorSource?: "hyperbot" | "hyperbot_mcp";
  hostApproval?: boolean;
  preflightDenied?: boolean;
  denial?: "invalid_arguments" | "tool_unavailable";
}

const artifactSelect = `SELECT a.id, a.run_id AS runId, a.name, a.media_type AS mediaType, a.size,
  a.created_at AS createdAt, COALESCE(r.group_id, u.group_id) AS groupId, a.published
  FROM artifacts a LEFT JOIN runs r ON r.id = a.run_id LEFT JOIN artifact_uploads u ON u.artifact_id = a.id`;
const pauseSelect = `SELECT run_id AS runId, continuation, expires_at AS expiresAt, worker_id AS workerId,
  native_execution_id AS nativeExecutionId FROM tool_pauses`;
const noLease = "NOT EXISTS (SELECT 1 FROM run_leases WHERE run_leases.run_id = tool_pauses.run_id)";
const runningPause = "AND EXISTS (SELECT 1 FROM runs WHERE runs.id = tool_pauses.run_id AND runs.state = 'running')";

export class ToolStore {
  constructor(private db: Sqlite) {}

  loadedSkillBindings(runId: string, attempt: number): string[] {
    return this.db.all<{ binding: string }>(`SELECT DISTINCT binding FROM tool_calls
      WHERE run_id = ? AND attempt = ? AND name = 'read_skill' AND status = 'complete' AND binding IS NOT NULL`,
      runId, attempt).map(row => row.binding);
  }

  searchedMemoryNotes(runId: string, attempt: number): { id: string; text: string; version?: number }[] {
    return this.db.all(`SELECT DISTINCT hit.value ->> '$.id' AS id, hit.value ->> '$.text' AS text,
        hit.value ->> '$.version' AS version
      FROM tool_calls c, json_each(c.memory_refs) hit
      WHERE c.run_id = ? AND c.attempt = ? AND c.status = 'complete' AND c.memory_refs IS NOT NULL`, runId, attempt);
  }

  enabled(botId: string): Set<string> {
    return new Set(this.db.all<{ name: string }>("SELECT name FROM bot_tools WHERE bot_id = ?", botId).map(({ name }) => name));
  }

  setEnabled(botId: string, name: string, enabled: boolean): void {
    if (enabled) this.db.prepare("INSERT OR IGNORE INTO bot_tools VALUES (?, ?)").run(botId, name);
    else this.db.prepare("DELETE FROM bot_tools WHERE bot_id = ? AND name = ?").run(botId, name);
  }

  // Match only previously committed rounds of this attempt. The model's
  // bounded checkpoint is advisory, never the source of truth for writes.
  private previousWrite(runId: string, attempt: number, call: PreparedCall): string | undefined {
    const boundary = this.db.get<{ position: number }>(`SELECT rowid AS position FROM tool_calls
      WHERE run_id = ? AND attempt = ? AND id = (
        SELECT json_extract(payload, '$.writeBoundary') FROM events
        WHERE run_id = ? AND kind = 'run.continuation_checkpoint' ORDER BY id DESC LIMIT 1
      )`, runId, attempt, runId);
    if (!boundary) return;
    const receipts = this.db.prepare(`
      SELECT id, parameters FROM tool_calls
      WHERE run_id = ? AND attempt = ? AND rowid <= ? AND effect = 'write' AND status = 'complete'
        AND name = ? AND version = ? AND binding IS ? AND connector_source IS ? ORDER BY rowid DESC
    `).iterate(runId, attempt, boundary.position, call.name, call.definition!.version, call.binding ?? null, call.connectorSource ?? null);
    for (const row of receipts) {
      if (isDeepStrictEqual(JSON.parse(String(row.parameters)), call.parameters)) {
        return this.completedResult(runId, String(row.id));
      }
    }
  }

  createPause(runId: string, continuation: string, calls: PreparedCall[], expiresAt: number,
              workerId?: string, nativeExecutionId?: string): { id: string; kind: "approval" | "clarification" }[] {
    this.db.prepare("INSERT INTO tool_pauses (run_id, continuation, expires_at, worker_id, native_execution_id) VALUES (?, ?, ?, ?, ?)")
      .run(runId, continuation, expiresAt, workerId ?? null, nativeExecutionId ?? null);
    const actions: { id: string; kind: "approval" | "clarification" }[] = [];
    const attempt = this.db.get<{ attempt: number }>("SELECT execution_attempt AS attempt FROM runs WHERE id = ?", runId)!.attempt;
    for (const call of calls) {
      const id = randomUUID();
      const effect = call.definition?.effect;
      const receipt = effect === "write" && !call.hostApproval ? this.previousWrite(runId, attempt, call) : undefined;
      const needsAction = (effect === "write" && !call.hostApproval) || effect === "user_input";
      const status = receipt !== undefined ? "complete" : !effect ? "denied" : needsAction ? "pending" : "ready";
      this.db.prepare(`
        INSERT INTO tool_calls (id, run_id, continuation, interrupt_id, model_call_id, name, version,
          parameters, status, content, binding, attempt, effect, host_approval, connector_source)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(id, runId, continuation, call.interruptId, call.callId, call.name, call.definition?.version ?? "",
        JSON.stringify(effect ? call.parameters : {}), status, receipt ?? (effect ? null : call.preflightDenied
          ? JSON.stringify({ error: "tool_not_dispatched", next: "Look up the exact tool schema and check the arguments before requesting approval." })
          : call.denial === "invalid_arguments"
          ? JSON.stringify({ error: "invalid_arguments", next: "Check required fields and argument types against the current tool schema." })
          : JSON.stringify({ error: "tool_unavailable", message: "Tool unavailable.", next: "Check the current tool list or choose an available alternative." })),
        call.binding ?? null, attempt, effect ?? null, Number(call.hostApproval === true), call.connectorSource ?? null);
      if (status === "pending") {
        actions.push({ id, kind: effect === "write" ? "approval" : "clarification" });
      }
    }
    return actions;
  }

  pause(runId: string): ToolPause | undefined {
    return this.db.get(`${pauseSelect} WHERE run_id = ?`, runId);
  }

  expired(now: number): ToolPause[] {
    // A preserved pause of an interrupted action_expired run is kept for re-approval and must not expire again.
    return this.db.all(`${pauseSelect} WHERE expires_at <= ? AND ${noLease} ${runningPause}`, now);
  }

  lostContinuations(workerId: string): ToolPause[] {
    return this.db.all(`${pauseSelect} WHERE worker_id IS NOT NULL AND worker_id <> ? AND ${noLease} ${runningPause}`, workerId);
  }

  hasPauses(): boolean {
    return !!this.db.get(`SELECT 1 FROM tool_pauses WHERE 1 ${runningPause} LIMIT 1`);
  }

  calls(pause: ToolPause): ToolCallRecord[] {
    return this.db.all<Omit<ToolCallRecord, "parameters" | "hostApproval" | "hostWait">
      & { parameters: string; hostApproval: number; hostWait: number }>(`
      SELECT c.id, c.run_id AS runId, c.interrupt_id AS interruptId, c.name, c.version, c.effect,
        c.parameters, c.status, c.content, c.binding, image.digest AS imageRef,
        c.host_approval AS hostApproval, EXISTS (SELECT 1 FROM host_tool_waits w WHERE w.call_id = c.id) AS hostWait
      FROM tool_calls c LEFT JOIN tool_result_images image ON image.call_id = c.id
      WHERE c.run_id = ? AND c.continuation = ?
      AND c.attempt = (SELECT execution_attempt FROM runs WHERE id = c.run_id) ORDER BY c.rowid
    `, pause.runId, pause.continuation).map(({ hostApproval, hostWait, ...row }) => ({
      ...row, parameters: JSON.parse(row.parameters) as Record<string, unknown>,
      ...(hostApproval && { hostApproval: true }), ...(hostWait && { hostWait: true }),
    }));
  }

  completedResult(runId: string, id: string): string | undefined {
    return this.db.get<{ content: string }>(`
      SELECT c.content FROM tool_calls c JOIN runs r ON r.id = c.run_id
      WHERE c.id = ? AND c.run_id = ? AND c.attempt = r.execution_attempt AND c.status = 'complete'
    `, id, runId)?.content;
  }

  completedCall(runId: string, id: string): { content: string; hostWait?: boolean; name?: string } | undefined {
    const row = this.db.get<{ content: string; hostWait: number; name: string }>(`
      SELECT c.content, c.name, EXISTS (SELECT 1 FROM host_tool_waits w WHERE w.call_id = c.id) AS hostWait
      FROM tool_calls c JOIN runs r ON r.id = c.run_id
      WHERE c.id = ? AND c.run_id = ? AND c.attempt = r.execution_attempt AND c.status = 'complete'
    `, id, runId);
    return row ? { content: row.content, name: row.name, ...(row.hostWait ? { hostWait: true } : {}) } : undefined;
  }

  *completedResultsWithArgument(runId: string, names: readonly string[], argument: string): Iterable<string> {
    if (!names.length) return;
    const placeholders = names.map(() => "?").join(", ");
    const query = this.db.prepare(`SELECT c.content FROM tool_calls c JOIN runs r ON r.id = c.run_id
      WHERE c.run_id = ? AND c.attempt = r.execution_attempt AND c.status = 'complete'
        AND c.name IN (${placeholders}) AND json_type(c.parameters, ?) IS NOT NULL
      ORDER BY c.rowid DESC`);
    for (const row of query.iterate(runId, ...names, "$." + argument)) {
      if (typeof row.content === "string") yield row.content;
    }
  }

  rememberImage(id: string, data: string): void {
    const digest = createHash("sha256").update(data).digest("hex");
    this.db.prepare("INSERT INTO tool_result_images VALUES (?, ?, ?)").run(id, digest, data);
  }

  image(runId: string, attempt: number, digest: string): string | null {
    return this.db.get<{ data: string }>(`SELECT image.data FROM tool_result_images image
      JOIN tool_calls call ON call.id = image.call_id
      WHERE image.digest = ? AND call.run_id = ? AND call.attempt = ? AND call.status = 'complete' LIMIT 1`,
      digest, runId, attempt)?.data ?? null;
  }

  clearPause(runId: string): void {
    this.db.prepare("DELETE FROM tool_pauses WHERE run_id = ?").run(runId);
  }

  interrupt(runId: string): void {
    this.db.prepare(`
      UPDATE tool_calls SET status = CASE WHEN status = 'executing' THEN 'unknown'
        WHEN status = 'ready' THEN 'skipped' ELSE 'denied' END
      WHERE run_id = ? AND status IN ('pending', 'ready', 'executing')
    `).run(runId);
    this.clearPause(runId);
    this.db.prepare("DELETE FROM tool_result_images WHERE call_id IN (SELECT id FROM tool_calls WHERE run_id = ?)").run(runId);
  }

  answerCall(id: string, resolution: ActionResolution): boolean {
    const toolStatus = resolution.decision === "approve" ? "ready" : resolution.decision === "deny" ? "denied" : "complete";
    const result = resolution.decision === "answer" ? resolution.text
      : resolution.decision === "deny" ? "The user declined this tool call." : null;
    return this.db.prepare("UPDATE tool_calls SET status = ?, content = ? WHERE id = ? AND status = 'pending'")
      .run(toolStatus, result, id).changes === 1;
  }

  // A distinct continuation keeps inner receipts out of the Worker's reply list.
  programRead(parent: ToolCallRecord, step: PreparedCall): ToolCallRecord {
    const definition = step.definition?.effect === "read" ? step.definition : undefined;
    const id = randomUUID();
    const inserted = this.db.prepare(`INSERT INTO tool_calls
      (id, run_id, continuation, interrupt_id, model_call_id, name, version, parameters, status, content, binding, attempt, effect)
      SELECT ?, c.run_id, ?, ?, ?, ?, ?, ?, ?, ?, ?, c.attempt, ? FROM tool_calls c JOIN runs r ON r.id = c.run_id
      WHERE c.id = ? AND c.run_id = ? AND c.attempt = r.execution_attempt AND c.status = 'executing' AND r.state = 'running'`)
      .run(id, step.callId, step.interruptId, step.callId, step.name, definition?.version ?? "",
        JSON.stringify(definition ? step.parameters : {}), definition ? "ready" : "denied",
        definition ? null : "Read unavailable", step.binding ?? null, definition?.effect ?? null, parent.id, parent.runId);
    if (!inserted.changes || !definition) throw new Error("Read unavailable");
    return { id, runId: parent.runId, name: step.name, interruptId: step.interruptId,
      version: definition.version, effect: "read", binding: step.binding ?? null,
      parameters: step.parameters, status: "ready", content: null, imageRef: null };
  }

  beginCall(id: string): boolean {
    return this.db.prepare("UPDATE tool_calls SET status = 'executing' WHERE id = ? AND status = 'ready'").run(id).changes === 1;
  }

  denyUnstartedCall(id: string, content: string): boolean {
    return this.db.prepare("UPDATE tool_calls SET status = 'denied', content = ? WHERE id = ? AND status = 'ready'")
      .run(content, id).changes === 1;
  }

  finishCall(id: string, status: "complete" | "failed" | "unknown", content: string): boolean {
    return this.db.prepare("UPDATE tool_calls SET status = ?, content = ? WHERE id = ? AND status = 'executing'")
      .run(status, content, id).changes === 1;
  }

  registerArtifact(artifact: Artifact & { intermediate?: boolean }, sha256?: string): void {
    this.db.cached(`
      INSERT INTO artifacts (id, run_id, name, media_type, size, created_at, intermediate, sha256) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(artifact.id, artifact.runId, artifact.name, artifact.mediaType, artifact.size, artifact.createdAt,
      Number(!!artifact.intermediate), sha256 || null);
  }

  recordUpload(artifact: SavedArtifact, userId: string, appId: string | null, key: string): void {
    this.registerArtifact(artifact, artifact.sha256);
    this.db.prepare("INSERT INTO artifact_uploads VALUES (?, ?, ?, ?, ?)").run(artifact.id, userId, appId ?? "", key, artifact.groupId);
  }

  uploadOwner(id: string): ArtifactUpload | undefined {
    return this.db.get<ArtifactUpload>(`SELECT artifact_id AS id, owner_id AS userId, application_id AS appId, group_id AS groupId
      FROM artifact_uploads WHERE artifact_id = ?`, id);
  }

  uploadReceipt(userId: string, appId: string | null, key: string) {
    return this.db.get<{ id: string; sha256: string }>(`SELECT u.artifact_id AS id, d.sha256
      FROM artifact_uploads u JOIN artifacts d ON d.id = u.artifact_id AND d.sha256 IS NOT NULL
      WHERE u.owner_id = ? AND u.application_id = ? AND u.request_key = ?`, userId, appId ?? "", key);
  }

  readContent(storage: ArtifactStore, { id, size }: Pick<Artifact, "id" | "size">): Uint8Array | undefined {
    try {
      const bytes = storage.read(id);
      if (!(bytes instanceof Uint8Array) || bytes.byteLength !== size) return undefined;
      const saved = this.db.get<{ sha256: string }>("SELECT sha256 FROM artifacts WHERE id = ? AND sha256 IS NOT NULL", id);
      return !saved || createHash("sha256").update(bytes).digest("hex") === saved.sha256 ? bytes : undefined;
    } catch {
      return undefined;
    }
  }

  readIntermediate(storage: ArtifactStore, runId: string, id: string, maxBytes: number): Uint8Array | undefined {
    const file = this.db.get<{ id: string; size: number }>(`
      SELECT a.id, a.size FROM artifacts a JOIN runs r ON r.id = a.run_id
      JOIN tool_calls c ON c.id = a.id AND c.run_id = r.id AND c.attempt = r.execution_attempt
      WHERE a.run_id = ? AND a.id = ? AND a.intermediate = 1 AND c.status = 'complete' AND a.size <= ?
    `, runId, id, maxBytes);
    return file && this.readContent(storage, file);
  }

  publishArtifact(id: string): boolean {
    return this.db.prepare("UPDATE artifacts SET published = 1 WHERE id = ? AND published = 0 AND intermediate = 0").run(id).changes === 1;
  }

  artifact(id: string): Artifact | undefined {
    const row = this.db.get<Artifact>(`${artifactSelect} WHERE a.id = ? AND a.intermediate = 0`, id);
    return row && { ...row, published: !!row.published };
  }

  artifacts(runId: string, includePrivate: boolean, includeIntermediate = false): Artifact[] {
    if (!this.db.get("SELECT 1 FROM artifacts LIMIT 1")) return [];
    return this.db.all<Artifact>(`${artifactSelect} WHERE a.run_id = ? AND (? = 1 OR a.intermediate = 0) AND (? = 1 OR a.published = 1) ORDER BY a.rowid`,
      runId, Number(includeIntermediate), Number(includePrivate)).map((item) => ({ ...item, published: !!item.published }));
  }

  groupArtifacts(groupId: string): Artifact[] {
    return this.db.all<Artifact>(`${artifactSelect} WHERE COALESCE(r.group_id, u.group_id) = ? AND a.published = 1 ORDER BY a.rowid DESC LIMIT 100`, groupId)
      .map((item) => ({ ...item, published: true }));
  }

  botArtifacts(botId: string): Artifact[] {
    return this.db.all<Artifact>(`${artifactSelect} WHERE a.intermediate = 0 AND (
      (r.bot_id = ? AND r.group_id IS NULL) OR EXISTS (SELECT 1 FROM run_artifact_inputs i JOIN runs ir ON ir.id = i.run_id
        WHERE i.artifact_id = a.id AND ir.bot_id = ? AND ir.group_id IS NULL))
      ORDER BY a.rowid DESC LIMIT 100`, botId, botId).map((item) => ({ ...item, published: !!item.published }));
  }

  inputArtifacts(runId: string): Artifact[] {
    if (!this.db.get("SELECT 1 FROM artifacts LIMIT 1")) return [];
    return this.db.all<Artifact>(`${artifactSelect} JOIN run_artifact_inputs input ON input.artifact_id = a.id
      WHERE input.run_id = ? ORDER BY input.rowid`, runId).map((item) => ({ ...item, published: !!item.published }));
  }

  attemptedDelegation(runId: string, attempt: number): boolean {
    return !!this.db.get("SELECT 1 FROM tool_calls WHERE run_id = ? AND attempt = ? AND name = 'delegate' LIMIT 1", runId, attempt);
  }

  delegationPublicReply(runId: string): string | undefined {
    const call = this.db.get<{ text: string }>(`SELECT json_extract(parameters, '$.public_reply') AS text
      FROM tool_calls WHERE run_id = ? AND name = 'delegate' AND status = 'complete'
      AND json_type(parameters, '$.public_reply') = 'text' LIMIT 1`, runId);
    return call?.text.trim().toWellFormed();
  }

  hasUnknownCalls(runId: string): boolean {
    return !!this.db.get("SELECT 1 FROM tool_calls WHERE run_id = ? AND status = 'unknown' LIMIT 1", runId);
  }

  hasNonReplayableCalls(runId: string): boolean {
    return !!this.db.get(`SELECT 1 FROM tool_calls WHERE run_id = ? AND (
      status IN ('executing', 'unknown') OR (effect IS NULL AND name = 'computer_request_takeover')
      OR (status IN ('complete', 'failed') AND (
        effect IS NULL OR effect IN ('write', 'desktop', 'handoff') OR name = 'computer_request_takeover'
      ))
    ) LIMIT 1`, runId);
  }

  hasExecutingCalls(runId: string): boolean {
    return !!this.db.get(`SELECT 1 FROM tool_calls c WHERE run_id = ? AND status = 'executing'
      AND NOT EXISTS (SELECT 1 FROM runs peer WHERE c.name = 'send_bot_message'
        AND peer.parent_run_id = c.run_id AND peer.request_key = 'private-message:' || c.id)
      AND NOT EXISTS (SELECT 1 FROM private_reply_waits w WHERE w.call_id = c.id)
      AND NOT EXISTS (SELECT 1 FROM subagent_tasks s WHERE s.wait_call = c.id)
      AND NOT EXISTS (SELECT 1 FROM host_tool_waits w WHERE w.call_id = c.id AND w.cancelled = 0) LIMIT 1`, runId);
  }

  hasUnconfirmedSideEffects(runId: string): boolean {
    return !!this.db.get(`SELECT 1 FROM tool_calls WHERE run_id = ? AND status IN ('executing', 'unknown')
      AND (effect IS NULL OR effect IN ('write', 'desktop'))
      AND NOT EXISTS (SELECT 1 FROM host_tool_waits w WHERE w.call_id = tool_calls.id AND w.kind = 'approval') LIMIT 1`, runId);
  }

}
