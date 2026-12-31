import { readSnapshot } from "./agent-snapshot.js";
import { createHash } from "node:crypto";
import type { ExecutionRequest, AutomationSource, RunFailureStage, RunState } from "@hyperbot/contracts";
import type { Sqlite } from "./database.js";

export function failureStage(error: string, fallback: RunFailureStage = "execution"): RunFailureStage {
  switch (error) {
    case "execution_authorization_revoked": return "authorization";
    case "action_expired": return "human_input";
    case "tool_outcome_unknown": return "tool";
    case "agent_iteration_limit": return "execution";
    case "handoff_invalid": case "handoff_bot_unavailable": case "handoff_policy_denied": return "handoff";
    case "agent_context_unfit": case "context_compressor_fallback": case "memory_retriever_fallback":
    case "memory_context_unavailable": case "input_artifact_context_unavailable": case "run_hooks_changed": return "context";
    case "computer_backend_changed": return "tool";
    case "host_restarted": case "worker_disconnected": case "worker_timeout": case "worker_unavailable":
    case "continuation_unavailable": return "worker";
    case "steering_unavailable": case "group_chat_unavailable": case "bot_handoff_unavailable": case "app_connections_unavailable": return "configuration";
    default: return fallback;
  }
}

type RunTrace = {
  runId: string;
  botId: string;
  executionId: string | null;
  workerId: string | null;
  conversationId: string | null;
  parentRunId: string | null;
  triggerSource: AutomationSource | "chat" | "task";
  triggerId: string | null;
  triggerOccurrenceId: string | null;
  triggerEventHash?: string;
  agentSessionId: string | null;
  resultMessageId: string | null;
  attempt: number;
};

export type DiagnosticActivity =
  | { event: "run.state_changed"; state: RunState; eventId: number; at: string; elapsedMs?: number; prefixInvalidations?: number;
      error?: string; failureStage?: RunFailureStage }
  | { event: "run.delivery"; deliveryId: string; deliveryAttempt: number; artifactId: string | null;
      messageId: string | null; status: "pending" | "published"; error?: "result_delivery_pending"; elapsedMs: number }
  | { event: "run.issue"; code?: string; failureStage?: RunFailureStage };
export type RunDiagnostic = RunTrace & DiagnosticActivity;
export type DiagnosticObserver = (diagnostic: RunDiagnostic) => void;

// Compare the host inputs that select the static prompt and tool declarations.
export function prefixInvalidations(db: Sqlite, runId: string, attempt: number): number {
  if (attempt === 0) return 0;
  const snapshots = db.prepare(`SELECT body FROM agent_requests
    WHERE run_id = ? AND attempt <= ? ORDER BY attempt`).iterate(runId, attempt);
  let previous: string | undefined;
  let changes = 0;
  for (const row of snapshots) {
    const request = readSnapshot(String(row.body)) as ExecutionRequest;
    const prefix = JSON.stringify([
      request.model, request.bot.instructions, request.protectedInstructions,
      request.tools, request.toolCatalog, request.runHooks?.deniedTools,
      !!request.inputArtifacts?.length, !!request.quotedMessage, !!request.teamDrafts?.length,
      !!request.triggerSource, request.nativeWindowTokens != null && request.hostHistory == null,
    ]);
    if (previous !== undefined && prefix !== previous) changes++;
    previous = prefix;
  }
  return changes;
}

export function runTrace(db: Sqlite, runId: string, attempt: number | undefined): RunTrace | undefined {
  const record = db.get<RunTrace & { sourceId: string; automation: AutomationSource | null }>(`
    SELECT r.id AS runId, r.bot_id AS botId, e.execution_id AS executionId, e.worker_id AS workerId,
      r.conversation_id AS conversationId, COALESCE(r.parent_run_id, (SELECT root_id FROM subagent_tasks WHERE child_id = r.id)) AS parentRunId,
      COALESCE(r.trigger_source, CASE WHEN r.origin_message_id IS NULL THEN 'task' ELSE 'chat' END) AS triggerSource,
      r.origin_message_id AS triggerId, NULL AS triggerOccurrenceId,
      COALESCE(r.parent_run_id, r.id) AS sourceId, COALESCE(parent.trigger_source, r.trigger_source) AS automation,
      COALESCE(a.session_id, a.run_id) AS agentSessionId, result.id AS resultMessageId,
      COALESCE(?, r.execution_attempt) AS attempt
    FROM runs r
    LEFT JOIN runs parent ON parent.id = r.parent_run_id
    LEFT JOIN run_attempt_executions e ON e.run_id = r.id AND e.attempt = COALESCE(?, r.execution_attempt)
    LEFT JOIN messages result ON result.run_id = r.id
    LEFT JOIN agent_requests a ON a.run_id = r.id AND a.attempt = COALESCE(?, r.execution_attempt)
    WHERE r.id = ?
  `, attempt ?? null, attempt ?? null, attempt ?? null, runId);
  if (!record) return undefined;
  const { sourceId, automation, ...trace } = record;
  // A normal chat must not install or scan three unrelated delivery stores.
  if (!automation) return trace;
  const delivery = db.get<{ id: string; occurrence: string | null; event: string | null }>(
    automation === "schedule" ? "SELECT schedule_id AS id, id AS occurrence, NULL AS event FROM schedule_occurrences WHERE run_id = ?"
    : automation === "webhook" ? "SELECT webhook_id AS id, NULL AS occurrence, external_id AS event FROM webhook_deliveries WHERE run_id = ?"
    : "SELECT trigger_id AS id, NULL AS occurrence, event_id AS event FROM connector_trigger_deliveries WHERE run_id = ?", sourceId);
  if (delivery) {
    trace.triggerId = delivery.id;
    trace.triggerOccurrenceId = delivery.occurrence;
    if (delivery.event) trace.triggerEventHash = createHash("sha256").update(delivery.event).digest("hex");
  }
  return trace;
}
