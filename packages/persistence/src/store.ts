import { workspaceModes, workspaceMode } from "@hyperbot/contracts";
import { visibleReferences } from "./visible-references.js";
import { eraseCheckpoint } from "./host-erasure.js";
import { checkpointWalTruncate } from "./wal-checkpoint.js";
import { ApprovalRules } from "./approval-rules.js";
import { type GroupAudience, type ReplyOptions } from "@hyperbot/contracts";
import type { ExpiredApprovalSummary, SavedLocation, GroupSettings, GroupSettingsEdit } from "@hyperbot/contracts";
import { conversationInput } from "./conversation-ledger.js";
import { GroupTeamStore, awaitingTeam } from "./group-team.js";
import { memoryIndexTerms, type SubagentCommand } from "@hyperbot/core";
import type { ContinuationCheckpoint, ContinuationToolReceipt, Subagent, GroupRouteDecision, TrajectoryQuery, TrajectoryReport, TrajectoryRun } from "@hyperbot/contracts";
import { createHash, randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { AccessStore, localAdmin, localOwnerId, subjectManages, type Principal } from "./access.js";
import { migrateAbout, migrateReplyOptions, migrateReceipts, migrateCompactState, migrateGroupReplies, migrateScheduleApps, Sqlite, chatMatch, migrateChatIndex, migrateSubagents, migrateMemoryIndex, migrateMemoryExpiry, migrateWebhookConditions, migrateOwnerMemory, migrateLocations, migrateMemoryPolicy, migratePreferenceAudience, migrateHistoryProgress, migrateScheduleChecks, migrateSkippedTools, migrateSpecialistLinks, migrateTimeZones, migrateApprovalRules, migrateChatArchives, migrateLocalHarnesses, migrateHarnessSessions, migrateConnectorCredentials, migrateRunOriginIndex, migrateConnectorIdentity, migrateAutomaticTeams, migrateManagedRoles, migrateProjectSessions, migrateGroupSettings, migrateCaptureBoundaries, migrateOwnerAutoApproval, migratePrivateReplyWaits, migrateSvgArtifacts } from "./database.js";
import { automaticTeam, matchesReplySession, parseRole, projectHistory, recentDeliveries, recentProjects, roleKey, sameRole, teammates, type ManagedCandidate } from "./automatic-teams.js";
import { schema, version as schemaVersion } from "./sqlite-schema.js";
import { uploadMediaType } from "./artifact-media.js";
import type { ArtifactStore, CapturedMemoryChange, ContextSummary, GroupTeamPlanner } from "@hyperbot/core";
import type { RuntimeStorePolicies } from "./runtime-store.js";
import { disabledRunCode, FeatureSwitches } from "./features.js";
import { agentHostReplySchemas, isWorkerMessage, type AgentHostRequest, type RoomTurn, type RoomAudience } from "@hyperbot/agent-core";
import { packSnapshot, readSnapshot } from "./agent-snapshot.js";
import { AgentStateConflict, InvalidAgentState } from "./agent-state.js";
import { ConnectionStore } from "./connections.js";
import { safeMemoryReviewText, eligibleStatements, groupEvidence, groupStatement } from "./memory-eligibility.js";
import { SqliteMemories, backfillMemories } from "@hyperbot/memory-sqlite";
import { ConnectorTriggerStore } from "./connector-triggers.js";
import type { VerifiedTriggerEvent } from "@hyperbot/core";
import { containsRoomProtocol } from "./room-turn.js";
import { conversationMessage, GroupStore } from "./groups.js";
import { sqliteStateFactories, type StateFactories } from "./state-plugins.js";
import { NativeGroupPublisher, ResultDeliveries } from "./result-deliveries.js";
import { WebhookStore, webhookInput, type WebhookRecord } from "./webhooks.js";
import { ScheduleStore, nextScheduledAt, validWallClock, type ScheduleRecord } from "./schedules.js";
import { ToolStore, reportedFailure, type PreparedCall, type SavedArtifact, type ToolPause } from "./tool-store.js";
import { openForSteering, RunSteeringStore } from "./run-steering.js";
import { ModelUsageStore } from "./model-usage.js";
import { TrajectoryStore } from "./trajectory.js";
import { WorkspaceStore } from "./workspaces.js";
import { defaultBotInstructions, isTerminal, type ActionInboxEvent, type ActionRequest, type ActionResolution, type Artifact, type ArtifactReference, type AutomationLatestResult, type AutomationSource,
  type AutomationDelivery, type Bot, type BotEdit, type ContextSource, type ContextStrategy, type Conversation, type ConversationPage, type ConversationRunSnapshot,
  type AuxiliaryModels, type BotModel, type Delegation, type ExecutionEvent, type HarnessPhase, type ExecutionRequest, type HostExecution, type HostExecutionRequest,
  type HostToolResolution, type HostToolWait,
  type Group, GroupChatPage, GroupMember, type GroupDispatch, type GroupMessage, type GroupRunContext, type MemberKind, type MessageDispatch, type MemoryEdit, type MemoryImportItem, type MemoryImportResult, type MemorySettings, type MemorySource, type MemoryVisibility,
  type ResultDelivery, type Run, type RunContext, type RunEvent, type RunEventFilter, type RunPage, type RunQuery,
  type ModelCallPurpose, type RunFailureStage, type RunOutputChange, type RunProgressKind, type RunProgressUpdate, type UsageDimension, type RunState, type RunSummary,
  type Schedule, type ScheduleOccurrence, type ToolDefinition, type Turn, type WebhookReceipt, type WorkerToolCall } from "@hyperbot/contracts";
import { runProgressBinding, conversationScheduleTool, evaluateProgressUpdate, formatCancelConfirmation, formatInstantStatusReply, materializeContext, maxProgressTextLength, redactProgressText, type ActiveFollowUpIntent, type ProgressPolicy, type ToolCallFingerprint, type ApplicationSubject, type MemoryStore, type ResultPublisher,
  type ToolContext, type ToolScope } from "@hyperbot/core";
import { failureStage, prefixInvalidations, runTrace, type DiagnosticActivity, type DiagnosticObserver } from "./run-diagnostics.js";

export type ContextSnapshot = Omit<RunContext, "runId" | "attempt" | "createdAt" | "modelHistory">;

// Only members eligible for this selection may contribute public role labels.
function roomRoles(members: GroupMember[]) {
  const roles = members.flatMap(m => m.responsibility ? [[m.id, m.responsibility] as const] : []);
  return roles.length ? { roles: Object.fromEntries(roles) } : {};
}

function publicRunEvent({ id, type, runId, state, at, referenceId, payload }: RunEventRow): RunEvent {
  if (type === "action.required" || type === "action.resolved" || type === "action.expired") {
    return { id, runId, at, type, actionId: referenceId };
  }
  if (type === "artifact.published") return { id, runId, at, type, artifactId: referenceId };
  if (type === "run.output_changed") return { id, runId, at, type, change: JSON.parse(payload!) as RunOutputChange };
  if (type === "run.progress_updated") return { id, runId, at, type, update: JSON.parse(payload!) as RunProgressUpdate };
  if (type === "run.delivery_changed") {
    const delivery = JSON.parse(payload!) as Pick<ResultDelivery, "id" | "artifactId" | "status">;
    return { id, runId, at, type, delivery };
  }
  const details = payload ? JSON.parse(payload) as { attempt?: number; error?: string; failureStage?: RunFailureStage; continuationRound?: number } : undefined;
  return { id, runId, at, type, state, ...(details?.attempt ? { attempt: details.attempt } : {}),
    ...(details?.continuationRound ? { continuationRound: details.continuationRound } : {}),
    ...(details?.error ? { error: details.error, failureStage: details.failureStage ?? failureStage(details.error) } : {}) };
}

const privateUpdatePrefix = "\x01private-update:";
const ownerUpdateBudget = 8 * 1024;
const pendingUserAction = `EXISTS (SELECT 1 FROM tool_pauses p JOIN tool_calls c
  ON c.run_id = p.run_id AND c.continuation = p.continuation WHERE p.run_id = runs.id AND c.status = 'pending')`;
// Only a separate owner post may pass a parked Home question. A pending
// approval, handoff, scheduled speaker or leased turn still holds the queue.
const parkedHomeQuestion = `EXISTS (
  SELECT 1 FROM automatic_teams team
  JOIN messages input ON input.id = runs.origin_message_id AND input.conversation_id = team.group_id
  JOIN tool_pauses pause ON pause.run_id = prior.id
  JOIN tool_calls call ON call.run_id = prior.id AND call.continuation = pause.continuation
  JOIN action_requests question ON question.id = call.id
  WHERE team.group_id = runs.group_id AND prior.group_id = runs.group_id
    AND team.home_id = runs.bot_id AND team.owner_id = runs.owner_id AND prior.owner_id = team.owner_id
    AND runs.application_id IS NULL AND prior.application_id IS NULL
    AND runs.parent_run_id IS NULL AND prior.parent_run_id IS NULL
    AND runs.handoff_bot_id IS NULL AND prior.handoff_bot_id IS NULL
    AND runs.request_key GLOB 'group:*' AND prior.request_key GLOB 'group:*'
    AND input.author_kind = 'user' AND input.author_id = team.owner_id AND input.source = 'chat'
    AND input.group_route IS NULL AND prior.origin_message_id <> runs.origin_message_id
    AND call.name = 'ask_user' AND call.effect = 'user_input' AND call.status = 'pending'
    AND question.kind = 'clarification' AND question.status = 'pending'
    AND NOT EXISTS (SELECT 1 FROM tool_calls other WHERE other.run_id = prior.id
      AND other.status = 'pending' AND other.id <> call.id)
)`;
const activeWait = "EXISTS (SELECT 1 FROM tool_calls c WHERE c.id = s.wait_call AND c.status = 'executing')";
const pendingSpecialist = `EXISTS (SELECT 1 FROM subagent_tasks s WHERE s.root_id = runs.id
  AND s.attempt = runs.execution_attempt AND ${activeWait})`;
// A private send is a durable tool pause. The recipient request key already
// binds this exact call to one child, including after a process restart.
const peerWait = (parent: "runs" | "prior") => `EXISTS (SELECT 1 FROM runs peer JOIN tool_calls tc ON tc.run_id = ${parent}.id
  AND tc.attempt = ${parent}.execution_attempt AND tc.name = 'send_bot_message' AND tc.status = 'executing'
  WHERE peer.parent_run_id = ${parent}.id AND ${parent}.group_id IS NULL AND peer.group_id IS NULL
    AND peer.request_key = 'private-message:' || tc.id AND peer.state IN ('queued','running'))`;
const pendingPrivate = (parent: "runs" | "prior") => `(${peerWait(parent)} OR EXISTS (
  SELECT 1 FROM private_reply_waits w JOIN tool_calls tc ON tc.id = w.call_id
  WHERE tc.run_id = ${parent}.id AND tc.attempt = ${parent}.execution_attempt AND tc.status = 'executing'))`;
const pendingPeer = pendingPrivate("runs");
// Free only the coordinator while its private child is working. The worker
// conversation and leased turns keep their ordinary serialization.
const parkedPrivateSender = `(runs.group_id IS NULL AND runs.parent_run_id IS NULL
  AND prior.parent_run_id IS NULL AND runs.owner_id = prior.owner_id
  AND runs.application_id IS NULL AND prior.application_id IS NULL
  AND EXISTS (SELECT 1 FROM messages m WHERE m.id = runs.origin_message_id
    AND m.conversation_id = runs.conversation_id AND m.author_id = runs.owner_id
    AND m.author_kind = 'user' AND m.source = 'chat')
  AND ${pendingPrivate("prior")})`;
const pendingHostWait = "w.run_id = runs.id AND w.attempt = runs.execution_attempt AND w.resolution_hash IS NULL AND w.cancelled = 0";
const hasHandoffChild = "EXISTS (SELECT 1 FROM runs child WHERE child.parent_run_id = runs.id AND child.group_id IS NOT NULL)";
const isLeased = "EXISTS (SELECT 1 FROM run_leases lease WHERE lease.run_id = runs.id)";
// Queued/running turns and completed captures must respect the same opt-in
// boundary. A run from before a pause must not hold up the new queue.
const captureAfter = "MAX(COALESCE(b.capture_after, 0), COALESCE(o.capture_after, 0), COALESCE(g.resume_after, 0))";
const captureWindow = `FROM runs r LEFT JOIN messages m ON m.id = r.origin_message_id
  LEFT JOIN groups g ON g.id = r.group_id
  LEFT JOIN bot_memory_policy b ON b.bot_id = r.bot_id
  LEFT JOIN owner_memory o ON o.user_id = r.owner_id AND o.app = COALESCE(r.application_id, '')
  WHERE r.capture_allowed = 1 AND r.memory_command = 0 AND COALESCE(g.learning_enabled, 1) = 1
    AND CASE WHEN r.group_id IS NOT NULL THEN m.sequence > ${captureAfter}
      ELSE (SELECT MIN(id) FROM events WHERE run_id = r.id) >
        MAX(COALESCE(b.capture_after_event, 0), COALESCE(o.capture_after_event, 0)) END`;
// answerChatQuestion persists the owner's chat message with the action id.
// Never infer a human statement from tool output or an action's resolution body.
const chatAnswers = `(SELECT group_concat(m.text, char(10) ORDER BY m.sequence) FROM tool_calls c
  JOIN action_requests a ON a.id = c.id
  JOIN messages m ON m.id = a.id AND m.conversation_id = r.conversation_id
  WHERE c.run_id = r.id AND c.attempt = r.execution_attempt AND c.name = 'ask_user'
    AND r.group_id IS NULL AND r.parent_run_id IS NULL AND r.trigger_source IS NULL
    AND a.kind = 'clarification' AND a.status = 'answered' AND a.resolved_by = r.owner_id
    AND m.author_kind = 'user' AND m.author_id = r.owner_id AND m.source = 'chat'
  )`;
const automationFeature = { schedule: "schedules", webhook: "webhooks", composio: "connector-triggers" } as const;
type RunEventRow = { id: number; type: RunEvent["type"]; runId: string; state: RunState; at: string;
  referenceId: string; payload: string | null };
const eventColumns = `events.id AS id, kind AS type, run_id AS runId, events.state AS state, events.at AS at,
  reference_id AS referenceId, payload`;
const eventPageSize = 100;
const computerHandbackReceiptMs = 5 * 60_000;

export type ComputerHandbackAction = { action: ActionRequest; userId: string; text: string; image?: string };

const projectedState = `CASE WHEN state = 'interrupted' AND error = 'cancelled' THEN 'cancelled'
  WHEN state = 'running' AND (${pendingSpecialist} OR ${pendingPeer}) THEN 'waiting_child'
  WHEN state = 'queued' AND ${awaitingTeam} THEN 'waiting_child'
  WHEN state = 'running' AND ${pendingUserAction} THEN 'waiting_user'
  WHEN state = 'running' AND EXISTS (SELECT 1 FROM host_tool_waits w WHERE ${pendingHostWait} AND w.kind = 'approval') THEN 'waiting_user'
  WHEN state = 'running' AND EXISTS (SELECT 1 FROM host_tool_waits w WHERE ${pendingHostWait} AND w.kind = 'child') THEN 'waiting_child'
  WHEN state = 'running' AND EXISTS (SELECT 1 FROM tool_pauses p WHERE p.run_id = runs.id AND p.desktop_retry_at IS NOT NULL)
  THEN 'waiting_computer'
  WHEN state = 'running' AND ${hasHandoffChild}
  THEN 'waiting_child' ELSE state END`;
const childRunId = "(SELECT id FROM runs child WHERE child.parent_run_id = runs.id AND child.group_id IS NOT NULL)";
// Only a published reply from this round can anchor a follow-up. Keep the
// original human message as the source for permissions, history and replay.
const invitationColumn = `CASE WHEN runs.group_id IS NOT NULL AND runs.request_key GLOB 'room-reply:*' THEN (
  SELECT m.id FROM runs sender JOIN messages m ON m.run_id = sender.id AND m.conversation_id = sender.group_id
  WHERE sender.group_id = runs.group_id AND sender.origin_message_id = runs.origin_message_id
    AND runs.request_key = 'room-reply:' || sender.id || ':' || runs.bot_id
) END AS invitationMessageId`;
// Long V8 string slices can keep an entire transcript alive for a short
// preview. Copy only large backing strings, preserving exact UTF-16 boundaries.
function historySlice(text: string, start: number, end: number): string {
  const slice = text.slice(start, end);
  return text.length > 4096 && slice.length < text.length / 2
    ? Buffer.from(slice, "utf16le").toString("utf16le") : slice;
}

// Detail offsets count code points, unlike the search preview's UTF-16 offsets.
function historyPage(text: string, offset: number) {
  let cursor = 0;
  function advance(count: number) {
    while (count-- > 0 && cursor < text.length) cursor += text.codePointAt(cursor)! > 0xffff ? 2 : 1;
    return cursor;
  }
  const start = advance(offset);
  const end = advance(4000);
  return { text: historySlice(text, start, end), more: end < text.length };
}

const runColumns = `id, bot_id AS botId, CASE WHEN group_id IS NULL THEN conversation_id END AS conversationId, group_id AS groupId,
  CASE WHEN group_id IS NOT NULL THEN parent_run_id END AS parentRunId, ${childRunId} AS childRunId,
  trigger_source AS triggerSource, trigger_name AS triggerName, bot_profile_version AS botProfileVersion,
  input, ${projectedState} AS state, execution_attempt AS attempt,
  output, error, output_preview AS outputPreview, output_revision AS outputRevision`;

// Keep the column positions in sync with runColumns and the two message links.
type MessageRunRow = [
  id: string, botId: string, conversationId: string | null, groupId: string | null,
  parentRunId: string | null, childRunId: string | null, triggerSource: AutomationSource | null,
  triggerName: string | null, botProfileVersion: number, input: string, state: RunState, attempt: number,
  output: string | null, error: string | null, outputPreview: string | null, outputRevision: number,
  sourceMessageId: string, invitationMessageId: string | null,
];
const messageRunQuery = `
  SELECT ${runColumns}, runs.origin_message_id AS sourceMessageId, ${invitationColumn}
  FROM (SELECT value FROM json_each(?)) j CROSS JOIN runs INDEXED BY runs_by_origin_message
    ON runs.conversation_id = ? AND runs.origin_message_id = j.value AND runs.origin_message_id IS NOT NULL
  ORDER BY runs.rowid
`;

const visibleRunFilter = `(NOT EXISTS (SELECT 1 FROM host_executions WHERE run_id = runs.id)
  OR (${subjectManages("runs.owner_id")} AND runs.application_id IS ?)) AND (
  (? AND group_id IS NULL AND (
    EXISTS (SELECT 1 FROM bots WHERE id = runs.bot_id AND owner_id = runs.owner_id AND ${subjectManages("bots.owner_id")})
    OR (runs.application_id = ? AND ${subjectManages("runs.owner_id")} AND EXISTS (
      SELECT 1 FROM bot_shares WHERE bot_id = runs.bot_id AND application_id = runs.application_id
        AND user_id = runs.owner_id AND revoked_at IS NULL))
  ))
  OR (? AND group_id IS NOT NULL AND EXISTS (SELECT 1 FROM conversation_members
    WHERE conversation_id = runs.group_id AND kind = 'user' AND member_id = ? AND left_at IS NULL))
)`;
const visibleRunFeed = `${visibleRunFilter}
  AND (? OR runs.group_id IS NULL) AND events.kind <> 'run.continuation_checkpoint' AND (events.kind <> 'run.delivery_changed' OR runs.owner_id = ?)`;
type ReplyDeliveryStatus = ResultDelivery["status"];
// After a handoff, the receiving Bot owns publication of the final reply.
const automationReplyStatus = `(SELECT CASE WHEN result.message_id IS NULL THEN 'pending' ELSE 'published' END
  FROM group_result_deliveries result WHERE result.run_id = COALESCE(${childRunId}, runs.id)
    AND result.artifact_id IS NULL)`;
const automationHistory = {
  schedule: { table: "schedule_occurrences", rule: "schedule_id", time: "scheduled_at" },
  webhook: { table: "webhook_deliveries", rule: "webhook_id", time: "at" },
  composio: { table: "connector_trigger_deliveries", rule: "trigger_id", time: "accepted_at" },
} as const;

const summaryColumns = `${runColumns}, owner_id AS ownerId, ${subjectManages("runs.owner_id")} AS canManage,
  (SELECT name FROM bots WHERE id = runs.bot_id) AS botName,
  (SELECT name FROM conversations WHERE id = runs.group_id) AS groupName,
  (SELECT at FROM events WHERE run_id = runs.id ORDER BY id LIMIT 1) AS createdAt`;
type SummaryRow = Run & Omit<RunSummary, "run" | "canManage" | "delegated"> & { canManage: number; ownerId: string };
export type ClaimedRun = Run & { leaseId: string; workerId?: string; resumingComputerWait?: true };
export type NativeAgentSnapshot = { request: ExecutionRequest; toolBindings: Readonly<Record<string, string>>; memoryIds?: readonly string[] };
type ContinuationCompatibility = boolean | "steering_unavailable" | "run_hooks_changed" | "memory_context_unavailable" | "input_artifact_context_unavailable" | "computer_backend_changed";
type PersistedHostWait = Omit<HostToolWait, "expiresAt" | "requiresClaim"> & { runId: string; attempt: number; expiresAt: number;
  resolutionHash: string | null; cancelled: number; requiresClaim: number };
type HostWaitIntent = { timeoutMs: number } & ({ kind: "approval" | "job" | "invocation"; reference: string }
  | { kind: "child"; request: HostExecutionRequest });
const hostWaitColumns = `w.call_id AS callId, w.run_id AS runId, w.attempt, w.kind, w.reference, w.expires_at AS expiresAt,
  w.resolution_hash AS resolutionHash, w.cancelled,
  EXISTS (SELECT 1 FROM host_tool_claims c WHERE c.call_id = w.call_id) AS requiresClaim`;

function visibility({ scopes, userId, appId }: Principal): [string, string, string | null, number, string, string, string | null, string, string, number, string] {
  return [userId, userId, appId, Number(scopes.includes("bots")), userId, userId, appId, userId, userId, Number(scopes.includes("groups")), userId];
}

function runSummary({ botName, groupName, createdAt, canManage, ownerId, ...run }: SummaryRow, userId: string): RunSummary {
  return { run, botName, groupName, createdAt, canManage: canManage === 1,
    ...(canManage && ownerId !== userId ? { delegated: true } : {}) };
}

function agentGroupMessage({ authorSubjectKind, authorName, replyTo: _quote, routing: _routing, sourceArtifactIds: _sources, ...message }: GroupMessage) {
  return { ...message, authorName: authorSubjectKind === "service" ? Array.from(`[Service] ${authorName}`).slice(0, 100).join("") : authorName };
}
const executionColumns = `request_key GLOB 'room-reply:*' AS roomReply,
  request_key GLOB 'room-reply:*:selected:*' AS roomSelected, owner_id AS ownerId, application_id AS appId, origin_message_id AS originMessageId,
  origin_connection_id AS originConnectionId,
  handoff_bot_id AS handoffBotId, handoff_text AS handoffText, handoff_instruction AS handoffInstruction,
  desktop_input_started AS desktopInputStarted`;
const executionCheckColumns = `id, bot_id AS botId,
  CASE WHEN group_id IS NULL THEN conversation_id END AS conversationId, group_id AS groupId,
  state, CASE WHEN group_id IS NOT NULL THEN parent_run_id END AS parentRunId, execution_attempt AS attempt,
  request_key GLOB 'room-reply:*' AS roomReply, request_key GLOB 'room-reply:*:selected:*' AS roomSelected,
  owner_id AS ownerId, application_id AS appId, origin_message_id AS originMessageId,
  origin_connection_id AS originConnectionId, handoff_bot_id AS handoffBotId`;
type ExecutionCheckRecord = {
  id: string; botId: string; conversationId: string | null; groupId: string | null;
  state: RunState; parentRunId: string | null; attempt?: number;
  roomReply: 0 | 1; roomSelected: 0 | 1;
  ownerId: string; appId: string | null; originMessageId: string | null;
  originConnectionId: string | null; handoffBotId: string | null;
};
type RunRecord = Run & {
  roomReply: 0 | 1;
  roomSelected: 0 | 1;
  ownerId: string; appId: string | null; originMessageId: string | null; originConnectionId: string | null;
  handoffBotId: string | null; handoffText: string | null; handoffInstruction: string | null;
  desktopInputStarted: 0 | 1;
};
type MessageReferenceError = "artifact_not_found" | "quoted_message_not_found";
export type MemoryCaptureJob = { runId: string; lease: string; attempts: number };
type GroupSubmission =
  | { dispatch: GroupDispatch; created: boolean }
  | { error: "idempotency_conflict" | "bot_not_in_group" | MessageReferenceError | "invalid_mentions" | "too_many_recipients" | "group_routing_unavailable" | "handoff_policy_denied" };
type AutomationTarget = Pick<ScheduleRecord, "userId" | "appId" | "botId" | "conversationId" | "groupId" | "handoffBotId" | "name">;
type AutomationRoute = Partial<Pick<AutomationTarget, "conversationId" | "groupId" | "handoffBotId">>;

type BotRow = Omit<Bot, "profileVersion" | "hasAvatar"> & { profileVersion: number; hasAvatar: number };
type StoredBotEdit = Omit<BotEdit, "avatar" | "modelId"> & { avatar?: Uint8Array | null; model?: BotModel | null };
const botColumns = "id, harness_id AS harnessId, name, instructions, profile_version AS profileVersion, avatar IS NOT NULL AS hasAvatar, json_extract(model, '$.id') AS modelId";

function botView({ hasAvatar, modelId, harnessId, ...bot }: BotRow): Bot {
  return { ...bot, ...(harnessId && { harnessId }), hasAvatar: hasAvatar === 1, ...(modelId ? { modelId } : {}) };
}

function artifactReference({ id, name, size, mediaType }: Artifact): ArtifactReference {
  return { id, name, size, mediaType };
}

export class Store implements MemoryStore {
  readonly supportsScopedFacts = true;
  readonly supportsCaptureMerge = true;
  readonly supportsCaptureExpiry = true;
  private diagnosticObserver?: DiagnosticObserver;
  private memoryCaptureImplementation?: string;
  private groupCapture = false;
  private readonly db: Sqlite;
  private readonly memories: SqliteMemories;
  private readonly steering: RunSteeringStore;
  private readonly modelUsage: ModelUsageStore;
  private readonly trajectory: TrajectoryStore;
  private readonly agentState: ReturnType<StateFactories["agentSession"]>;
  private readonly deliveries: ResultDeliveries;
  readonly approvalRules: ApprovalRules;
  readonly access: AccessStore;
  readonly workspaces: WorkspaceStore;
  readonly conversations: ReturnType<StateFactories["conversation"]>;
  readonly groups: GroupStore;
  private readonly groupTeam: GroupTeamStore;
  readonly webhooks: WebhookStore;
  readonly schedules: ScheduleStore;
  readonly tools: ToolStore;
  readonly actions: ReturnType<StateFactories["approvals"]>;
  readonly connections: ConnectionStore;
  readonly connectorTriggers: ConnectorTriggerStore;

  constructor(path: string, readonly features = new FeatureSwitches(), publisher: ResultPublisher = new NativeGroupPublisher(),
              private policies: RuntimeStorePolicies = {}, factories = sqliteStateFactories) {
    this.db = new Sqlite(path, undefined, policies.eventTransport);
    try {
      this.deliveries = new ResultDeliveries(this.db, publisher);
      this.db.exec("PRAGMA foreign_keys = ON; PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA temp_store = MEMORY;");
      this.db.exec(process.platform === "linux" ? "PRAGMA cache_size = -12288" : "PRAGMA cache_size = -16000");
      const version = this.db.get<{ user_version: number }>("PRAGMA user_version")?.user_version;
      const baseline = 69;
      const upgrades = [migrateSubagents, migrateMemoryIndex, migrateMemoryExpiry, migrateWebhookConditions, migrateOwnerMemory, migrateLocations, migrateMemoryPolicy, migratePreferenceAudience, migrateHistoryProgress, migrateScheduleChecks, migrateSkippedTools, migrateSpecialistLinks, migrateTimeZones, migrateApprovalRules, migrateChatArchives, migrateLocalHarnesses, migrateHarnessSessions, migrateConnectorCredentials, migrateRunOriginIndex, migrateConnectorIdentity, migrateAutomaticTeams, migrateManagedRoles, migrateProjectSessions, migrateGroupSettings, migrateCaptureBoundaries, migrateChatIndex, migrateOwnerAutoApproval, migratePrivateReplyWaits, migrateSvgArtifacts, migrateScheduleApps, migrateGroupReplies, migrateCompactState, migrateReceipts, migrateReplyOptions, migrateAbout];
      if (version === undefined || version < 0 || version > baseline + upgrades.length) {
        throw new Error("Unsupported Hyperbot database version");
      }
      if (version === 0) {
        this.db.transaction(() => this.db.exec(`${schema.core}
          INSERT INTO users VALUES ('local-owner', 'Local owner', 'user', NULL, 0, 'local-workspace', 'admin', NULL);
          INSERT INTO workspaces VALUES ('local-workspace', 'Local workspace');
          PRAGMA user_version = ${schemaVersion};`));
      } else if (version < baseline) {
        throw new Error(`Unsupported Hyperbot database version ${version}. Upgrades are supported from v0.0.1 onward.`);
      }
      if (version) for (const upgrade of upgrades.slice(version - baseline)) upgrade(this.db);
      if (version && this.db.hasTable("history_progress"))
        this.db.cached("DELETE FROM history_progress WHERE expires_at <= ?").run(Date.now());
      this.approvalRules = new ApprovalRules(this.db, (bot, user) => this.ownsBot(bot, user) && this.access.isHuman(user));
      if (version && this.db.hasTable("memory_index_progress")) backfillMemories(this.db);
      this.memories = new SqliteMemories(this.db, this.scopedGroupMemory);
      this.agentState = factories.agentSession(this.db);
      this.steering = new RunSteeringStore(this.db);
      this.modelUsage = new ModelUsageStore(this.db, policies.usagePolicy);
      this.trajectory = new TrajectoryStore(this.db);
      this.access = new AccessStore(this.db, policies.authorization);
      this.workspaces = new WorkspaceStore(this.db, this.access);
      this.conversations = factories.conversation(this.db);
      this.groups = new GroupStore(this.db, this.conversations);
      this.groupTeam = new GroupTeamStore(this.db);
      this.webhooks = new WebhookStore(this.db);
      this.schedules = new ScheduleStore(this.db);
      this.tools = new ToolStore(this.db);
      this.actions = factories.approvals(this.db);
      this.connections = new ConnectionStore(this.db);
      this.connectorTriggers = new ConnectorTriggerStore(this.db);
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  get eventUpdates() { return this.db.eventUpdates; }

  createBot(name: string, instructions: string, ownerId = localOwnerId, avatar: Uint8Array | null = null,
            enabledTools: readonly string[] = [], personalCapture?: boolean, harnessId?: string): Bot {
    return this.db.transaction(() => this.insertBot(name, instructions, ownerId, avatar, enabledTools, personalCapture, harnessId));
  }

  createBotOnce(name: string, instructions: string, principal: Principal, avatar: Uint8Array | null,
                enabledTools: readonly string[], key: string, toolsAvailable: boolean, personalCapture?: boolean, harnessId?: string, harnessAvailable = true, implicitTools = false) {
    const scope = principal.appId ?? "";
    const hash = (tools: readonly string[] | null) => createHash("sha256").update(JSON.stringify([name, instructions,
      avatar && Buffer.from(avatar).toString("base64"), tools && [...new Set(tools)].sort(), ...(personalCapture === undefined ? [] : [personalCapture]),
      ...(harnessId ? [harnessId] : [])])).digest("hex");
    // Built-in defaults depend on the installed plugins. Record omission
    // separately from an explicit list so a restore can safely replay it.
    const implicitBuiltIn = implicitTools && !harnessId;
    const requestHash = hash(implicitBuiltIn ? null : enabledTools);
    return this.db.transaction(() => {
      const receipt = this.db.get<{ botId: string; requestHash: string }>(`
        SELECT bot_id AS botId, request_hash AS requestHash FROM bot_creation_requests
        WHERE owner_id = ? AND application_scope = ? AND request_key = ?
      `, principal.userId, scope, key);
      if (receipt) {
        // Older receipts hashed resolved defaults. Never reapply grants on replay.
        const match = receipt.requestHash === requestHash
          || (implicitBuiltIn && receipt.requestHash === hash(enabledTools))
          || (implicitTools && harnessId && (receipt.requestHash === hash([]) || receipt.requestHash === hash(["workspace_auto"])));
        return match && this.ownsBot(receipt.botId, principal.userId) ? { bot: this.getBot(receipt.botId)!, created: false } : "conflict";
      }
      if (!harnessAvailable) return "local_harness_unavailable";
      if (!toolsAvailable) return "invalid_bot_tools";
      const bot = this.insertBot(name, instructions, principal.userId, avatar, enabledTools, personalCapture, harnessId);
      this.db.cached(`INSERT INTO bot_creation_requests (owner_id, application_scope, request_key, request_hash, bot_id)
        VALUES (?, ?, ?, ?, ?)`).run(principal.userId, scope, key, requestHash, bot.id);
      return { bot, created: true };
    });
  }

  private insertBot(name: string, instructions: string, ownerId: string, avatar: Uint8Array | null, enabledTools: readonly string[], personalCapture?: boolean, harnessId?: string, id: string = randomUUID()): Bot {
    this.db.cached("INSERT INTO bots (id, name, instructions, owner_id, avatar, harness_id) VALUES (?, ?, ?, ?, ?, ?)")
      .run(id, name, instructions, ownerId, avatar, harnessId ?? null);
    if (personalCapture === true && !harnessId && instructions === defaultBotInstructions && this.aboutEnabled)
      this.db.cached("UPDATE bots SET auto_about = 1 WHERE id = ?").run(id);
    if (personalCapture === true) this.db.cached("INSERT INTO bot_memory_policy (bot_id, personal) VALUES (?, 1)").run(id);
    if (personalCapture === false) this.db.cached("INSERT INTO bot_memory_policy (bot_id, capture_override) VALUES (?, 0)").run(id);
    this.saveBotRevision(id);
    this.db.cached("INSERT INTO bot_computers (id, bot_id) VALUES (?, ?)").run(randomUUID(), id);
    for (const tool of enabledTools) this.tools.setEnabled(id, tool, true);
    return this.getBot(id)!;
  }

  updateBot(id: string, ownerId: string, edit: StoredBotEdit): Bot | "conflict" | undefined {
    return this.db.transaction(() => {
      const current = this.db.get<BotRow>(`SELECT ${botColumns} FROM bots WHERE id = ? AND archived_at IS NULL AND owner_id = ?`, id, ownerId);
      if (!current) return undefined;
      if (edit.expectedVersion !== undefined && edit.expectedVersion !== current.profileVersion) return "conflict";
      if (edit.autoAbout !== undefined || edit.restoreAboutVersion !== undefined) {
        if (!this.aboutEnabled || !this.personalBot(id, ownerId) || current.harnessId || edit.expectedVersion === undefined) return "conflict";
      }
      const restore = edit.restoreAboutVersion === undefined ? undefined : this.db.get<{instructions: string; learned: string | null}>(
        "SELECT instructions, learned_about AS learned FROM bot_profile_revisions WHERE bot_id = ? AND version = ?", id, edit.restoreAboutVersion);
      if (edit.restoreAboutVersion !== undefined && (!restore || edit.instructions !== undefined)) return "conflict";
      if (edit.autoAbout !== undefined) this.db.cached("UPDATE bots SET auto_about = ? WHERE id = ?").run(Number(edit.autoAbout), id);
      this.db.cached(`UPDATE bots SET name = ?, instructions = ?, avatar = CASE WHEN ? THEN ? ELSE avatar END,
        model = CASE WHEN ? THEN ? ELSE model END,
        profile_version = profile_version + 1 WHERE id = ?`)
        .run(edit.name ?? current.name, restore?.instructions ?? edit.instructions ?? current.instructions, Number(edit.avatar !== undefined), edit.avatar ?? null,
          Number(edit.model !== undefined), edit.model ? JSON.stringify(edit.model) : null, id);
      this.saveBotRevision(id);
      if (restore) this.db.cached("UPDATE bot_profile_revisions SET learned_about = ? WHERE bot_id = ? AND version = ?")
        .run(restore.learned, id, current.profileVersion + 1);
      else if (edit.instructions === undefined) this.copyAbout(id, current.profileVersion);
      return this.ownerAbout(this.getBot(id)!, ownerId);
    });
  }

  private aboutEnabled = false;

  enableAbout() { this.aboutEnabled = true; }

  private copyAbout(id: string, prior: number) {
    this.db.cached(`UPDATE bot_profile_revisions SET learned_about = (SELECT learned_about FROM bot_profile_revisions
      WHERE bot_id = ? AND version = ?) WHERE bot_id = ? AND version = ?`).run(id, prior, id, prior + 1);
  }

  private ownerAbout(bot: Bot, owner: string): Bot {
    if (!this.aboutEnabled || bot.harnessId || !this.personalBot(bot.id, owner)) return bot;
    const row = this.db.get<{ enabled: number; learned: string | null }>(`SELECT b.auto_about AS enabled, p.learned_about AS learned
      FROM bots b JOIN bot_profile_revisions p ON p.bot_id=b.id AND p.version=b.profile_version WHERE b.id=?`, bot.id);
    return row ? { ...bot, autoAbout: !!row.enabled, ...(row.learned && { learnedAbout: row.learned }) } : bot;
  }

  aboutHistory(id: string, owner: string) {
    if (!this.aboutEnabled || !this.personalBot(id, owner)) return;
    return this.db.all<{ version: number; instructions: string; learnedAbout: string | null }>(
      "SELECT version, instructions, learned_about AS learnedAbout FROM bot_profile_revisions WHERE bot_id = ? ORDER BY version DESC LIMIT 50", id);
  }

  aboutSource(job: MemoryCaptureJob) {
    if (!this.aboutEnabled || !this.ownsMemoryCapture(job)) return;
    const source = this.memoryCaptureSource(job.runId);
    if (!source || source.groupId || !this.personalBot(source.botId, source.userId)) return;
    const run = this.runRecord(job.runId);
    if (!run?.conversationId || !run.originMessageId || run.parentRunId || this.hostExecutionRequest(job.runId)
      || this.privateBotSender(job.runId) || this.isTeamDraft(job.runId)) return;
    const message = this.conversations.message(run.conversationId, run.originMessageId);
    if (!message || message.text !== source.message || !safeMemoryReviewText(message.text)
      || !eligibleStatements(message.text, true).length) return;
    const bot = this.ownerAbout(this.getBot(source.botId)!, source.userId);
    if (!bot.autoAbout || !safeMemoryReviewText(bot.name) || !safeMemoryReviewText(bot.instructions)) return;
    return { id: bot.id, version: bot.profileVersion!, name: bot.name, base: bot.instructions,
      current: bot.learnedAbout ?? "", message: message.text };
  }

  applyAbout(job: MemoryCaptureJob, expected: NonNullable<ReturnType<Store["aboutSource"]>>, text: string) {
    return this.db.transaction(() => {
      const current = this.aboutSource(job);
      if (!current || current.id !== expected.id || current.version !== expected.version || current.message !== expected.message
        || !text.trim() || text.length > 1500 || !safeMemoryReviewText(text) || current.current === text.trim()) return false;
      const { id, version } = current;
      if (!this.db.cached("UPDATE bots SET profile_version=profile_version+1 WHERE id=? AND profile_version=? AND auto_about=1")
        .run(id, version).changes) return false;
      this.saveBotRevision(id);
      this.db.cached("UPDATE bot_profile_revisions SET learned_about=? WHERE bot_id=? AND version=?").run(text.trim(), id, version + 1);
      this.db.eventChanged("access");
      return true;
    });
  }

  private saveBotRevision(id: string): void {
    this.db.cached(`INSERT INTO bot_profile_revisions (bot_id, version, name, instructions, model)
      SELECT id, profile_version, name, instructions, model FROM bots WHERE id = ?`).run(id);
  }

  computer(botId: string): { id: string; botId: string } | undefined {
    return this.db.get("SELECT id, bot_id AS botId FROM bot_computers WHERE bot_id = ?", botId);
  }

  allComputers(): { id: string; botId: string; reservedRunId: string | null }[] {
    return this.db.all("SELECT id, bot_id AS botId, reserved_run_id AS reservedRunId FROM bot_computers");
  }

  reserveComputer(id: string, runId: string): boolean {
    return this.db.cached(`UPDATE bot_computers SET reserved_run_id = ? WHERE id = ? AND reserved_run_id IS NULL
      AND EXISTS (SELECT 1 FROM runs WHERE id = ? AND bot_id = bot_computers.bot_id)`).run(runId, id, runId).changes === 1;
  }

  clearComputerReservation(id: string, runId: string): void {
    this.db.cached("UPDATE bot_computers SET reserved_run_id = NULL WHERE id = ? AND reserved_run_id = ?").run(id, runId);
  }

  desktopRevision(id: string): string | undefined {
    return this.db.get<{ revision: string | null }>("SELECT desktop_revision AS revision FROM runs WHERE id = ?", id)?.revision ?? undefined;
  }

  bindDesktopRevision(id: string, revision: string): boolean {
    const current = this.desktopRevision(id);
    if (current !== undefined) return current === revision;
    return this.db.cached("UPDATE runs SET desktop_revision = ? WHERE id = ? AND desktop_revision IS NULL AND state IN ('queued', 'running')")
      .run(revision, id).changes === 1;
  }

  hasDesktopToolHistory(id: string): boolean {
    return !!this.db.get(`SELECT 1 FROM tool_calls WHERE run_id = ? AND name GLOB 'computer_*' AND effect IS NOT NULL
      AND attempt = (SELECT execution_attempt FROM runs WHERE id = tool_calls.run_id)`, id);
  }

  invalidateDesktopRuns(botId: string): void {
    this.db.cached(`UPDATE runs SET desktop_revision = 'retired' WHERE bot_id = ? AND desktop_revision IS NOT NULL
      AND state NOT IN ('succeeded','failed','cancelled','interrupted')`).run(botId);
  }

  interruptChangedDesktopRuns(revision: string, botId?: string): void {
    this.db.transaction(() => {
      const runs = this.db.all<RunRecord>(`SELECT ${runColumns}, ${executionColumns} FROM runs
        WHERE state = 'running' AND desktop_revision <> ? AND (? IS NULL OR bot_id = ?) AND NOT ${isLeased} AND NOT ${hasHandoffChild}
          AND EXISTS (SELECT 1 FROM tool_pauses WHERE run_id = runs.id)`, revision, botId ?? null, botId ?? null);
      for (const run of runs) {
        const code = this.tools.hasExecutingCalls(run.id) ? "tool_outcome_unknown" : "computer_backend_changed";
        this.settle(run, "interrupted", null, code, false, "tool");
      }
    });
  }

  canArchiveChat(principal: Principal): boolean {
    return principal.appId === null && principal.scopes.includes("bots") && this.access.isHuman(principal.userId)
      && this.access.canUsePrincipal(principal, "bots");
  }

  canDisbandGroup(principal: Principal): boolean {
    return principal.appId === null && principal.scopes.includes("groups") && this.access.isHuman(principal.userId)
      && this.access.canUsePrincipal(principal, "groups");
  }

  archiveChat(kind: "bot" | "conversation", id: string, principal: Principal) {
    return this.db.transaction(() => {
      if (!this.canArchiveChat(principal)) return "forbidden" as const;
      const bot = kind === "bot";
      const botId = bot ? id : this.getConversation(id, principal.userId)?.botId;
      if (!botId || !this.ownsBot(botId, principal.userId)) return "not_found" as const;
      let stopped: { runId: string; pause?: ToolPause }[] = [];
      const at = new Date().toISOString();
      if (bot) {
        const jobs = this.db.all<Run>(`SELECT ${runColumns} FROM runs
          WHERE state IN ('queued', 'running') AND NOT ${hasHandoffChild}
            AND (bot_id = ? OR handoff_bot_id = ? OR EXISTS (
              SELECT 1 FROM runs parent WHERE parent.id = runs.parent_run_id AND parent.bot_id = ?
            )) ORDER BY parent_run_id IS NULL, rowid`, id, id, id);
        const drafts = this.db.all<{ id: string }>(`
          SELECT draft.id FROM group_team_tasks team JOIN runs draft ON draft.id = team.draft_id
            JOIN runs coordinator ON coordinator.id = team.coordinator_id
          WHERE draft.state IN ('queued', 'running') AND (coordinator.bot_id = ? OR draft.bot_id = ?)
        `, id, id).map(({ id: draftId }) => this.getRun(draftId)!);
        const seen = new Set<string>();
        const active = [...drafts, ...jobs].filter((run) => !seen.has(run.id) && (seen.add(run.id), true));
        stopped = this.settleRevokedRuns(active);
        this.db.cached("UPDATE schedules SET enabled = 0, next_due = NULL WHERE (bot_id = ? OR handoff_bot_id = ?) AND enabled = 1").run(id, id);
        this.db.cached("UPDATE webhooks SET enabled = 0 WHERE (bot_id = ? OR handoff_bot_id = ?) AND enabled = 1").run(id, id);
        this.db.cached("UPDATE connector_triggers SET enabled = 0 WHERE (bot_id = ? OR handoff_bot_id = ?) AND enabled = 1").run(id, id);
        this.db.cached("UPDATE connector_grants SET enabled = 0 WHERE bot_id = ? AND enabled = 1").run(id);
        this.db.cached("UPDATE bot_shares SET revoked_at = ? WHERE bot_id = ? AND revoked_at IS NULL").run(at, id);
        const groupIds = this.db.all<{ id: string }>(`
          SELECT m.conversation_id AS id FROM conversation_members m
          JOIN conversations c ON c.id = m.conversation_id
          WHERE m.kind = 'bot' AND m.member_id = ? AND m.left_at IS NULL
            AND c.kind = 'group' AND c.archived_at IS NULL
        `, id);
        for (const { id: groupId } of groupIds) this.groups.removeMember(groupId, "bot", id);
      } else {
        const bound = (table: string, condition: string) => this.db.get(
          `SELECT 1 FROM ${table} WHERE conversation_id = ? AND ${condition} LIMIT 1`, id);
        if (bound("runs", "state IN ('queued','running')")
          || ["webhooks", "schedules", "connector_triggers"].some(table => bound(table, "enabled = 1"))) return "in_use" as const;
      }
      for (const table of ["memory_capture_jobs", "harness_sessions"]) {
        this.db.cached(`DELETE FROM ${table} WHERE run_id IN
          (SELECT id FROM runs WHERE ${bot ? "bot_id" : "conversation_id"} = ?)`).run(id);
      }
      if (bot) this.db.cached("UPDATE bots SET archived_at = ? WHERE id = ?").run(at, id);
      this.db.cached(`UPDATE conversations SET archived_at = ? WHERE ${bot ? "bot_id" : "id"} = ? AND archived_at IS NULL`).run(at, id);
      this.db.eventChanged("access");
      return { id, kind, archivedAt: at, ...(stopped.length ? { stopped } : {}) };
    });
  }

  disbandGroup(groupId: string, principal: Principal) {
    return this.db.transaction(() => {
      if (!this.canDisbandGroup(principal)) return "forbidden" as const;
      const group = this.groups.get(groupId);
      if (!group || group.ownerId !== principal.userId || !this.groups.hasMember(groupId, "user", principal.userId)) {
        return "not_found" as const;
      }
      const jobs = this.db.all<Run>(`SELECT ${runColumns} FROM runs
        WHERE group_id = ? AND state IN ('queued', 'running') AND NOT ${hasHandoffChild}
        ORDER BY parent_run_id IS NULL, rowid`, groupId);
      const drafts = this.db.all<{ id: string }>(`
        SELECT draft.id FROM group_team_tasks team JOIN runs draft ON draft.id = team.draft_id
          JOIN runs coordinator ON coordinator.id = team.coordinator_id
        WHERE draft.state IN ('queued', 'running') AND coordinator.group_id = ?
      `, groupId).map(({ id: draftId }) => this.getRun(draftId)!);
      const seen = new Set<string>();
      const active = [...drafts, ...jobs].filter((run) => !seen.has(run.id) && (seen.add(run.id), true));
      const stopped = this.settleRevokedRuns(active);
      this.db.cached("UPDATE schedules SET enabled = 0, next_due = NULL WHERE group_id = ? AND enabled = 1").run(groupId);
      this.db.cached("UPDATE webhooks SET enabled = 0 WHERE group_id = ? AND enabled = 1").run(groupId);
      this.db.cached("UPDATE connector_triggers SET enabled = 0 WHERE group_id = ? AND enabled = 1").run(groupId);
      this.db.cached("UPDATE connector_grants SET enabled = 0 WHERE group_id = ? AND enabled = 1").run(groupId);
      for (const table of ["memory_capture_jobs", "harness_sessions"]) {
        this.db.cached(`DELETE FROM ${table} WHERE run_id IN (SELECT id FROM runs WHERE group_id = ?)`).run(groupId);
      }
      const at = new Date().toISOString();
      this.db.cached("UPDATE conversation_members SET left_at = ? WHERE conversation_id = ? AND left_at IS NULL").run(at, groupId);
      this.db.cached("UPDATE conversations SET archived_at = ? WHERE id = ? AND kind = 'group' AND archived_at IS NULL").run(at, groupId);
      this.db.eventChanged(`group:${groupId}`);
      this.db.eventChanged("access");
      return { id: groupId, kind: "group" as const, archivedAt: at, stopped };
    });
  }

  getBot(id: string): Bot | undefined {
    const row = this.db.get<BotRow>(`SELECT ${botColumns} FROM bots WHERE id = ? AND archived_at IS NULL`, id);
    return row && botView(row);
  }

  ownsBot(id: string, ownerId: string): boolean {
    return !!this.db.get("SELECT 1 FROM bots WHERE id = ? AND archived_at IS NULL AND owner_id = ?", id, ownerId);
  }

  canUseBot(id: string, subject: ApplicationSubject): boolean {
    return this.access.canUse(subject, "bots") && this.hasBotGrant(id, subject);
  }

  private hasBotGrant(id: string, { userId, appId }: ApplicationSubject): boolean {
    return this.ownsBot(id, userId) || (appId !== null && this.workspaces.canUseSharedBot(id, appId, userId));
  }

  visibleBot(id: string, principal: Principal): Bot | undefined {
    if (!principal.scopes.includes("bots") || !this.canUseBot(id, principal)) return undefined;
    const bot = this.getBot(id);
    return bot && (this.ownsBot(id, principal.userId) ? this.ownerAbout(bot, principal.userId) : { ...bot, instructions: "", shared: true });
  }

  canOperateBot(id: string, subjectId: string): boolean {
    return !!this.db.get(`SELECT 1 FROM bots WHERE id = ? AND archived_at IS NULL AND ${subjectManages("bots.owner_id")}`, id, subjectId, subjectId);
  }

  operatorRevision(resource: "bots" | "runs", id: string, userId: string): number | undefined {
    return this.db.get<{ revision: number }>(`SELECT u.operator_revision AS revision
      FROM ${resource} r JOIN users u ON u.id = r.owner_id
      WHERE r.id = ? AND u.principal_kind = 'service' AND u.operator_id = ?`, id, userId)?.revision;
  }

  listBots(ownerId: string): Bot[] {
    return this.db.all<BotRow>(`SELECT ${botColumns} FROM bots WHERE archived_at IS NULL AND owner_id = ? ORDER BY rowid`, ownerId).map(botView);
  }

  visibleBots({ userId, appId }: Principal): Bot[] {
    const owned = this.listBots(userId).map(bot => this.ownerAbout(bot, userId));
    if (!appId) return owned;
    const shared = this.db.all<BotRow>(`SELECT ${botColumns} FROM bots WHERE archived_at IS NULL AND owner_id <> ? AND EXISTS (
      SELECT 1 FROM bot_shares WHERE bot_id = bots.id AND application_id = ? AND user_id = ? AND revoked_at IS NULL
    ) ORDER BY rowid`, userId, appId, userId);
    return [...owned, ...shared.map((row): Bot => ({ ...botView(row), instructions: "", shared: true }))];
  }

  botAvatar(id: string): Uint8Array | undefined {
    return this.db.get<{ avatar: Uint8Array }>("SELECT avatar FROM bots WHERE id = ? AND avatar IS NOT NULL", id)?.avatar;
  }

  botHarness(id: string): string | undefined {
    return this.db.get<{ harnessId: string | null }>("SELECT harness_id AS harnessId FROM bots WHERE id = ?", id)?.harnessId ?? undefined;
  }

  runBot(runId: string): ExecutionRequest["bot"] | undefined {
    const row = this.db.get<{ id: string; name: string; instructions: string; learned: string | null; owner: string }>(
      `SELECT b.bot_id AS id, b.name, b.instructions, r.owner_id AS owner,
       CASE WHEN r.group_id IS NULL AND r.conversation_id IS NOT NULL AND r.trigger_source IS NULL
        AND r.parent_run_id IS NULL AND bot.auto_about=1 THEN b.learned_about END AS learned
       FROM runs r JOIN bot_profile_revisions b ON b.bot_id=r.bot_id AND b.version=r.bot_profile_version
       JOIN bots bot ON bot.id=r.bot_id WHERE r.id=?`, runId);
    if (!row) return;
    const { learned, owner, ...bot } = row;
    return this.aboutEnabled && learned && this.personalBot(bot.id, owner) && !this.privateBotSender(runId)
      ? { ...bot, learnedAbout: learned } : bot;
  }

  runModel(runId: string): BotModel | undefined {
    const row = this.db.get<{ model: string | null }>(`SELECT COALESCE(r.model, b.model) AS model FROM runs r
      JOIN bot_profile_revisions b ON b.bot_id = r.bot_id AND b.version = r.bot_profile_version WHERE r.id = ?`, runId);
    return row?.model ? JSON.parse(row.model) as BotModel : undefined;
  }

  bindRunModel(run: ClaimedRun, model: BotModel): boolean {
    return this.db.cached(`UPDATE runs SET model = COALESCE(model, ?) WHERE id = ? AND state = 'running'
      AND EXISTS (SELECT 1 FROM run_leases WHERE run_id = runs.id AND id = ?)`)
      .run(JSON.stringify(model), run.id, run.leaseId).changes === 1;
  }

  createConversation(botId: string, ownerId: string, applicationId: string | null = null, key?: string, reuseExisting = false): Conversation {
    return this.conversations.createPrivate(botId, ownerId, applicationId, key, reuseExisting);
  }

  getConversation(id: string, ownerId: string, applicationId: string | null = null): Conversation | undefined {
    return this.conversations.getPrivate(id, ownerId, applicationId);
  }

  searchConversationMessages?(query: string, principal: Principal, readable: (id: string) => boolean, limit: number) {
    const match = chatMatch(query);
    if (!match) return [];
    // The FTS rowid equals the message sequence. Let FTS emit newest hits first
    // so the iterator can stop after enough readable messages without a full sort.
    const rows = this.db.cached(`SELECT m.id AS messageId, m.text, m.at, m.conversation_id AS conversationId,
        c.bot_id AS botId, c.kind, m.author_name AS authorName
      FROM chat_fts JOIN messages m ON m.sequence = chat_fts.rowid JOIN conversations c ON c.id = m.conversation_id
      WHERE chat_fts MATCH ? AND c.workspace_id = ? AND c.archived_at IS NULL
        AND ((c.kind = 'private' AND c.owner_id = ? AND (c.application_id IS NULL OR c.application_id = ?))
          OR (c.kind = 'group' AND EXISTS (SELECT 1 FROM conversation_members cm WHERE cm.conversation_id = c.id
            AND cm.kind = 'user' AND cm.member_id = ? AND cm.left_at IS NULL)))
      ORDER BY chat_fts.rowid DESC`);
    const hits = [];
    const checked = new Map<string, boolean>();
    const needle = query.toLowerCase();
    for (const row of rows.iterate("terms:(" + match + ")", this.access.workspaceOf(principal.userId) ?? null,
      principal.userId, principal.appId, principal.userId)) {
      const { text, ...hit } = row as unknown as import("@hyperbot/contracts").ConversationSearchHit & { text: string };
      if (!checked.has(hit.conversationId)) checked.set(hit.conversationId, readable(hit.conversationId));
      if (!checked.get(hit.conversationId)) continue;
      const start = Math.max(0, text.toLowerCase().indexOf(needle) - 48);
      hits.push({ ...hit, snippet: historySlice(text, start, start + 180).toWellFormed() });
      if (hits.length >= limit) break;
    }
    return hits;
  }

  listConversations(botId: string, ownerId: string, applicationId: string | null = null): Conversation[] {
    return this.conversations.listPrivate(botId, ownerId, applicationId);
  }

  private progressUpdatesFor(runId: string): RunProgressUpdate[] {
    return this.db.all<{ payload: string }>(
      "SELECT payload FROM events WHERE run_id = ? AND kind = 'run.progress_updated' ORDER BY id ASC",
      runId,
    ).map((row) => JSON.parse(row.payload) as RunProgressUpdate);
  }

  private progressUpdatesBatch(runIds: readonly string[]): Map<string, RunProgressUpdate[]> {
    const out = new Map<string, RunProgressUpdate[]>();
    if (!runIds.length) return out;
    const placeholders = runIds.map(() => "?").join(",");
    const rows = this.db.all<{ runId: string; payload: string }>(
      `SELECT run_id AS runId, payload FROM events WHERE kind = 'run.progress_updated' AND run_id IN (${placeholders}) ORDER BY run_id, id ASC`,
      ...runIds,
    );
    for (const row of rows) {
      let items = out.get(row.runId);
      if (!items) out.set(row.runId, items = []);
      items.push(JSON.parse(row.payload) as RunProgressUpdate);
    }
    return out;
  }

  private continuationRoundFor(runId: string): number {
    const row = this.db.get<{ round: number | null }>(
      "SELECT MAX(CAST(reference_id AS INTEGER)) AS round FROM events WHERE run_id = ? AND kind = 'run.continuation_checkpoint'",
      runId,
    );
    return row?.round && row.round > 0 ? row.round : 0;
  }

  private continuationRoundsBatch(runIds: readonly string[]): Map<string, number> {
    const out = new Map<string, number>();
    if (!runIds.length) return out;
    const placeholders = runIds.map(() => "?").join(",");
    const rows = this.db.all<{ runId: string; round: number | null }>(
      `SELECT run_id AS runId, MAX(CAST(reference_id AS INTEGER)) AS round FROM events WHERE kind = 'run.continuation_checkpoint' AND run_id IN (${placeholders}) GROUP BY run_id`,
      ...runIds,
    );
    for (const row of rows) if (row.round && row.round > 0) out.set(row.runId, row.round);
    return out;
  }

  getRun(id: string): Run | undefined {
    const run = this.db.get<Run>(`SELECT ${runColumns} FROM runs WHERE id = ?`, id);
    if (!run) return undefined;
    const progressUpdates = this.progressUpdatesFor(run.id);
    const continuationRound = this.continuationRoundFor(run.id);
    if (!progressUpdates.length && !continuationRound) return run;
    return {
      ...run,
      ...(progressUpdates.length ? { progressUpdates } : {}),
      ...(continuationRound ? { continuationRound } : {}),
    };
  }

  listRuns(conversationId: string, principal?: Principal): Run[] {
    const runs = this.db.all<Run>(`SELECT ${runColumns} FROM runs WHERE conversation_id = ? ORDER BY rowid`, conversationId);
    const failures = this.modelUsage.withFailuresBatch(runs, principal);
    const ids = runs.map((run) => run.id);
    const progress = this.progressUpdatesBatch(ids);
    const rounds = this.continuationRoundsBatch(ids);
    if (!failures.size && !progress.size && !rounds.size) return runs;
    return runs.map((run) => {
      const failure = failures.get(run.id);
      const progressUpdates = progress.get(run.id);
      const continuationRound = rounds.get(run.id);
      if (!failure && !progressUpdates?.length && !continuationRound) return run;
      return {
        ...run,
        ...(failure ? { lastModelFailure: failure } : {}),
        ...(progressUpdates?.length ? { progressUpdates } : {}),
        ...(continuationRound ? { continuationRound } : {}),
      };
    });
  }

  conversationRunSnapshot(conversationId: string, principal?: Principal): ConversationRunSnapshot {
    // Capture the watermark before reading runs so concurrent commits remain eligible for replay.
    const { eventCursor } = this.db.get<{ eventCursor: number }>(`
      SELECT COALESCE(MAX((SELECT MAX(id) FROM events WHERE run_id = runs.id)), 0) AS eventCursor
      FROM runs WHERE conversation_id = ?
    `, conversationId)!;
    return { runs: this.listRuns(conversationId, principal), eventCursor };
  }

  groupChatPage(groupId: string, before?: string, principal?: Principal): GroupChatPage | undefined {
    const page = this.groups.chatPage(groupId, before);
    if (!page) return undefined;
    const runs = this.messageRuns(groupId, page.messages.map(({ id }) => id));
    const replies = before ? {} : { structuredAudience: true, coordinatorBotId: this.automaticTeam(groupId)?.homeId,
      mentionsOnly: this.mentionsOnly(groupId) };
    if (!principal) return { ...page, ...replies, runs };
    const pendingDeliveries = this.access.canUse(principal, "groups") && this.groups.hasMember(groupId, "user", principal.userId)
      ? this.deliveries.pendingInGroup(groupId, principal.userId, runs.map(({ run }) => run.id)) : [];
    return { ...page, ...replies, runs, pendingDeliveries };
  }

  groupRunContext(groupId: string, runId: string, principal: Principal): GroupRunContext | undefined {
    const run = this.visibleRun(runId, principal);
    if (!run || run.groupId !== groupId) return undefined;
    const message = this.messageForRun(groupId, run.id);
    const source = message && this.groups.message(groupId, message.id);
    if (!source) return undefined;
    const reply = this.groups.replyForRun(groupId, run.childRunId ?? run.id);
    return { source, ...(reply ? { reply } : {}), runs: this.messageRuns(groupId, [source.id]).map(({ run: related }) => related) };
  }

  conversationChatPage(conversationId: string, before?: string): ConversationPage | undefined {
    const page = this.conversations.page(conversationId, before);
    if (!page) return undefined;
    return { ...page, runs: this.messageRuns(conversationId, page.messages.map(({ id }) => id)) };
  }

  messageForRun(conversationId: string, runId: string) {
    const source = this.db.get<{ id: string }>("SELECT origin_message_id AS id FROM runs WHERE id = ? AND conversation_id = ?", runId, conversationId);
    return source && this.conversations.message(conversationId, source.id);
  }

  private messageRuns(conversationId: string, ids: string[]) {
    if (!ids.length) return [];
    const uniqueIds = ids.length > 1 ? [...new Set(ids)] : ids;
    // Build each public run once, without copying a keyed SQLite row.
    const linked = this.db.tuples<MessageRunRow>(messageRunQuery).all(JSON.stringify(uniqueIds), conversationId);
    const groupRunIds: string[] = [];
    const items = linked.map(([id, botId, conversationId, groupId, parentRunId, childRunId, triggerSource,
      triggerName, botProfileVersion, input, state, attempt, output, error, outputPreview, outputRevision,
      sourceMessageId, invitationMessageId]) => {
      if (groupId) groupRunIds.push(id);
      const run: Run = { id, botId, conversationId, groupId, parentRunId, childRunId, triggerSource,
        triggerName, botProfileVersion, input, state, attempt, output, error, outputPreview, outputRevision };
      return { sourceMessageId, ...(invitationMessageId && { invitationMessageId }), run };
    });
    if (groupRunIds.length) {
      const progress = this.groupTeam.progressBatch(groupRunIds);
      for (const { run } of items) {
        const team = progress.get(run.id);
        if (team) run.teamProgress = team;
      }
    }
    const privateRunIds = items.filter(({ run }) => !run.groupId).map(({ run }) => run.id);
    if (privateRunIds.length) {
      const progress = this.progressUpdatesBatch(privateRunIds);
      const rounds = this.continuationRoundsBatch(privateRunIds);
      for (const { run } of items) {
        const updates = progress.get(run.id);
        if (updates?.length) run.progressUpdates = updates;
        const round = rounds.get(run.id);
        if (round) run.continuationRound = round;
      }
    }
    return items;
  }

  private withTeamProgress(run: Run): Run {
    const teamProgress = run.groupId ? this.groupTeam.progress(run.id) : undefined;
    return teamProgress ? { ...run, teamProgress } : run;
  }

  // Internally parentRunId drives group handoff settlement. Expose the private
  // parent to clients without routing specialist output through that path.
  private presentedRun(run: Run, principal: Principal): Run {
    if (this.features.privateSpecialists && run.conversationId && !run.groupId) {
      const sender = this.privateBotSender(run.id);
      if (sender?.personal && this.isRunVisible(sender.runId, principal)) return { ...run, parentRunId: sender.runId };
    }
    const parent = !run.conversationId && !run.groupId && this.specialist(run.id);
    return parent ? { ...run, parentRunId: parent.rootId } : run;
  }

  isRunVisible(id: string, principal: Principal): boolean {
    return !!this.db.get(`SELECT 1 FROM runs WHERE id = ? AND ${visibleRunFilter}`, id, ...visibility(principal));
  }

  visibleRun(id: string, principal: Principal): Run | undefined {
    const run = this.db.get<Run>(`SELECT ${runColumns} FROM runs WHERE id = ? AND ${visibleRunFilter}`, id, ...visibility(principal));
    if (!run) return undefined;
    const progressUpdates = this.progressUpdatesFor(run.id);
    const continuationRound = this.continuationRoundFor(run.id);
    const enriched: Run = {
      ...run,
      ...(progressUpdates.length ? { progressUpdates } : {}),
      ...(continuationRound ? { continuationRound } : {}),
    };
    return this.presentedRun(this.modelUsage.withFailure(this.withTeamProgress(enriched), principal), principal);
  }

  visibleRunSummary(id: string, principal: Principal): RunSummary | undefined {
    const row = this.db.get<SummaryRow>(`
      SELECT ${summaryColumns} FROM runs WHERE id = ? AND ${visibleRunFilter}
    `, principal.userId, principal.userId, id, ...visibility(principal));
    if (!row) return undefined;
    return this.summarizeRun(row, principal);
  }

  visibleRuns(principal: Principal, { before, state, limit = 40, includeEventCursor }: RunQuery): RunPage | undefined {
    const allowed = visibility(principal);
    const cursor = before ? this.db.get<{ cursor: number }>(`
      SELECT rowid AS cursor FROM runs WHERE id = ? AND ${visibleRunFilter}
    `, before, ...allowed) : undefined;
    if (before && !cursor) return undefined;
    // Read the watermark first so a commit concurrent with the snapshot is still eligible for replay.
    const eventCursor = includeEventCursor ? this.db.get<{ id: number }>(`
      SELECT events.id FROM events JOIN runs ON runs.id = events.run_id WHERE ${visibleRunFeed} ORDER BY events.id DESC LIMIT 1
    `, ...this.runFeedVisibility(principal))?.id ?? 0 : undefined;
    const filters: string[] = [];
    const filterArgs: (string | number | null)[] = [];
    if (cursor) {
      filters.push("rowid < ?");
      filterArgs.push(cursor.cursor);
    }
    if (state) {
      // Narrow on stored runs.state first so SQLite uses runs_by_state instead of a full-table scan.
      if (state === "succeeded" || state === "failed") {
        filters.push("runs.state = ?");
        filterArgs.push(state);
      } else if (state === "waiting_child") {
        filters.push(`runs.state IN ('running', 'queued') AND ${projectedState} = ?`);
        filterArgs.push(state);
      } else {
        const storedState = state === "cancelled" ? "interrupted"
          : state === "waiting_user" || state === "waiting_computer" ? "running" : state;
        filters.push(`runs.state = ? AND ${projectedState} = ?`);
        filterArgs.push(storedState, state);
      }
    }
    const extraWhere = filters.length ? " AND " + filters.join(" AND ") : "";
    const rows = this.db.all<SummaryRow>(`
      SELECT ${summaryColumns} FROM runs WHERE ${visibleRunFilter}${extraWhere}
      ORDER BY rowid DESC LIMIT ?
    `, principal.userId, principal.userId, ...allowed, ...filterArgs, limit + 1);
    const pageRows = rows.slice(0, limit);
    const subagentCandidates = pageRows.filter((row) => row.ownerId === principal.userId && row.conversationId && !row.groupId);
    const subagentsByRoot = subagentCandidates.length ? this.subagentsBatch(subagentCandidates) : undefined;
    const failureReasons = this.modelUsage.withFailuresBatch(pageRows, principal);
    const failureStages = this.latestFailureStagesBatch(pageRows);
    const items = pageRows.map((row) => this.summarizeRun(row, principal, subagentsByRoot, failureReasons, failureStages));
    return { items, before: rows.length > limit ? items.at(-1)!.run.id : null,
      ...(eventCursor !== undefined ? { eventCursor } : {}) };
  }

  private subagentsBatch(roots: readonly Pick<Run, "id" | "attempt">[]): Map<string, Subagent[]> {
    const byRoot = new Map<string, Subagent[]>();
    const ids = roots.map(({ id }) => id);
    const rows = this.db.all<Pick<Subagent, "id" | "name" | "role" | "mode"> & { rootId: string; attempt: number }>(
      `SELECT root_id AS rootId, attempt, child_id AS id, name, role, mode FROM subagent_tasks
        WHERE root_id IN (SELECT value FROM json_each(?)) ORDER BY rowid`,
      JSON.stringify(ids));
    if (!rows.length) return byRoot;
    const wanted = new Set(roots.map((r) => `${r.id}\0${r.attempt ?? 0}`));
    for (const { rootId, attempt, ...task } of rows) {
      const key = `${rootId}\0${attempt}`;
      if (!wanted.has(key)) continue;
      const child = this.runRecord(task.id)!;
      const entry: Subagent = { ...task, state: child.state, error: child.error,
        output: child.state === "succeeded" && this.authorized(child) ? child.output : null };
      const list = byRoot.get(key);
      if (list) list.push(entry);
      else byRoot.set(key, [entry]);
    }
    return byRoot;
  }

  private summarizeRun(row: SummaryRow, principal: Principal, subagentsByRoot?: Map<string, Subagent[]>,
                       failureReasons?: Map<string, NonNullable<Run["lastModelFailure"]>>,
                       failureStages?: Map<string, RunFailureStage>): RunSummary {
    const summary = runSummary(row, principal.userId);
    const runWithFailure = failureReasons
      ? (failureReasons.has(summary.run.id) ? { ...summary.run, lastModelFailure: failureReasons.get(summary.run.id) } : summary.run)
      : this.modelUsage.withFailure(summary.run, principal);
    summary.run = this.presentedRun(runWithFailure, principal);
    if (row.ownerId === principal.userId && row.conversationId && !row.groupId) {
      const tasks = subagentsByRoot ? subagentsByRoot.get(`${row.id}\0${row.attempt ?? 0}`) : this.subagents(row);
      if (tasks?.length) summary.subagents = tasks;
    }
    const stage = failureStages ? failureStages.get(row.id) : this.latestFailureStage(row.id, row.state, row.error);
    return { ...summary, ...(stage ? { failureStage: stage } : {}),
      ...(row.parentRunId ? { canRetryHandoff: this.mayRetryHandoff(row, principal) } : {}),
      ...(this.mayRetryAutomation(summary.run, principal) ? { canRetryAutomation: true } : {}) };
  }

  private latestFailureStagesBatch(rows: readonly Pick<SummaryRow, "id" | "state" | "error">[]): Map<string, RunFailureStage> {
    const result = new Map<string, RunFailureStage>();
    const eligible = rows.filter((row) => row.error && (row.state === "failed" || row.state === "interrupted"));
    if (!eligible.length) return result;
    const found = this.db.all<{ id: string; stage: RunFailureStage | null }>(`
      SELECT json_extract(j.value, '$.id') AS id,
        (SELECT json_extract(e.payload, '$.failureStage') FROM events e
          WHERE e.run_id = json_extract(j.value, '$.id') AND e.state = json_extract(j.value, '$.state')
          ORDER BY e.id DESC LIMIT 1) AS stage
      FROM json_each(?) j
    `, JSON.stringify(eligible.map(({ id, state }) => ({ id, state }))));
    const byId = new Map(found.map((row) => [row.id, row.stage]));
    for (const row of eligible) {
      const stage = byId.get(row.id) ?? failureStage(row.error!);
      if (stage) result.set(row.id, stage);
    }
    return result;
  }

  private latestFailureStage(id: string, state: RunState, error: string | null): RunFailureStage | undefined {
    if (!error || (state !== "failed" && state !== "interrupted")) return undefined;
    const last = this.db.get<{ stage: RunFailureStage | null }>(`
      SELECT json_extract(payload, '$.failureStage') AS stage
      FROM events WHERE run_id = ? AND state = ? ORDER BY id DESC LIMIT 1
    `, id, state);
    return last?.stage ?? failureStage(error);
  }

  answerChatQuestion(botId: string, conversationId: string, input: string, key: string, principal: Principal, expectedId?: string) {
    const text = input.trim();
    if (!text || text.length > 2000 || !this.access.isHuman(principal.userId)) return;
    return this.db.transaction(() => {
      // An answer has a one-to-one relationship with the server-generated action.
      // Reuse that ID as the message receipt, including after the run has finished.
      const prior = this.conversations.messageForKey(conversationId, principal.userId, key);
      if (prior) {
        if (expectedId && prior.id !== expectedId) return;
        const action = this.actions.get(prior.id);
        const run = action && this.visibleRun(action.runId, principal);
        if (!run || run.botId !== botId || run.conversationId !== conversationId || prior.text !== input) return;
        return { message: prior, run, created: false };
      }
      const pending = this.db.all<{ id: string }>(`SELECT a.id FROM runs r
        JOIN tool_pauses p ON p.run_id = r.id
        JOIN tool_calls c ON c.run_id = r.id AND c.continuation = p.continuation
        JOIN action_requests a ON a.id = c.id
        WHERE r.conversation_id = ? AND r.bot_id = ? AND r.group_id IS NULL AND r.state = 'running'
          AND r.owner_id = ? AND r.application_id IS ? AND r.trigger_source IS NULL
          AND c.status = 'pending' AND a.status = 'pending' LIMIT 2`, conversationId, botId, principal.userId, principal.appId);
      if (pending.length !== 1 || (expectedId && pending[0]!.id !== expectedId)) return;
      const action = this.actions.get(pending[0]!.id);
      if (!action || action.kind !== "clarification" || action.toolName !== "ask_user"
        || action.parameters.allowOther === false || Date.parse(action.expiresAt) <= Date.now()
        || !this.visibleRun(action.runId, principal) || !this.canManageRun(action.runId, principal.userId)
        || !this.canExecute(action.runId)) return;
      if (!this.writeActionResolution(action, { decision: "answer", text }, principal.userId)) return;
      const author = this.access.getUser(principal.userId)!;
      const message = this.conversations.insert({ id: action.id, conversationId, authorKind: "user",
        authorId: author.id, authorName: author.name, text: input, key,
        replyToMessageId: this.messageForRun(conversationId, action.runId)?.id });
      return { message, run: this.getRun(action.runId)!, created: true };
    });
  }

  enqueue(botId: string, conversationId: string | null, input: string, key: string, principal = localAdmin,
          { messageScoped = false, artifactIds = [], replyToMessageId, replyOptions }:
          { messageScoped?: boolean; artifactIds?: string[]; replyToMessageId?: string; replyOptions?: ReplyOptions } = {}) {
    return this.db.transaction(() => {
      if (this.db.get("SELECT 1 FROM bots WHERE id = ? AND archived_at IS NOT NULL", botId)
        || (conversationId && this.db.get("SELECT 1 FROM conversations WHERE id = ? AND archived_at IS NOT NULL", conversationId))) return undefined;
      const namespace = this.ownsBot(botId, principal.userId) ? [principal.userId] : [principal.userId, principal.appId];
      const legacyKey = String.fromCharCode(1) + JSON.stringify([...namespace, key]);
      const messageKey = conversationId ? String.fromCharCode(2) + JSON.stringify([...namespace, conversationId, key]) : legacyKey;
      const scopedKey = messageScoped ? messageKey : legacyKey;
      const alternate = messageScoped ? legacyKey : messageKey;
      // The original run API keeps its key namespace and can replay a message from the same conversation.
      const replay = this.db.get<{ id: string }>(`
        SELECT id FROM runs WHERE request_key = ?
        OR (request_key = ? AND conversation_id IS ?)
        OR (request_key = ? AND (? OR conversation_id IS ?) AND owner_id = 'local-owner' AND application_id IS NULL AND group_id IS NULL)
        ORDER BY CASE WHEN request_key = ? THEN 0 ELSE 1 END LIMIT 1
      `, scopedKey, alternate, conversationId, principal.userId === localOwnerId ? key : null,
      Number(!messageScoped), conversationId, scopedKey);
      if (replay) {
        const existing = this.getRun(replay.id)!;
        if (existing.botId !== botId || existing.conversationId !== conversationId || existing.input !== input) return undefined;
        const message = conversationId ? this.messageForRun(conversationId, existing.id) : undefined;
        const savedFiles = message ? message.artifacts ?? [] : this.tools.inputArtifacts(existing.id);
        if (JSON.stringify(this.replyOptions(existing.id)) !== JSON.stringify(replyOptions)
          || message?.replyTo?.messageId !== replyToMessageId
          || JSON.stringify(savedFiles.map(({ id }) => id)) !== JSON.stringify(artifactIds)) return undefined;
        return { run: existing, created: false };
      }
      if (conversationId && this.conversations.messageForKey(conversationId, principal.userId, key)) return undefined;
      const artifacts = artifactIds.map((id) => this.tools.artifact(id)).filter((file): file is Artifact =>
        !!file && this.canReferencePrivateArtifact(file, principal));
      if (artifacts.length !== artifactIds.length) return "artifact_not_found" as const;
      if (replyToMessageId && (!conversationId || !this.conversations.message(conversationId, replyToMessageId))) {
        return "quoted_message_not_found" as const;
      }
      const previous = !artifactIds.length && conversationId
        ? replyToMessageId ? this.conversations.message(conversationId, replyToMessageId) : this.conversations.lastMessage(conversationId)
        : undefined;
      // A workspace download can be binary or too large for CLI prompt extraction.
      // Keep it downloadable without implicitly re-uploading it on the next turn.
      const skipExports = previous?.artifacts?.length && !replyToMessageId && this.botHarness(botId);
      const recentIds = previous?.authorKind === "bot" && previous.authorId === botId
        ? (previous.artifacts ?? []).filter(({ id }) => replyToMessageId || !previous.sourceArtifactIds?.includes(id))
          .slice(0, 8).flatMap(({ id }) => {
            if (skipExports && this.db.get("SELECT 1 FROM tool_calls WHERE id=? AND name='export_local_file'", id)) return [];
            const file = this.tools.artifact(id);
            return file && file.runId === previous.runId && this.canReferencePrivateArtifact(file, principal) ? [id] : [];
          })
        : [];
      return { run: this.insertRun({ botId, conversationId, input, key: scopedKey, messageKey: key,
        artifactIds: artifactIds.length ? artifactIds : recentIds,
        attachments: artifacts.map(artifactReference), replyToMessageId, replyOptions, principal }), created: true };
    });
  }

  private hostProfile({ userId, appId }: ApplicationSubject) {
    return this.policies.hostExecutions?.find((profile) => profile.userId === userId && profile.appId === appId);
  }

  canSubmitHostExecution(principal: Principal): boolean {
    const profile = this.hostProfile(principal);
    return !!profile && principal.scopes.includes("bots") && this.access.canUsePrincipal(principal, "bots")
      && this.hasBotGrant(profile.botId, principal);
  }

  enqueueHostExecution(request: HostExecutionRequest, principal: Principal) {
    return this.db.transaction(() => this.writeHostExecution(request, principal));
  }

  private writeHostExecution(request: HostExecutionRequest, principal: Principal) {
    if (!this.canSubmitHostExecution(principal)) return "host_execution_forbidden" as const;
    const profile = this.hostProfile(principal)!;
    const route = profile.modelRoutes?.find(({ id }) => id === request.modelRoute);
    if ((request.modelRoute && !route) || (route?.mode === "execution") !== !!request.model) {
      return "host_model_route_unavailable" as const;
    }
    const { tools, ...storedRequest } = request;
    const allowedCatalogs = tools === undefined ? profile.toolCatalogs : profile.submittedToolCatalogs;
    if (request.toolCatalog && !allowedCatalogs?.some(({ id, version }) =>
      id === request.toolCatalog?.id && version === request.toolCatalog.version)) return "host_tool_catalog_unavailable" as const;
    const key = this.hostExecutionKey(principal, request.externalId);
    const existing = this.db.get<{ id: string; profileId: string; profileVersion: string; routeVersion: string | null; request: string; catalog: string | null }>(`
      SELECT runs.id, h.profile_id AS profileId, h.profile_version AS profileVersion, h.route_version AS routeVersion, h.request,
        h.submitted_tool_catalog AS catalog
      FROM runs JOIN host_executions h ON h.run_id = runs.id WHERE runs.request_key = ?
    `, key);
    if (existing) {
      if (existing.profileId !== profile.id || existing.profileVersion !== profile.version
        || existing.routeVersion !== (route?.version ?? null)
        || this.getRun(existing.id)?.botId !== profile.botId
        || !isDeepStrictEqual(JSON.parse(existing.request), storedRequest)
        || !isDeepStrictEqual(existing.catalog === null ? undefined : JSON.parse(existing.catalog), tools)) return "host_execution_conflict" as const;
      return { execution: this.hostExecutionView(this.getRun(existing.id)!, request), created: false };
    }
    const run = this.insertRun({ botId: profile.botId, input: request.input, key, principal });
    this.db.cached(`INSERT INTO host_executions (run_id, profile_id, profile_version, route_version, request, submitted_tool_catalog)
      VALUES (?, ?, ?, ?, ?, ?)`)
      .run(run.id, profile.id, profile.version, route?.version ?? null, JSON.stringify(storedRequest),
        tools === undefined ? null : JSON.stringify(tools));
    const model = route?.model ?? request.model;
    if (model) this.db.cached("UPDATE runs SET model = ? WHERE id = ?").run(JSON.stringify(model), run.id);
    return { execution: this.hostExecutionView(run, request), created: true };
  }

  getHostExecution(externalId: string, principal: Principal): HostExecution | undefined {
    if (!this.canSubmitHostExecution(principal)) return undefined;
    const row = this.db.get<{ id: string }>("SELECT id FROM runs WHERE request_key = ?", this.hostExecutionKey(principal, externalId));
    const run = row && this.runRecord(row.id);
    const request = run && this.hostExecutionRequest(run.id);
    return run && request && this.authorized(run) ? this.hostExecutionView(this.getRun(run.id)!, request) : undefined;
  }

  /** Local maintenance on a stopped host only. Caller owns external settlement evidence. */
  eraseSettledHostExecution(externalId: string, principal: Principal, expected: {
    runId: string; attempt: number; contextRevision: string;
  }) {
    return eraseCheckpoint(this.db, () => {
      const execution = this.getHostExecution(externalId, principal);
      if (!execution || execution.externalId !== externalId || execution.contextRevision !== expected.contextRevision
        || execution.run.id !== expected.runId || execution.run.attempt !== expected.attempt) return;
      const { run } = execution;
      if (run.state !== "succeeded" && run.state !== "cancelled"
        && !(run.state === "failed" && run.error !== "execution_failed")) return;
      return { id: run.id, externalId, revision: execution.contextRevision };
    });
  }

  steerHostExecution(externalId: string, principal: Principal, text: string, key: string, attempt: number | undefined,
                     permits: (run: Run) => boolean) {
    return this.db.transaction(() => {
      const run = this.getHostExecution(externalId, principal)?.run;
      if (!run) return;
      return this.steering.submit(run, attempt, key, text, permits(run), true, 16);
    });
  }

  hostExecutionSteering(externalId: string, principal: Principal, attempt?: number) {
    const run = this.getHostExecution(externalId, principal)?.run;
    return run && this.steering.list(run, attempt ?? run.attempt ?? 0);
  }

  retryHostExecution(externalId: string, principal: Principal, expectedAttempt: number) {
    return this.db.transaction(() => {
      const execution = this.getHostExecution(externalId, principal);
      if (!execution) return undefined;
      const run = this.runRecord(execution.run.id)!;
      const attempt = run.attempt ?? 0;
      if (expectedAttempt < attempt) return { execution, created: false };
      if (expectedAttempt !== attempt) return "run_attempt_changed" as const;
      if ((run.state !== "interrupted" && !(run.state === "failed" && run.error === "execution_failed"))
        || this.blockedExecution(run) || run.desktopInputStarted || this.tools.hasNonReplayableCalls(run.id)
        || this.db.get("SELECT 1 FROM run_leases WHERE run_id = ?", run.id)
        || this.db.get("SELECT 1 FROM host_tool_waits WHERE run_id = ? OR child_run_id = ?", run.id, run.id)) {
        return "host_retry_unavailable" as const;
      }
      this.db.cached(`UPDATE runs SET state = 'queued', error = NULL, output = NULL, desktop_revision = NULL,
        execution_attempt = execution_attempt + 1 WHERE id = ?`).run(run.id);
      this.addEvent(run.id, "queued");
      return { execution: { ...execution, run: this.getRun(run.id)! }, created: true };
    });
  }

  hostExecutionRequest(runId: string): HostExecutionRequest | undefined {
    const row = this.db.get<{ request: string }>("SELECT request FROM host_executions WHERE run_id = ?", runId);
    return row && JSON.parse(row.request) as HostExecutionRequest;
  }

  hostSubmittedTools(runId: string): HostExecutionRequest["tools"] {
    const row = this.db.get<{ catalog: string | null }>("SELECT submitted_tool_catalog AS catalog FROM host_executions WHERE run_id = ?", runId);
    return row?.catalog ? JSON.parse(row.catalog) as HostExecutionRequest["tools"] : undefined;
  }

  hostModelConnection(runId: string): { baseUrl: string; apiKey: string; executionScoped?: true } | undefined {
    const request = this.hostExecutionRequest(runId);
    if (!request?.modelRoute) return undefined;
    const run = this.runRecord(runId);
    if (!run || !this.authorized(run)) throw new Error("Host model route is unavailable");
    const route = this.hostProfile({ userId: run.ownerId, appId: run.appId })?.modelRoutes?.find(({ id }) => id === request.modelRoute);
    if (!route) throw new Error("Host model route is unavailable");
    if (route.mode !== "execution") return { baseUrl: route.baseUrl, apiKey: route.apiKey };
    const gateway = new URL(route.baseUrl);
    gateway.pathname = `${gateway.pathname.replace(/\/+$/, "")}/${encodeURIComponent(request.externalId)}/v1`;
    return { baseUrl: gateway.href, apiKey: route.apiKey, executionScoped: true };
  }

  private hostExecutionKey({ appId, userId }: ApplicationSubject, externalId: string): string {
    return String.fromCharCode(3) + JSON.stringify([appId, userId, externalId]);
  }

  private hostExecutionView(run: Run, request: HostExecutionRequest): HostExecution {
    const waits = this.db.all<PersistedHostWait>(`SELECT ${hostWaitColumns} FROM host_tool_waits w
      WHERE w.run_id = ? AND w.attempt = ? AND w.resolution_hash IS NULL AND w.cancelled = 0
      ORDER BY w.rowid`, run.id, run.attempt ?? 0).map((wait) => this.viewHostWait(wait));
    return { run, externalId: request.externalId, contextRevision: request.context.revision,
      ...(request.modelRoute && { modelRoute: request.modelRoute }), ...(request.toolCatalog && { toolCatalog: request.toolCatalog }),
      ...(request.model && { model: request.model }),
      ...(waits[0] && { wait: waits[0] }),
      ...(waits.length > 1 && { waits }) };
  }

  private viewHostWait({ callId, kind, reference, expiresAt, requiresClaim }: PersistedHostWait): HostToolWait {
    return { callId, kind, reference, expiresAt: new Date(expiresAt).toISOString(), ...(requiresClaim ? { requiresClaim: true } : {}) };
  }

  parkHostTool(claim: ClaimedRun, callId: string, intent: HostWaitIntent): void {
    this.db.transaction(() => {
      const run = this.runRecord(claim.id);
      const pause = run && this.tools.pause(run.id);
      const call = pause && this.tools.calls(pause).find(({ id }) => id === callId);
      if (!run || run.state !== "running" || !pause?.nativeExecutionId || call?.status !== "executing"
        || !!call.hostApproval !== (intent.kind === "approval") || !this.hostExecutionRequest(run.id) || !this.authorized(run)
        || !this.db.get("SELECT 1 FROM run_leases WHERE run_id = ? AND id = ?", run.id, claim.leaseId)) {
        throw new Error("Host tool wait is unavailable");
      }
      let childRunId: string | null = null;
      if (intent.kind === "child") {
        const child = this.writeHostExecution(intent.request, { userId: run.ownerId, appId: run.appId, scopes: ["bots"] });
        if (typeof child === "string" || !child.created) throw new Error("Host child requires a new execution ID");
        childRunId = child.execution.run.id;
      }
      const reference = intent.kind === "child" ? intent.request.externalId : intent.reference;
      const expiresAt = Date.now() + intent.timeoutMs;
      const needsClaim = intent.kind === "invocation";
      const kind = intent.kind === "invocation" ? "job" : intent.kind;
      this.db.cached(`INSERT INTO host_tool_waits(call_id, run_id, attempt, kind, reference, expires_at, child_run_id)
        VALUES (?, ?, ?, ?, ?, ?, ?)`).run(callId, run.id, run.attempt ?? 0, kind, reference, expiresAt, childRunId);
      if (needsClaim) this.db.cached("INSERT INTO host_tool_claims (call_id) VALUES (?)").run(callId);
      this.db.cached("UPDATE tool_pauses SET expires_at = ? WHERE run_id = ?").run(expiresAt, run.id);
      this.addHostWaitEvent(run, { type: "tool.waiting", wait: { callId, kind, reference,
        expiresAt: new Date(expiresAt).toISOString(), ...(needsClaim ? { requiresClaim: true } : {}) } });
      if (kind !== "job") this.addEvent(run.id, kind === "child" ? "waiting_child" : "waiting_user");
    });
  }

  /** Resolve a host-approved operation from a live invocation, never a caller-provided Bot or chat. */
  claimedHostToolScope(principal: Principal, contextRevision: string, modelToolCallId: string, dispatcher: string, tool: string) {
    if (!this.canSubmitHostExecution(principal)) return;
    const rows = this.db.all<{ runId: string; callId: string; claimant: string }>(`
      SELECT w.run_id AS runId, w.call_id AS callId, c.claimant
      FROM host_tool_waits w JOIN host_tool_claims c ON c.call_id = w.call_id
      JOIN runs r ON r.id = w.run_id AND r.execution_attempt = w.attempt
      JOIN tool_calls t ON t.id = w.call_id AND t.run_id = r.id AND t.attempt = w.attempt
      JOIN host_executions h ON h.run_id = r.id
      WHERE r.owner_id = ? AND r.application_id IS ? AND t.model_call_id = ? AND t.name = ?
        AND json_extract(t.parameters, '$.tool') = ? AND t.status = 'executing'
        AND w.cancelled = 0 AND w.resolution_hash IS NULL
        AND w.expires_at > ? AND c.claimant IS NOT NULL AND json_extract(h.request, '$.context.revision') = ?
      LIMIT 2`, principal.userId, principal.appId, modelToolCallId, dispatcher, tool, Date.now(), contextRevision);
    if (rows.length !== 1) return;
    const [{ runId, callId, claimant }] = rows;
    const scope = this.toolScope(runId);
    if (scope?.hostExecution) return { scope, callId, claimant };
  }

  claimHostTool(externalId: string, callId: string, principal: Principal, claimant: string) {
    return this.db.transaction(() => {
      const run = this.getHostExecution(externalId, principal)?.run;
      if (!run) return undefined;
      const attempt = run.attempt ?? 0;
      const wait = this.db.get<PersistedHostWait>(`SELECT ${hostWaitColumns} FROM host_tool_waits w
        WHERE w.run_id = ? AND w.call_id = ? AND w.attempt = ?`, run.id, callId, attempt);
      if (!wait?.requiresClaim) return undefined;
      if (wait.cancelled || wait.resolutionHash !== null || wait.expiresAt <= Date.now() || isTerminal(run.state)) {
        return "host_tool_wait_closed" as const;
      }
      const call = this.db.get<{ name: string; modelToolCallId: string; parameters: string }>(`
        SELECT name, model_call_id AS modelToolCallId, parameters FROM tool_calls
        WHERE id = ? AND run_id = ? AND attempt = ? AND status = 'executing'`, callId, run.id, attempt);
      if (!call) return "host_tool_wait_closed" as const;
      const claimed = this.db.cached(`UPDATE host_tool_claims SET claimant = ? WHERE call_id = ?
        AND (claimant IS NULL OR claimant = ?)`).run(claimant, callId, claimant).changes;
      if (!claimed) return "host_tool_already_claimed" as const;
      return { callId, modelToolCallId: call.modelToolCallId, name: call.name,
        parameters: JSON.parse(call.parameters) as Record<string, unknown> };
    });
  }

  resolveHostTool(externalId: string, callId: string, principal: Principal, result: HostToolResolution) {
    return this.db.transaction(() => {
      const execution = this.getHostExecution(externalId, principal);
      if (!execution) return undefined;
      const { run } = execution;
      const wait = this.db.get<PersistedHostWait>(`SELECT ${hostWaitColumns} FROM host_tool_waits w
        WHERE w.run_id = ? AND w.call_id = ? AND w.attempt = ?`, run.id, callId, run.attempt ?? 0);
      if (!wait || wait.kind === "child") return undefined;
      if (wait.requiresClaim && (!result.claimant || !this.db.get("SELECT 1 FROM host_tool_claims WHERE call_id = ? AND claimant = ?",
        callId, result.claimant))) return "host_tool_claim_required" as const;
      const hash = this.hostResultHash(result);
      if (wait.resolutionHash !== null) {
        return wait.resolutionHash === hash ? this.viewHostWait(wait) : "host_tool_resolution_conflict" as const;
      }
      if (wait.cancelled || wait.expiresAt <= Date.now() || isTerminal(run.state)) return "host_tool_wait_closed" as const;
      this.finishHostWait(wait, result);
      return this.viewHostWait(wait);
    });
  }

  private hostResultHash({ ok, content }: HostToolResolution): string {
    return createHash("sha256").update(JSON.stringify([ok, content])).digest("hex");
  }

  private finishHostWait(wait: PersistedHostWait, result: HostToolResolution): void {
    if (!this.tools.finishCall(wait.callId, result.ok ? "complete" : "failed", result.content)) {
      throw new Error("Host tool call is no longer waiting");
    }
    this.db.cached("UPDATE host_tool_waits SET resolution_hash = ? WHERE call_id = ?")
      .run(this.hostResultHash(result), wait.callId);
    this.addHostWaitEvent({ id: wait.runId, attempt: wait.attempt }, { type: "tool.wait_resolved", callId: wait.callId, ok: result.ok });
    if (wait.kind !== "job" && this.getRun(wait.runId)?.state === "running") this.addEvent(wait.runId, "running");
  }

  private addHostWaitEvent(run: Pick<Run, "id" | "attempt">,
    detail: { type: "tool.waiting"; wait: HostToolWait } | { type: "tool.wait_resolved"; callId: string; ok: boolean }): void {
    this.db.cached("INSERT INTO run_execution_events(run_id, attempt, at, detail) VALUES (?, ?, ?, ?)")
      .run(run.id, run.attempt ?? 0, new Date().toISOString(), JSON.stringify(detail));
    this.db.eventChanged(`run:${run.id}`);
  }

  private collectHostChildren(): void {
    const waits = this.db.all<PersistedHostWait & { childRunId: string }>(`
      SELECT ${hostWaitColumns}, w.child_run_id AS childRunId FROM host_tool_waits w
        JOIN runs child ON child.id = w.child_run_id JOIN runs parent ON parent.id = w.run_id
      WHERE parent.state = 'running' AND parent.execution_attempt = w.attempt
        AND w.resolution_hash IS NULL AND w.cancelled = 0 AND w.expires_at > ?
        AND child.state IN ('succeeded', 'failed', 'interrupted')`, Date.now());
    for (const wait of waits) {
      const parent = this.runRecord(wait.runId);
      const child = this.runRecord(wait.childRunId);
      if (!parent || !child || !this.authorized(parent)) continue;
      const available = child.state === "succeeded" && this.authorized(child);
      this.finishHostWait(wait, available ? { ok: true, content: child.output ?? "" }
        : { ok: false, content: "The child execution did not produce an authorized result." });
    }
  }

  postGroup(groupId: string, input: string, mentionedBotIds: string[], handoffBotId: string | null,
            key: string, principal: Principal, artifactIds: string[] = [], replyToMessageId?: string,
            replyMode?: "sequential" | "parallel", replyOptions?: ReplyOptions, audience?: GroupAudience): GroupSubmission {
    return this.db.transaction(() => {
      // Resolve broadcasts once, under the same lock as the receipt. Replay must not
      // add members who joined later or lose recipients who already left.
      const all = audience === "all";
      const collaborative = audience === "collaborate";
      if (((all || audience === "auto") && mentionedBotIds.length > 0) || (audience === "selected" && !mentionedBotIds.length)
        || mentionedBotIds.length > 8 || new Set(mentionedBotIds).size !== mentionedBotIds.length
        || ((all || collaborative) && !this.access.isHuman(principal.userId))) return { error: "invalid_mentions" };
      const stored = all || collaborative ? { ...replyOptions, audience } : replyOptions;
      const existing = this.groups.messageForKey(groupId, principal.userId, key);
      if (existing) {
        const rootRuns = this.db.all<Run>(`
          SELECT ${runColumns} FROM runs WHERE origin_message_id = ? AND parent_run_id IS NULL AND request_key NOT GLOB 'room-reply:*' ORDER BY rowid
        `, existing.id);
        const handoff = rootRuns[0] && this.runRecord(rootRuns[0].id)?.handoffBotId;
        const existingArtifacts = (existing.artifacts ?? []).map(({ id }) => id);
        if (this.messageOptions(existing.id) !== JSON.stringify(stored)
          || existing.text !== input || (!all && JSON.stringify(existing.mentionedBotIds) !== JSON.stringify(mentionedBotIds))
          || JSON.stringify(existingArtifacts) !== JSON.stringify(artifactIds)
          || (existing.mentionedBotIds.length > 1 && existing.routing?.kind === "multiple") !== (replyMode === "sequential")
          || existing.replyTo?.messageId !== replyToMessageId
          || (handoff ?? null) !== handoffBotId) return { error: "idempotency_conflict" };
        return { dispatch: { message: existing, runs: rootRuns.map(run => this.withTeamProgress(run)) }, created: false };
      }

      if (all) {
        mentionedBotIds = this.groups.members(groupId).filter(m => m.kind === "bot").map(m => m.id);
        if (mentionedBotIds.length > 8) return { error: "too_many_recipients" };
        if (!mentionedBotIds.length || handoffBotId) return { error: "invalid_mentions" };
      }
      if (replyMode && (mentionedBotIds.length < 2 || mentionedBotIds.length > 8 || handoffBotId
        || new Set(mentionedBotIds).size !== mentionedBotIds.length)) return { error: "invalid_mentions" };
      const targets = handoffBotId ? [...mentionedBotIds, handoffBotId] : mentionedBotIds;
      if (targets.some((id) => !this.groups.hasMember(groupId, "bot", id))) return { error: "bot_not_in_group" };
      if (handoffBotId && !this.handoffAllowed(principal, groupId, mentionedBotIds[0], handoffBotId)) {
        return { error: "handoff_policy_denied" };
      }
      const quoted = replyToMessageId ? this.groups.message(groupId, replyToMessageId) : undefined;
      if (replyToMessageId && !quoted) return { error: "quoted_message_not_found" };
      const useRouter = !mentionedBotIds.length && this.policies.messageRouter;
      const routing = replyMode === "sequential" ? { kind: "multiple" as const, botIds: mentionedBotIds }
        : useRouter && this.routeGroupMessage(principal, groupId, input, quoted?.authorKind === "bot" ? quoted.authorId : undefined);
      if (routing === "overflow") return { error: "too_many_recipients" };
      if (useRouter && !routing) return { error: "group_routing_unavailable" };
      const routed = routing ? routing.botIds : mentionedBotIds;
      const planner = routing && routing.kind === "coordinator" ? this.policies.teamPlanner : undefined;
      const tasks = planner ? this.planGroupTeam(planner, principal, groupId, routed[0], input) : [];
      if (tasks === undefined) return { error: "group_routing_unavailable" };
      const artifacts = artifactIds.map((id) => this.tools.artifact(id))
        .filter((file): file is Artifact => file?.groupId === groupId && (file.published || this.ownsUpload(file.id, principal)));
      if (artifacts.length !== artifactIds.length) return { error: "artifact_not_found" };
      for (const file of artifacts) if (!file.published) this.tools.publishArtifact(file.id);
      const author = this.access.getUser(principal.userId)!;
      const message = this.groups.insert(groupId, "user", author.id, author.name, input, mentionedBotIds, key, null,
        "chat", artifacts.map(artifactReference), replyToMessageId, routing || undefined);
      this.saveReplyOptions(message.id, stored);
      const runs = routed.map((botId) => this.insertRun({
        botId, input, key: `group:${message.id}:${botId}`, principal,
        groupId, originMessageId: message.id, handoffBotId, artifactIds,
      }));
      if (planner && tasks.length) {
        const coordinator = runs[0];
        for (const { botId, instruction, tools } of tasks) {
          const draft = this.insertRun({ botId, input: instruction, key: `team:${coordinator.id}:${botId}`, principal });
          this.groupTeam.record(coordinator.id, draft.id, planner, tools ?? []);
        }
        this.addEvent(coordinator.id, "waiting_child");
        runs[0] = this.withTeamProgress(this.getRun(coordinator.id)!);
      }
      return { dispatch: { message, runs }, created: true };
    });
  }

  private planGroupTeam(planner: GroupTeamPlanner, { userId, appId }: ApplicationSubject, groupId: string,
                        coordinatorId: string, text: string) {
    try {
      const memberBots = this.groups.members(groupId).filter(({ kind }) => kind === "bot").map(({ id, name }) => ({ id, name }));
      const tasks = planner.plan({ userId, appId, groupId, coordinatorId, text, memberBots });
      if (!Array.isArray(tasks) || tasks.length > 4 || new Set(tasks.map(({ botId }) => botId)).size !== tasks.length) return undefined;
      const subject = { userId, appId };
      if (tasks.length && !this.access.canUse(subject, "bots")) return undefined;
      return tasks.every(task => task.botId !== coordinatorId && memberBots.some(({ id }) => id === task.botId)
        && this.hasBotGrant(task.botId, subject) && this.handoffAllowed(subject, groupId, coordinatorId, task.botId)
        && typeof task.instruction === "string" && task.instruction.trim().length && task.instruction.length <= 12_000
        && (task.tools === undefined || Array.isArray(task.tools) && task.tools.length <= 16
          && task.tools.every((name: unknown) => typeof name === "string" && /^[a-zA-Z0-9_-]{1,63}$/.test(name)))) ? tasks : undefined;
    } catch { return undefined; }
  }

  isTeamDraft(runId: string): boolean {
    return this.groupTeam.task(runId) !== undefined;
  }

  teamDraftToolAllowed(runId: string, name: string, effect: string): boolean {
    const task = this.groupTeam.task(runId);
    return !!task && effect === "read" && (JSON.parse(task.tools) as string[]).includes(name);
  }

  private routeGroupMessage({ userId, appId }: ApplicationSubject, groupId: string, text: string,
                            quotedBotId?: string): GroupRouteDecision | "overflow" | undefined {
    const memberBots = this.groups.members(groupId).filter(({ kind }) => kind === "bot").map(({ id, name }) => ({ id, name }));
    const memberBotIds = memberBots.map(({ id }) => id);
    const members = new Set(memberBotIds);
    try {
      const senderIsHuman = this.access.getUser(userId)?.kind !== "service";
      const router = this.policies.messageRouter;
      if (this.mentionsOnly(groupId)) {
        return senderIsHuman && quotedBotId && members.has(quotedBotId)
          ? { kind: "respond", botIds: [quotedBotId] } : { kind: "quiet", botIds: [] };
      }
      const result = router?.route({ userId, appId, groupId, text, memberBots, memberBotIds,
        mentionedBotIds: [], quotedBotId, recentBotId: this.groups.recentBot(groupId), senderIsHuman });
      if (!result) return undefined;
      const routed = "kind" in result ? result.botIds : result;
      if (!Array.isArray(routed)) return undefined;
      if (routed.length > 8) return router?.nativeAudience ? "overflow" : undefined;
      const selected: string[] = [...routed];
      if (new Set(selected).size !== selected.length || selected.some(id => !members.has(id))) return undefined;
      if (!selected.length) return "kind" in result && result.kind !== "quiet" ? undefined : { kind: "quiet", botIds: [] };
      const kind = "kind" in result ? result.kind : selected.length === 1 ? "respond" : "multiple";
      if ((kind === "respond" || kind === "coordinator") && selected.length === 1
        || kind === "multiple" && selected.length >= 2) return { kind, botIds: selected };
    } catch {
      return undefined;
    }
  }

  private handoffAllowed({ userId, appId }: ApplicationSubject, groupId: string, fromBotId: string, toBotId: string): boolean {
    if (!this.policies.handoffPolicy) return true;
    try {
      return this.policies.handoffPolicy.allows({ userId, appId, groupId, fromBotId, toBotId }) === true;
    } catch {
      return false;
    }
  }

  automationDestinationGroups(principal: Pick<Principal, "userId" | "appId">, botId: string): (Group & { handoffBots: GroupMember[] })[] {
    if (!this.features.enabled("group-chat") || !this.access.canUse(principal, "bots")
      || !this.ownsBot(botId, principal.userId) || !this.access.canUse(principal, "groups")) return [];
    const groups = this.groups.list(principal.userId, botId);
    if (!groups.length || !this.features.enabled("bot-handoff")) {
      return groups.map((group) => ({ ...group, handoffBots: [] }));
    }
    const membersByGroup = this.groups.botMembersBatch(groups.map(({ id }) => id));
    return groups.map((group) => ({
      ...group,
      handoffBots: (membersByGroup.get(group.id) ?? []).filter(({ id: memberId }) =>
        memberId !== botId && this.handoffAllowed(principal, group.id, botId, memberId)),
    }));
  }

  canConfigureAutomation(principal: Pick<Principal, "userId" | "appId">, botId: string, target: AutomationRoute): boolean {
    const { conversationId, groupId, handoffBotId } = target;
    if (this.features.destination(groupId, handoffBotId)) return false;
    if (!this.access.canUse(principal, "bots") || !this.ownsBot(botId, principal.userId)) return false;
    if (conversationId) return !groupId && !handoffBotId && this.getConversation(conversationId, principal.userId)?.botId === botId;
    if (!groupId) return !handoffBotId;
    return this.access.canUse(principal, "groups") && this.groups.hasMember(groupId, "user", principal.userId)
      && this.groups.hasMember(groupId, "bot", botId)
      && (!handoffBotId || (handoffBotId !== botId && this.groups.hasMember(groupId, "bot", handoffBotId)
        && this.handoffAllowed(principal, groupId, botId, handoffBotId)));
  }

  acceptsConversationSchedule(scope: Readonly<ToolScope>): boolean {
    if (!this.features.enabled("schedules")) return false;
    const run = this.runRecord(scope.runId);
    const standalone = scope.hostExecution && this.hostProfile(scope)?.allowStandaloneSchedules
      && this.tools.enabled(scope.botId).has(conversationScheduleTool) && this.hostExecutionRequest(scope.runId);
    return !!run && !run.triggerSource && !run.parentRunId && this.access.isHuman(run.ownerId)
      && !!(run.conversationId || run.groupId || standalone)
      && run.ownerId === scope.userId && run.appId === scope.appId && run.botId === scope.botId
      && run.conversationId === scope.conversationId && run.groupId === scope.groupId
      && this.authorized(run) && this.canConfigureAutomation(scope, scope.botId, scope);
  }

  registerConversationSchedule(context: Readonly<ToolContext>, now = Date.now()): string {
    context.signal.throwIfAborted();
    return this.db.transaction(() => {
      const pause = this.tools.pause(context.runId);
      const call = pause && this.tools.calls(pause).find(({ id }) => id === context.callId);
      if (!call || call.name !== conversationScheduleTool || call.effect !== "write" || call.status !== "executing"
        || this.actions.get(call.id)?.status !== "approved") throw new Error("Schedule call has no active approval");
      const finish = (status: "complete" | "failed", content: string) => {
        if (!this.tools.finishCall(call.id, status, content)) throw new Error("Schedule call is no longer active");
        return content;
      };
      if (!this.acceptsConversationSchedule(context)) return finish("failed", "The conversation schedule is no longer available.");
      const { name, instruction, startAtLocal, timeZone, cadence } = call.parameters;
      if (typeof name !== "string" || !name.trim() || name.length > 100 || typeof instruction !== "string"
        || !instruction.trim() || instruction.length > 8_000 || typeof startAtLocal !== "string" || typeof timeZone !== "string"
        || timeZone.length > 64 || !validWallClock(startAtLocal, timeZone)
        || (cadence !== "once" && cadence !== "daily" && cadence !== "weekly" && cadence !== "weekdays")) {
        return finish("failed", "The approved schedule has an invalid local date, time zone, cadence, or instruction.");
      }
      const accounts = this.schedules.apps.validate(context, call.parameters.readApps ?? []);
      if (!accounts) return finish("failed", "Reconnect the requested apps and approve a new schedule in private chat.");
      const spec = { name, instruction, startAtLocal, timeZone, cadence, accounts, botId: context.botId,
        conversationId: context.conversationId ?? undefined, groupId: context.groupId ?? undefined } as const;
      const due = nextScheduledAt(spec, now);
      if (due === null) return finish("failed", "The approved schedule time has already passed.");
      const rule = this.schedules.create(spec, context, due, cadence === "once");
      const destination = context.hostExecution ? "Results are available in schedule history." : "Results return here.";
      return finish("complete", `Scheduled ${rule.id} (${rule.cadence}). Next run: ${rule.nextRunAt} in UTC. ${destination}`);
    });
  }

  withLatestAutomation<Rule extends { id: string; conversationId: string | null }>(source: AutomationSource, rules: Rule[], principal: Principal):
  (Rule & { latestResult: AutomationLatestResult | null; conversationPreview?: string | null })[] {
    if (!rules.length) return [];
    const { table, rule, time } = automationHistory[source];
    const occurrenceStatus = source === "schedule" ? "d.status" : "NULL";
    const noRun = source === "schedule" ? "candidate.run_id IS NULL OR" : "";
    const rows = this.db.all<{ ruleId: string; at: string; runId: string | null; runState: RunState | null;
      occurrenceStatus: Exclude<ScheduleOccurrence["status"], "enqueued"> | null; replyDeliveryStatus: ReplyDeliveryStatus | null }>(`
      SELECT d.${rule} AS ruleId, d.${time} AS at, d.run_id AS runId,
        ${projectedState} AS runState, ${occurrenceStatus} AS occurrenceStatus, ${automationReplyStatus} AS replyDeliveryStatus
      FROM json_each(?) ids JOIN ${table} d ON d.rowid = (
        SELECT candidate.rowid FROM ${table} candidate LEFT JOIN runs ON runs.id = candidate.run_id
        WHERE candidate.${rule} = ids.value AND (${noRun} (runs.id IS NOT NULL AND ${visibleRunFilter}))
        ORDER BY candidate.rowid DESC LIMIT 1
      ) LEFT JOIN runs ON runs.id = d.run_id
    `, JSON.stringify(rules.map(({ id }) => id)), ...visibility(principal));
    const latest = new Map<string, AutomationLatestResult>();
    for (const { ruleId, at, runId, runState, occurrenceStatus: status, replyDeliveryStatus } of rows) {
      if (runId && runState) latest.set(ruleId, { at, runId, runState, ...(replyDeliveryStatus ? { replyDeliveryStatus } : {}) });
      else if (status) latest.set(ruleId, { at, occurrenceStatus: status });
    }
    const previews = this.conversations.privatePreviews(rules.flatMap(({ conversationId }) => conversationId ? [conversationId] : []),
      principal.userId, principal.appId, true);
    return rules.map((rule) => {
      const preview = previews.get(rule.conversationId ?? "");
      return { ...rule, latestResult: latest.get(rule.id) ?? null, ...(preview !== undefined ? { conversationPreview: preview } : {}) };
    });
  }

  automationDeliveries(source: "webhook" | "composio", ruleId: string, principal: Principal): AutomationDelivery[] {
    const deliveries = source === "webhook"
      ? "SELECT rowid AS ordinal, external_id AS eventId, at AS acceptedAt, run_id AS runId FROM webhook_deliveries WHERE webhook_id = ?"
      : "SELECT rowid AS ordinal, event_id AS eventId, accepted_at AS acceptedAt, run_id AS runId FROM connector_trigger_deliveries WHERE trigger_id = ?";
    return this.db.all<Omit<AutomationDelivery, "replyDeliveryStatus"> & { replyDeliveryStatus: ReplyDeliveryStatus | null }>(`
      SELECT eventId, acceptedAt, runId, ${projectedState} AS runState, runs.error AS runError, runs.execution_attempt AS runAttempt,
        ${automationReplyStatus} AS replyDeliveryStatus
      FROM (${deliveries}) d JOIN runs ON runs.id = d.runId WHERE ${visibleRunFilter}
      ORDER BY d.ordinal DESC LIMIT 100
    `, ruleId, ...visibility(principal)).map(({ runAttempt, replyDeliveryStatus, ...entry }) => {
      const stage = this.latestFailureStage(entry.runId, entry.runState, entry.runError);
      const canRetry = this.mayRetryAutomation({ id: entry.runId, state: entry.runState, triggerSource: source }, principal);
      return { ...entry, ...(replyDeliveryStatus ? { replyDeliveryStatus } : {}),
        ...(stage ? { failureStage: stage } : {}), ...(canRetry ? { canRetry: true, runAttempt } : {}) };
    });
  }

  scheduleHistory(id: string, principal: Principal): ScheduleOccurrence[] {
    const entries = this.schedules.history(id);
    const runIds = entries.flatMap(({ runId }) => runId ? [runId] : []);
    if (!runIds.length) return entries;
    const outcomes = this.db.all<Pick<Run, "id" | "state" | "error" | "attempt"> & { replyDeliveryStatus: ReplyDeliveryStatus | null }>(`
      SELECT id, ${projectedState} AS state, error, execution_attempt AS attempt, ${automationReplyStatus} AS replyDeliveryStatus
      FROM runs
      WHERE id IN (SELECT value FROM json_each(?)) AND ${visibleRunFilter}
    `, JSON.stringify(runIds), ...visibility(principal));
    const byId = new Map(outcomes.map((outcome) => [outcome.id, outcome]));
    return entries.map((entry) => {
      if (!entry.runId) return entry;
      const run = byId.get(entry.runId);
      if (!run) return { ...entry, runId: null };
      const canRetry = this.mayRetryAutomation({ ...run, triggerSource: "schedule" }, principal);
      const stage = this.latestFailureStage(run.id, run.state, run.error);
      return { ...entry, runState: run.state, runError: run.error,
        ...(run.replyDeliveryStatus ? { replyDeliveryStatus: run.replyDeliveryStatus } : {}), ...(stage ? { failureStage: stage } : {}),
        ...(canRetry ? { canRetry: true, runAttempt: run.attempt } : {}) };
    });
  }

  fireWebhook(rule: WebhookRecord, eventId: string, rawDigest: string, input: string, payload?: unknown):
  WebhookReceipt | "conflict" | "unavailable" | "ignored" {
    return this.db.transaction(() => {
      const current = this.webhooks.get(rule.id);
      if (!this.features.enabled("webhooks") || !current || current.credential !== rule.credential || current.authentication !== rule.authentication
        || !this.canConfigureAutomation(current, current.botId, current)) {
        return "unavailable";
      }
      const prior = this.webhooks.findDelivery(rule.id, eventId);
      if (prior) return prior.payloadHash === rawDigest ? { runId: prior.runId, duplicate: true } : "conflict";
      const match = current.condition;
      if (match && (!payload || typeof payload !== "object" || !Object.hasOwn(payload, match.field)
        || Reflect.get(payload, match.field) !== match.equals)) return "ignored";
      const run = this.enqueueAutomation(current, "webhook", input, `webhook:${rule.id}:${eventId}`);
      this.webhooks.recordDelivery(rule.id, eventId, rawDigest, run.id);
      return { runId: run.id, duplicate: false };
    });
  }

  fireConnectorEvent(ruleId: string, event: VerifiedTriggerEvent, eventId: string, hash: string, acceptNew = true):
  WebhookReceipt | "conflict" | "unavailable" | "invalid_input" {
    return this.db.transaction(() => {
      const rule = this.connectorTriggers.get(ruleId);
      if (!this.features.enabled("connector-triggers") || !rule?.enabled) return "unavailable";
      const account = this.connections.account(rule.connectionId);
      if (!account || account.status !== "active"
        || rule.remoteId !== event.triggerId || rule.trigger !== event.triggerSlug || account.remoteId !== event.accountId
        || account.userId !== rule.userId || account.userId !== event.userId || account.authConfigId !== event.authConfigId
        || !this.access.canUse(rule, "connections") || !this.canConfigureAutomation(rule, rule.botId, rule)) {
        return "unavailable";
      }
      const prior = this.connectorTriggers.delivery(rule.id, eventId);
      if (prior) return prior.hash === hash ? { runId: prior.runId, duplicate: true } : "conflict";
      if (!acceptNew) return "unavailable";
      if (rule.reboundAt !== null && (event.occurredAt === undefined
        || !Number.isSafeInteger(event.occurredAt) || event.occurredAt < rule.reboundAt)) return "unavailable";
      const input = webhookInput(rule.instruction, rule.payloadFields, event.payload);
      if (!input) return "invalid_input";
      const run = this.enqueueAutomation(rule, "composio", input, `composio:${rule.id}:${eventId}`, account.id);
      this.connectorTriggers.record(rule.id, eventId, hash, run.id);
      return { runId: run.id, duplicate: false };
    });
  }

  processScheduledRun(id: string, now: number, activeSince: number): ScheduleOccurrence | undefined {
    return this.db.transaction(() => {
      const rule = this.schedules.get(id);
      if (!this.features.enabled("schedules") || !rule?.enabled || rule.nextDue === null || rule.nextDue > now) return undefined;
      const firstDue = rule.nextDue;
      const earliestEligible = Math.max(activeSince, now - 60_000);
      const catchUp = rule.cadence === "once" && rule.catchUp === 1;
      let due = !catchUp && firstDue < earliestEligible ? nextScheduledAt(rule, earliestEligible - 1) : firstDue;
      if (due === null || due > now) {
        this.schedules.advance(id, due);
        return this.schedules.recordMissed(rule, firstDue, earliestEligible);
      }
      let next = nextScheduledAt(rule, due);
      while (next !== null && next <= now) {
        due = next;
        next = nextScheduledAt(rule, due);
      }
      if (due > firstDue) this.schedules.recordMissed(rule, firstDue, due);
      const key = `automatic:${due}`;
      let occurrence: ScheduleOccurrence;
      if (this.features.destination(rule.groupId, rule.handoffBotId)) {
        occurrence = this.schedules.recordOccurrence(id, key, due, "automatic", "capability_unavailable", null);
      } else if (!this.canConfigureAutomation(rule, rule.botId, rule) || !this.schedules.apps.available(rule)) {
        occurrence = this.schedules.recordOccurrence(id, key, due, "automatic", "authorization_revoked", null);
      } else if (this.schedules.hasActiveRun(id)) {
        occurrence = this.schedules.recordOccurrence(id, key, due, "automatic", "busy", null);
      } else {
        const prompt = this.schedules.monitor.tick(rule);
        if (!prompt) {
          this.schedules.advance(id, next);
          return undefined;
        }
        const run = this.enqueueAutomation(rule, "schedule", prompt, `schedule:${id}:${key}`);
        occurrence = this.schedules.recordOccurrence(id, key, due, "automatic", "enqueued", run.id);
      }
      this.schedules.advance(id, next);
      return occurrence;
    });
  }

  runScheduleNow(id: string, key: string, now: number): ScheduleOccurrence | undefined {
    return this.db.transaction(() => {
      const rule = this.schedules.get(id);
      if (!this.features.enabled("schedules") || !rule || !this.canConfigureAutomation(rule, rule.botId, rule)) return undefined;
      const occurrenceKey = `manual:${key}`;
      const prior = this.schedules.findOccurrence(id, occurrenceKey);
      if (prior) return prior;
      if (!this.schedules.apps.available(rule)) return this.schedules.recordOccurrence(id, occurrenceKey, now, "manual", "authorization_revoked", null);
      const run = this.enqueueAutomation(rule, "schedule", rule.instruction, `schedule:${id}:${occurrenceKey}`);
      return this.schedules.recordOccurrence(id, occurrenceKey, now, "manual", "enqueued", run.id);
    });
  }

  setScheduleEnabled(id: string, enabled: boolean, now: number): Schedule {
    return this.db.transaction(() => {
      const rule = this.schedules.get(id)!;
      if (!!rule.enabled === enabled) return this.schedules.view(rule);
      if (enabled && rule.nextDue !== null && rule.nextDue < now) {
        const due = rule.nextDue;
        this.schedules.recordMissed(rule, due, now);
        this.schedules.advance(id, nextScheduledAt(rule, now - 1));
      }
      this.schedules.setEnabled(id, enabled);
      return this.schedules.view(this.schedules.get(id)!);
    });
  }

  private enqueueAutomation(target: AutomationTarget, source: AutomationSource, input: string,
                            key: string, originConnectionId?: string): Run {
    const { conversationId, groupId, botId, handoffBotId } = target;
    const author = this.access.getUser(target.userId)!;
    const label = { webhook: "Webhook", schedule: "Schedule", composio: "Composio" }[source];
    const kickoff = groupId && this.groups.insert(groupId, "user", author.id, author.name,
      `${label} · ${target.name}`, [botId], null, null, source);
    return this.insertRun({ botId, conversationId, groupId, handoffBotId, input, originMessageId: kickoff ? kickoff.id : null,
      originConnectionId, triggerSource: source, triggerName: target.name, key, principal: target });
  }

  private insertRun(options: {
    botId: string; input: string; key: string; principal: Pick<Principal, "userId" | "appId">;
    conversationId?: string | null; groupId?: string | null; originMessageId?: string | null; originConnectionId?: string | null;
    parentRunId?: string | null; handoffBotId?: string | null; handoffText?: string | null;
    handoffInstruction?: string; artifactIds?: string[];
    triggerSource?: AutomationSource | null; triggerName?: string | null; messageKey?: string;
    attachments?: ArtifactReference[]; replyToMessageId?: string; replyOptions?: ReplyOptions;
  }): Run {
    const id = randomUUID();
    let originMessageId = options.originMessageId ?? null;
    if (!originMessageId && options.conversationId) {
      const author = this.access.getUser(options.principal.userId)!;
      originMessageId = this.conversations.insert({ conversationId: options.conversationId, authorKind: "user",
        authorId: author.id, authorName: author.name, text: options.input,
        key: options.messageKey, artifacts: options.attachments, source: options.triggerSource ?? "chat",
        replyToMessageId: options.replyToMessageId }).id;
      this.saveReplyOptions(originMessageId, options.replyOptions);
    }
    // A later opt-in cannot grant retroactive consent. This snapshot can
    // only disqualify a turn; the live policy is still checked at commit.
    const mode = options.groupId ? "group" : options.conversationId ? "private" : "explicit";
    const captureAllowed = !options.triggerSource && !options.parentRunId
      && this.captureAllowed(options.botId, options.principal.appId, mode);
    this.db.cached(`
      INSERT INTO runs (id, bot_id, conversation_id, input, state, request_key, owner_id, application_id,
        group_id, origin_message_id, parent_run_id, handoff_bot_id, handoff_text, origin_connection_id, handoff_instruction,
        trigger_source, trigger_name, capture_allowed, bot_profile_version)
      VALUES (?, ?, ?, ?, 'queued', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, (SELECT profile_version FROM bots WHERE id = ?))
    `).run(id, options.botId, options.conversationId ?? options.groupId ?? null, options.input, options.key, options.principal.userId,
      options.principal.appId, options.groupId ?? null, originMessageId, options.parentRunId ?? null,
      options.handoffBotId ?? null, options.handoffText ?? null, options.originConnectionId ?? null, options.handoffInstruction ?? null,
      options.triggerSource ?? null, options.triggerName ?? null, Number(captureAllowed), options.botId);
    if (options.artifactIds?.length) {
      const grant = this.db.cached("INSERT INTO run_artifact_inputs (run_id, artifact_id) VALUES (?, ?)");
      for (const artifactId of options.artifactIds) grant.run(id, artifactId);
    }
    this.addEvent(id, "queued");
    return this.getRun(id)!;
  }

  specialist(id: string) {
    return this.db.get<Pick<Subagent, "mode" | "role" | "name"> & { rootId: string; attempt: number }>(
      "SELECT root_id AS rootId, attempt, mode, role, name FROM subagent_tasks WHERE child_id = ?", id);
  }

  subagents(root: Pick<Run, "id" | "attempt">): Subagent[] {
    return this.db.all<Pick<Subagent, "id" | "name" | "role" | "mode">>(
      "SELECT child_id AS id, name, role, mode FROM subagent_tasks WHERE root_id = ? AND attempt = ? ORDER BY rowid",
      root.id, root.attempt ?? 0).map(task => {
      const child = this.runRecord(task.id)!;
      return { ...task, state: child.state, error: child.error,
        output: child.state === "succeeded" && this.authorized(child) ? child.output : null };
    });
  }

  applySubagent(root: ClaimedRun, callId: string, command: SubagentCommand, canSteer: (run: Run) => boolean) {
    return this.db.transaction(() => {
      const parent = this.runRecord(root.id);
      if (!parent || parent.state !== "running" || !parent.conversationId || parent.groupId || parent.triggerSource
        || !this.features.enabled("subagents") || !this.features.enabled("local-tools") || !this.authorized(parent)
        || !this.db.get("SELECT 1 FROM run_leases WHERE id = ? AND run_id = ?", root.leaseId, root.id)
        || !this.db.get("SELECT 1 FROM tool_calls WHERE id = ? AND run_id = ? AND status = 'executing'", callId, root.id)) {
        throw new Error("Specialist operation unavailable");
      }
      const finish = (value: unknown) => {
        if (!this.tools.finishCall(callId, "complete", JSON.stringify(value))) throw new Error("Specialist call closed");
        return { waiting: false };
      };
      const tasks = this.subagents(root);
      if (command.action === "list") return finish(tasks.map(({ output, ...item }) => item));
      const task = tasks.find(item => item.name === command.name);
      if (command.action === "start") {
        if (task) return finish({ error: "Name already in use", id: task.id, state: task.state });
        if (tasks.filter(item => !isTerminal(item.state)).length >= 2) return finish({ error: "Wait for an active specialist first." });
        if (!command.task.trim()) return finish({ error: "Provide a specialist assignment." });
        if (command.artifactIds.length) {
          const available = new Set([...this.tools.artifacts(root.id, true), ...this.authorizedInputArtifacts(root.id)]
            .map(({ id }) => id));
          if (new Set(command.artifactIds).size !== command.artifactIds.length || command.artifactIds.some(id => !available.has(id))) {
            return finish({ error: "Use distinct authorized inputs or files produced by this task." });
          }
        }
        const child = this.insertRun({ botId: root.botId, input: command.task, parentRunId: root.id, key: `subagent:${callId}`,
          principal: { userId: parent.ownerId, appId: parent.appId }, artifactIds: command.artifactIds });
        this.db.cached(`UPDATE runs SET (bot_profile_version, model) =
          (SELECT bot_profile_version, COALESCE(?, model) FROM runs WHERE id = ?) WHERE id = ?`)
          .run(command.model ? JSON.stringify(command.model) : null, root.id, child.id);
        this.db.cached(`INSERT INTO subagent_tasks(child_id,root_id,attempt,name,mode,role) VALUES (?,?,?,?,?,?)`)
          .run(child.id, root.id, root.attempt ?? 0, command.name, command.mode, command.role);
        return finish({ id: child.id, name: command.name, state: "queued" });
      }
      if (!task) return finish({ error: "Unknown specialist" });
      if (command.action === "wait") {
        this.db.cached("UPDATE subagent_tasks SET wait_call = ? WHERE child_id = ?").run(callId, task.id);
      }
      if (isTerminal(task.state)) return finish(task);
      if (command.action === "message") {
        const child = this.getRun(task.id)!;
        const result = this.steering.submit(child, child.attempt, callId, command.text, canSteer(child), true);
        return finish(typeof result === "string" ? { error: result } : result.receipt);
      }
      if (command.action === "interrupt") {
        const pause = this.tools.pause(task.id);
        this.stopSpecialist(task.id);
        finish({ id: task.id, state: "cancelled" });
        return { waiting: false, stopped: { id: task.id, pause } };
      }
      this.addEvent(root.id, "waiting_child");
      return { waiting: true };
    });
  }

  private stopSpecialist(id: string) {
    if (!this.db.cached("UPDATE runs SET state = 'interrupted', error = 'cancelled' WHERE id = ? AND state IN ('running','queued')").run(id).changes) return;
    this.interruptTools(id);
    this.clearRunOutput(id);
    this.addEvent(id, "cancelled");
  }

  private resolveSpecialistWait(id: string, steered = false) {
    const waiting = this.db.get<{ callId: string; rootId: string; attempt: number }>(
      `SELECT wait_call AS callId, root_id AS rootId, attempt FROM subagent_tasks s WHERE child_id = ? AND ${activeWait}`, id);
    if (!waiting) return;
    const parent = this.runRecord(waiting.rootId);
    if (!parent || isTerminal(parent.state) || (parent.attempt ?? 0) !== waiting.attempt) return;
    const task = this.subagents(parent).find(item => item.id === id);
    const content = steered ? { id, status: "Parent received a new instruction. Check the assignment before waiting again." } : task;
    if (this.tools.finishCall(waiting.callId, "complete", JSON.stringify(content))) this.addEvent(parent.id, "running");
  }

  hasOutstandingWork(): boolean {
    return this.tools.hasPauses() || !!this.db.get("SELECT 1 FROM runs WHERE state = 'queued' LIMIT 1");
  }

  queueState(): { queued: number; waitingUser: number; waitingChild: number; waitingComputer?: number } {
    const counts = this.db.all<{ projected: RunState; total: number }>(`
      SELECT ${projectedState} AS projected, COUNT(*) AS total FROM runs WHERE state IN ('queued', 'running') GROUP BY projected
    `);
    const states = new Map(counts.map(({ projected, total }) => [projected, total]));
    const waitingComputer = states.get("waiting_computer");
    return { queued: states.get("queued") ?? 0, waitingUser: states.get("waiting_user") ?? 0, waitingChild: states.get("waiting_child") ?? 0,
      ...(waitingComputer ? { waitingComputer } : {}) };
  }

  claim(workerId?: string, localOnly = false): ClaimedRun | undefined {
    if (!this.db.get("SELECT 1 FROM runs WHERE state IN ('queued', 'running') LIMIT 1")) return undefined;
    return this.db.transaction(() => {
      this.collectHostChildren();
      // With exactly one queued run, no running peers and no leases, there
      // cannot be an earlier speaker, active draft, host queue or paused predecessor.
      const sole = localOnly ? undefined : this.db.get<{ id: string }>(`
        SELECT id FROM runs WHERE state = 'queued'
          AND NOT EXISTS (SELECT 1 FROM runs WHERE state = 'queued' LIMIT 1 OFFSET 1)
          AND NOT EXISTS (SELECT 1 FROM runs WHERE state = 'running')
          AND NOT EXISTS (SELECT 1 FROM run_leases)
        LIMIT 1`);
      const resumable = localOnly || sole ? undefined : this.db.get<Run>(`
        SELECT ${runColumns} FROM runs WHERE state = 'running'
        AND EXISTS (SELECT 1 FROM tool_pauses p WHERE p.run_id = runs.id AND (p.desktop_retry_at IS NULL OR p.desktop_retry_at <= ?))
        AND NOT ${pendingUserAction} AND NOT ${pendingSpecialist} AND NOT ${pendingPeer} AND NOT EXISTS (SELECT 1 FROM host_tool_waits w WHERE ${pendingHostWait}) AND NOT ${isLeased}
        ORDER BY rowid LIMIT 1
      `, Date.now());
      const run = sole ? this.getRun(sole.id) : resumable ?? this.db.get<Run>(`
        SELECT ${runColumns} FROM runs WHERE state = 'queued' AND NOT ${awaitingTeam} AND NOT ${isLeased}
        ${localOnly ? "AND bot_id IN (SELECT id FROM bots WHERE harness_id IS NOT NULL)" : ""}
        AND NOT EXISTS (
          SELECT 1 FROM host_executions h JOIN runs earlier
            ON earlier.application_id IS runs.application_id AND earlier.owner_id = runs.owner_id
          JOIN host_executions prev ON prev.run_id = earlier.id
          WHERE h.run_id = runs.id AND earlier.id <> runs.id AND earlier.state IN ('queued', 'running')
            AND json_extract(h.request, '$.queueId') = json_extract(prev.request, '$.queueId')
            AND (earlier.state = 'running' OR (earlier.state = 'queued'
              AND (earlier.queue_order, earlier.rowid) < (runs.queue_order, runs.rowid)))
        )
        AND (group_id IS NULL OR parent_run_id IS NOT NULL OR
          (runs.request_key GLOB 'group:*' AND EXISTS (
            SELECT 1 FROM messages origin WHERE origin.id = runs.origin_message_id AND origin.group_route IS NULL
          )) OR NOT EXISTS (
          SELECT 1 FROM runs speaker WHERE speaker.conversation_id = runs.conversation_id
          AND speaker.origin_message_id = runs.origin_message_id AND speaker.rowid < runs.rowid
          AND speaker.parent_run_id IS NULL AND speaker.state IN ('queued', 'running')
        )) AND NOT EXISTS (
          SELECT 1 FROM runs prior WHERE prior.bot_id = runs.bot_id
          AND prior.conversation_id = runs.conversation_id
          AND ((prior.state = 'queued' AND (prior.queue_order, prior.rowid) < (runs.queue_order, runs.rowid))
            OR (prior.state = 'running' AND NOT EXISTS (SELECT 1 FROM runs child WHERE child.parent_run_id = prior.id AND child.group_id IS NOT NULL)
              AND NOT ${parkedHomeQuestion}
              ${this.features.privateSpecialists ? `AND NOT ${parkedPrivateSender}` : ""})
            OR EXISTS (SELECT 1 FROM run_leases lease WHERE lease.run_id = prior.id))
        ) ORDER BY queue_order, rowid LIMIT 1
      `);
      if (!run) return undefined;
      if (workerId && this.botHarness(run.botId)) workerId = undefined;
      const leaseId = randomUUID();
      this.db.cached("INSERT INTO run_leases (run_id, id, acquired_at, worker_id, undispatched) VALUES (?, ?, ?, ?, ?)")
        .run(run.id, leaseId, new Date().toISOString(), workerId ?? null, Number(!resumable));
      this.db.cached(`INSERT INTO run_attempt_executions (run_id, attempt, execution_id, worker_id) VALUES (?, ?, ?, ?)
        ON CONFLICT (run_id, attempt) DO UPDATE SET execution_id = excluded.execution_id, worker_id = excluded.worker_id`)
        .run(run.id, run.attempt ?? 0, leaseId, workerId ?? null);
      if (!resumable) {
        this.db.cached("UPDATE runs SET state = 'running' WHERE id = ?").run(run.id);
        this.addEvent(run.id, "running");
      }
      return { ...run, state: "running", leaseId, workerId,
        ...(run.state === "waiting_computer" ? { resumingComputerWait: true } : {}) };
    });
  }

  releaseRunLease(run: ClaimedRun): void {
    this.db.cached("DELETE FROM run_leases WHERE run_id = ? AND id = ?").run(run.id, run.leaseId);
  }

  waitForComputer(run: ClaimedRun, retryAt: number): void {
    this.db.transaction(() => {
      const previous = this.db.get<{ retryAt: number | null }>("SELECT desktop_retry_at AS retryAt FROM tool_pauses WHERE run_id = ?", run.id);
      const changed = this.db.cached(`UPDATE tool_pauses SET desktop_retry_at = ? WHERE run_id = ?
        AND EXISTS (SELECT 1 FROM run_leases WHERE run_id = tool_pauses.run_id AND id = ?)`).run(retryAt, run.id, run.leaseId).changes;
      if (changed && previous?.retryAt === null) this.addEvent(run.id, "waiting_computer");
    });
  }

  resumeFromComputerWait(run: ClaimedRun): void {
    this.db.transaction(() => {
      const changed = this.db.cached(`UPDATE tool_pauses SET desktop_retry_at = NULL WHERE run_id = ? AND desktop_retry_at IS NOT NULL
        AND EXISTS (SELECT 1 FROM run_leases WHERE run_id = tool_pauses.run_id AND id = ?)`).run(run.id, run.leaseId).changes;
      if (changed) this.addEvent(run.id, "running");
    });
  }

  nextComputerRetry(): number | null {
    return this.db.get<{ at: number | null }>(`SELECT MIN(desktop_retry_at) AS at FROM tool_pauses
      WHERE NOT EXISTS (SELECT 1 FROM run_leases WHERE run_id = tool_pauses.run_id)`)!.at;
  }

  beginRunDispatch(run: ClaimedRun): void {
    const begun = this.db.cached(`
      UPDATE run_leases SET undispatched = 0 WHERE id = ? AND run_id = ? AND undispatched = 1
        AND EXISTS (SELECT 1 FROM runs WHERE id = run_leases.run_id AND state = 'running')
    `).run(run.leaseId, run.id);
    if (!begun.changes) throw new Error("Run dispatch no longer owns an unstarted lease");
  }

  requeueUnstarted(run: ClaimedRun): void {
    this.db.transaction(() => this.requeueClaim(run.id, run.leaseId));
  }

  private requeueClaim(runId: string, leaseId: string): void {
    const update = this.db.cached(`UPDATE runs SET state = 'queued' WHERE id = ? AND state = 'running'
      AND EXISTS (SELECT 1 FROM run_leases WHERE run_id = runs.id AND id = ?)`);
    if (!update.run(runId, leaseId).changes) return;
    this.db.cached("DELETE FROM agent_requests WHERE run_id = ? AND context_execution_id = ?").run(runId, leaseId);
    this.db.cached("DELETE FROM context_snapshots WHERE run_id = ? AND execution_id = ?").run(runId, leaseId);
    this.addEvent(runId, "queued", true);
  }

  startToolPause(runId: string, continuation: string, calls: PreparedCall[], expiresAt: number,
                 workerId?: string, nativeExecutionId?: string): void {
    this.db.transaction(() => this.writeToolPause(runId, continuation, calls, expiresAt, workerId, nativeExecutionId));
  }

  private writeToolPause(runId: string, continuation: string, calls: PreparedCall[], expiresAt: number,
                         workerId?: string, nativeExecutionId?: string): void {
    if (this.tools.pause(runId)) this.tools.clearPause(runId);
    const actions = this.tools.createPause(runId, continuation, calls, expiresAt, workerId, nativeExecutionId);
    for (const action of actions) this.actions.open(action, expiresAt);
    if (actions.length) this.addEvent(runId, "waiting_user");
    for (const { id } of actions) this.addDetailEvent(runId, "action.required", id);
  }

  // Same lifetime as managed scratch. A revoked workspace must not reappear after re-enabling.
  private workspaceGenerations = new Map<string, string>();

  toolContext(runId: string, callId: string, signal: AbortSignal): ToolContext | undefined {
    const scope = this.toolScope(runId);
    return scope && { ...scope, callId, signal, workspaceGeneration: this.workspaceGenerations.get(scope.botId) };
  }

  private waitingPeer(id: string) {
    return this.db.get(`SELECT 1 FROM runs WHERE id = ? AND ${pendingPeer}`, id);
  }

  private waitingSpecialist(id: string) {
    return this.db.get<{ id: string }>(`SELECT child_id AS id FROM subagent_tasks s WHERE root_id = ? AND ${activeWait}`, id);
  }

  toolScope(runId: string, includeQueued = false): ToolScope | undefined {
    const run = this.runRecord(runId);
    const hosted = this.hostExecutionRequest(runId);
    if (!run || (!openForSteering(run.state) && !(includeQueued && run.state === "queued")
      && !(run.state === "waiting_child" && (hosted || this.waitingSpecialist(run.id) || this.waitingPeer(run.id)))) || !this.authorized(run)) return undefined;
    const explicitSkill = run.conversationId && !run.triggerSource && !hosted
      ? /^\/([a-z0-9][a-z0-9-]{0,63})(?:\s|$)/.exec(run.input)?.[1] : undefined;
    return { ...(explicitSkill && { explicitSkill }), runId, botId: run.botId, userId: run.ownerId, appId: run.appId, groupId: run.groupId,
      conversationId: run.conversationId, triggerSource: run.triggerSource,
      ...(hosted && { hostExecution: { externalId: hosted.externalId, contextRevision: hosted.context.revision,
        ...(hosted.toolCatalog && { toolCatalog: hosted.toolCatalog }) } }) };
  }

  settleReview(action: ActionRequest, decision: "approve" | "deny", valid: () => boolean) {
    return this.db.transaction(() => {
      const current = this.actions.get(action.id);
      if (!current || current.status !== "pending") return "superseded";
      if (Date.parse(current.expiresAt) <= Date.now() || !this.canExecute(action.runId)) return "cancelled";
      if (!valid()) return "stale-context";
      return this.writeActionResolution(current, { decision }) ? decision : "superseded";
    });
  }

  resolveAction(action: ActionRequest, resolution: ActionResolution, actor?: { id: string; image?: string }): ActionRequest {
    return this.db.transaction(() => {
      const changed = this.writeActionResolution(action, resolution, actor?.id);
      const resolved = this.actions.get(action.id)!;
      if (changed && actor?.image && resolved.status === "answered") this.tools.rememberImage(action.id, actor.image);
      return resolved;
    });
  }

  resolveBotProposal(
    action: ActionRequest,
    input: { name: string; instructions: string; enabledTools: readonly string[]; personalCapture?: boolean },
    actorId: string,
  ): { action: ActionRequest; bot: Bot } | undefined {
    return this.db.transaction(() => {
      if (this.actions.get(action.id)?.status !== "pending") return undefined;
      const bot = this.insertBot(input.name, input.instructions, actorId, null, input.enabledTools, input.personalCapture);
      const text = JSON.stringify({
        status: "created",
        bot: {
          id: bot.id,
          name: bot.name,
          instructions: bot.instructions,
          enabledTools: [...new Set(input.enabledTools)],
          ...(input.personalCapture === undefined ? {} : { personalCapture: input.personalCapture }),
        },
      });
      if (!this.writeActionResolution(action, { decision: "answer", text }, actorId)) {
        throw new Error("The action is no longer pending");
      }
      return { action: this.actions.get(action.id)!, bot };
    });
  }

  private writeActionResolution(action: ActionRequest, resolution: ActionResolution, actorId?: string): boolean {
    if (!this.actions.resolve(action.id, resolution, actorId)) return false;
    if (!this.tools.answerCall(action.id, resolution)) throw new Error("The tool call is no longer pending");
    this.addDetailEvent(action.runId, "action.resolved", action.id);
    if (this.getRun(action.runId)?.state === "running") this.addEvent(action.runId, "running");
    return true;
  }

  hasComputerHandback(computerId: string, digest: Buffer, holder: string, now: number): boolean {
    return !!this.db.cached(`SELECT 1 FROM computer_handback_receipts
      WHERE computer_id = ? AND lease_digest = ? AND holder = ? AND expires_at > ?`).get(computerId, digest, holder, now);
  }

  completeComputerHandback(computerId: string, digest: Buffer, holder: string, now: number,
                           handback?: ComputerHandbackAction): boolean {
    const changed = this.db.transaction(() => {
      const answered = !!handback && this.writeActionResolution(handback.action,
        { decision: "answer", text: handback.text }, handback.userId);
      if (answered && handback?.image) this.tools.rememberImage(handback.action.id, handback.image);
      this.db.cached("DELETE FROM computer_handback_receipts WHERE expires_at <= ?").run(now);
      this.db.cached(`INSERT INTO computer_handback_receipts (computer_id, lease_digest, holder, expires_at)
        VALUES (?, ?, ?, ?)`).run(computerId, digest, holder, now + computerHandbackReceiptMs);
      return answered;
    });
    return changed;
  }

  expireToolPauses(now: number): ToolPause[] {
    return this.db.transaction(() => {
      const expired = this.tools.expired(now);
      const discarded: ToolPause[] = [];
      for (const pause of expired) {
        const run = this.getRun(pause.runId);
        if (run && this.preserveExpiredApproval(run, pause)) continue;
        if (run) this.settle(run, "interrupted", null, "action_expired");
        discarded.push(pause);
      }
      return discarded;
    });
  }

  /**
   * An expired write approval whose saved tool calls can still resume keeps its pause and pending calls,
   * so the user can request approval again for the exact saved call. The action is still marked expired.
   */
  private preserveExpiredApproval(run: Run, pause: ToolPause): boolean {
    if (!this.resumableApprovalPause(run, pause)) return false;
    const changed = this.db.cached(`UPDATE runs SET state = 'interrupted', output = NULL, error = 'action_expired'
      WHERE id = ? AND state = 'running'`).run(run.id).changes;
    if (!changed) return false;
    for (const id of this.actions.expire(run.id)) this.addDetailEvent(run.id, "action.expired", id);
    this.clearRunOutput(run.id);
    this.addEvent(run.id, "interrupted");
    if (run.parentRunId && this.db.cached(`UPDATE runs SET state = 'interrupted', output = NULL, error = 'action_expired'
      WHERE id = ? AND state = 'running'`).run(run.parentRunId).changes) this.addEvent(run.parentRunId, "interrupted");
    return true;
  }

  /** A pause is a resumable write approval when every pending call is a plain approval and the continuation can resume. */
  private resumableApprovalPause(run: Run, pause: ToolPause): boolean {
    if (this.botHarness(run.botId)) return false;
    const pending = this.tools.calls(pause).filter(call => call.status === "pending");
    if (!pending.length) return false;
    for (const call of pending) {
      const action = this.actions.get(call.id);
      if (!action || action.kind !== "approval" || call.hostWait || call.name === "computer_request_takeover") return false;
      if (action.status !== "pending" && action.status !== "expired") return false;
    }
    if (pause.nativeExecutionId && !this.hasNativePause(run, pause.nativeExecutionId)) return false;
    return true;
  }

  private expiredApprovalActions(runId: string): ActionRequest[] {
    return this.db.all<{ id: string }>(`SELECT a.id FROM action_requests a JOIN tool_calls c ON c.id = a.id
      WHERE c.run_id = ? AND a.status = 'expired' AND a.kind = 'approval'
      AND c.attempt = (SELECT execution_attempt FROM runs WHERE id = c.run_id) ORDER BY a.rowid`, runId)
      .flatMap(({ id }) => this.actions.get(id) ?? []);
  }

  /** Expired write approvals of an interrupted action_expired run, with the saved payload and whether re-approval can resume it. */
  expiredApproval(runId: string, principal: Principal): ExpiredApprovalSummary | undefined {
    const run = this.visibleRun(runId, principal);
    if (!run || !this.canManageRun(runId, principal.userId)) return undefined;
    const record = this.runRecord(runId);
    const expired = record?.state === "interrupted" && record.error === "action_expired" ? this.expiredApprovalActions(runId) : [];
    const pause = this.tools.pause(runId);
    const exec = this.executionRecord(runId);
    const parent = record?.parentRunId ? this.runRecord(record.parentRunId) : undefined;
    const parentOk = !record?.parentRunId || (!!parent && (parent.state === "running"
      || (parent.state === "interrupted" && parent.error === "action_expired")));
    const canResolveAll = expired.every(action =>
      (action.toolName !== "computer_browser_fill_secret" || (principal.appId === null && this.ownsBot(action.botId, principal.userId)))
      && !!pause && this.tools.calls(pause).some(call => call.id === action.id && call.status === "pending"));
    const canRequestApproval = !!expired.length && this.access.isHuman(principal.userId)
      && !!pause && !!record && !!exec && !this.blockedExecution(exec) && this.authorized(exec)
      && parentOk && this.resumableApprovalPause(record, pause) && canResolveAll;
    return { runId, actions: expired, canRequestApproval };
  }

  /** Reopen the expired approval(s) as pending. Never approves or executes the saved write. */
  requestApprovalAgain(runId: string, principal: Principal): Run | "unavailable" | undefined {
    return this.db.transaction(() => {
      if (!this.access.isHuman(principal.userId)) return undefined;
      const summary = this.expiredApproval(runId, principal);
      if (!summary) return undefined;
      if (!summary.canRequestApproval) return "unavailable" as const;
      const record = this.runRecord(runId)!;
      const expiresAt = Date.now() + 20 * 60_000;
      for (const action of summary.actions) {
        this.db.cached(`UPDATE action_requests SET status = 'pending', expires_at = ?, resolution = NULL, resolved_by = NULL, resolved_at = NULL
          WHERE id = ? AND status = 'expired'`).run(expiresAt, action.id);
      }
      this.db.cached("UPDATE tool_pauses SET expires_at = ? WHERE run_id = ?").run(expiresAt, runId);
      this.db.cached("UPDATE runs SET state = 'running', error = NULL WHERE id = ? AND state = 'interrupted' AND error = 'action_expired'").run(runId);
      if (record.parentRunId && this.db.cached(`UPDATE runs SET state = 'running', error = NULL
        WHERE id = ? AND state = 'interrupted' AND error = 'action_expired'`).run(record.parentRunId).changes) {
        this.addEvent(record.parentRunId, "waiting_child");
      }
      this.addEvent(runId, "waiting_user");
      for (const action of summary.actions) {
        this.addDetailEvent(runId, "action.required", action.id);
      }
      return this.getRun(runId)!;
    });
  }

  /** After a restart or worker replacement, continuations of preserved expired approvals are gone; drop those pauses. */
  discardLostExpiredApprovals(workerId?: string): void {
    this.db.transaction(() => this.discardLostExpiredApprovalsInTx(workerId));
  }

  private discardLostExpiredApprovalsInTx(workerId?: string): void {
    const rows = workerId === undefined
      ? this.db.all<ToolPause>(`SELECT p.run_id AS runId, p.continuation, p.expires_at AS expiresAt, p.worker_id AS workerId,
          p.native_execution_id AS nativeExecutionId FROM tool_pauses p JOIN runs r ON r.id = p.run_id
          WHERE r.state = 'interrupted' AND r.error = 'action_expired'`)
      : this.db.all<ToolPause>(`SELECT p.run_id AS runId, p.continuation, p.expires_at AS expiresAt, p.worker_id AS workerId,
          p.native_execution_id AS nativeExecutionId FROM tool_pauses p JOIN runs r ON r.id = p.run_id
          WHERE r.state = 'interrupted' AND r.error = 'action_expired'
          AND p.worker_id IS NOT NULL AND p.worker_id <> ?
          AND NOT EXISTS (SELECT 1 FROM run_leases WHERE run_leases.run_id = p.run_id)`, workerId);
    for (const pause of rows) {
      const run = this.getRun(pause.runId);
      if (run && pause.nativeExecutionId && this.hasNativePause(run, pause.nativeExecutionId)) continue;
      this.interruptTools(pause.runId);
    }
  }

  interruptLostContinuations(workerId: string): string[] {
    return this.db.transaction(() => {
      const lost = this.tools.lostContinuations(workerId);
      for (const { runId } of lost) {
        const run = this.getRun(runId);
        if (run) this.settle(run, "interrupted", null, "continuation_unavailable");
      }
      this.discardLostExpiredApprovalsInTx(workerId);
      return lost.map(({ runId }) => runId);
    });
  }

  recordHarnessPhase(run: ClaimedRun, phase: HarnessPhase): void {
    this.db.transaction(() => {
      const row = this.db.cached(`INSERT INTO run_execution_events(run_id, attempt, at, detail)
        SELECT r.id, r.execution_attempt, ?, ? FROM runs r JOIN run_leases l ON l.run_id = r.id
        WHERE r.id = ? AND r.state = 'running' AND r.execution_attempt = ? AND l.id = ?`)
        .run(new Date().toISOString(), JSON.stringify({ type: "harness.phase", phase }), run.id, run.attempt ?? 0, run.leaseId);
      if (row.changes) this.db.eventChanged(`run:${run.id}`);
    });
  }

  recordWorkerReconnect(runId: string, executionId: string, start: number, end: number): void {
    this.db.cached("INSERT OR IGNORE INTO step_timing VALUES (?, 'worker_reconnect', ?, ?, ?)").run(runId, executionId, start, end);
  }

  finishTool(id: string, status: "complete" | "failed" | "unknown", content: string, artifact?: SavedArtifact,
             image?: string, memoryReferences?: readonly { id: string; version: number; text: string }[]): void {
    this.db.transaction(() => {
      const finished = this.tools.finishCall(id, status, content);
      if (finished && artifact) this.tools.registerArtifact(artifact, artifact.sha256);
      if (finished && image) this.tools.rememberImage(id, image);
      if (finished && memoryReferences?.length) {
        this.db.cached("UPDATE tool_calls SET memory_refs = ? WHERE id = ?").run(JSON.stringify(memoryReferences), id);
      }
    });
  }

  publishArtifact(id: string, principal: Principal): Artifact | "pending" | undefined {
    return this.db.transaction(() => {
      const artifact = this.tools.artifact(id);
      if (!artifact?.groupId || !artifact.runId || !this.features.enabled("group-chat")
        || !this.deliveryOwner(artifact.runId, principal)) return undefined;
      if (artifact.published) return artifact;
      const delivery = this.deliveries.prepare(artifact.runId, artifact.groupId, artifact.id);
      const result = this.deliverArtifact(delivery, artifact, principal.userId);
      return result.status === "published" ? this.tools.artifact(id)! : "pending";
    });
  }

  listResultDeliveries(runId: string, principal: Principal): ResultDelivery[] | undefined {
    return this.deliveryOwner(runId, principal) ? this.deliveries.list(runId) : undefined;
  }

  retryResultDelivery(runId: string, id: string, principal: Principal, hasContent: (artifact: Artifact) => boolean):
  ResultDelivery | "unavailable" | "artifact_content_unavailable" | undefined {
    return this.db.transaction(() => {
      if (!this.deliveryOwner(runId, principal)) return undefined;
      const run = this.runRecord(runId);
      const delivery = this.deliveries.get(runId, id);
      if (!delivery || delivery.groupId !== run?.groupId) return undefined;
      if (delivery.status === "published") return delivery;
      if (!this.features.enabled("group-chat")) return "unavailable";
      if (delivery.artifactId) {
        const artifact = this.tools.artifact(delivery.artifactId);
        if (!artifact || artifact.groupId !== delivery.groupId || artifact.runId !== runId) return "unavailable";
        if (!hasContent(artifact)) return "artifact_content_unavailable";
        return this.deliverArtifact(delivery, artifact, principal.userId);
      }
      const text = this.tools.delegationPublicReply(run.id) ?? (run.state === "succeeded" ? run.output : null);
      if (!text || !this.authorized(run) || this.unconfirmedReply(run)) return "unavailable";
      const result = this.deliverReply(delivery, this.publicTeamText(run, text));
      if (result.status === "published" && !run.childRunId) this.inviteSpeakers(run, text);
      return result;
    });
  }

  private deliveryOwner(runId: string, principal: Principal): boolean {
    const run = this.visibleRun(runId, principal);
    return !!run && this.isRunOwner(runId, principal.userId)
      && this.access.canUse(principal, run.groupId ? "groups" : "bots");
  }

  private deliverArtifact(delivery: ResultDelivery, artifact: Artifact, userId: string): ResultDelivery {
    const reference = artifactReference(artifact);
    const started = performance.now();
    const result = this.deliveries.attempt(delivery, { kind: "artifact", artifact: reference }, () => {
      if (!this.tools.publishArtifact(artifact.id)) throw new Error("Artifact was already published");
      const author = this.access.getUser(userId)!;
      this.addDetailEvent(delivery.runId, "artifact.published", artifact.id);
      this.groups.addEvent(delivery.groupId, {
        type: "group.artifact.published", artifact: { ...artifact, published: true },
      }, new Date().toISOString());
      return this.groups.insert(delivery.groupId, "user", author.id, author.name, "", [], null, null, "artifact", [reference]).id;
    });
    this.traceDelivery(delivery, result, started);
    return result;
  }

  private deliverReply(delivery: ResultDelivery, text: string): ResultDelivery {
    const started = performance.now();
    const result = this.deliveries.attempt(delivery, { kind: "message", text }, () => {
      const bot = this.runBot(delivery.runId);
      if (!bot) throw new Error("Bot profile for this delivery is unavailable");
      const origin = this.messageForRun(delivery.groupId, delivery.runId);
      return this.groups.insert(delivery.groupId, "bot", bot.id, bot.name, text, [], null, delivery.runId, "chat", [], origin?.id).id;
    });
    this.traceDelivery(delivery, result, started);
    return result;
  }

  private traceDelivery(previous: ResultDelivery, current: ResultDelivery, started: number): void {
    if (current.attempts === previous.attempts) return;
    const { runId, id, artifactId, attempts, messageId, status } = current;
    const at = new Date().toISOString();
    const delivery = { id, artifactId, status };
    this.db.cached("INSERT INTO events (run_id, state, at, kind, payload) VALUES (?, '', ?, 'run.delivery_changed', ?)")
      .run(runId, at, JSON.stringify(delivery));
    this.runEventChanged(runId, current.groupId);
    this.groups.addEvent(current.groupId, { type: "group.run.delivery_changed", runId, delivery }, at);
    this.recordRunDiagnostic(runId, { event: "run.delivery", deliveryId: id, deliveryAttempt: attempts, artifactId, messageId, status,
      elapsedMs: Math.round(performance.now() - started), ...(status === "pending" ? { error: "result_delivery_pending" } : {}) });
  }

  isRunOwner(runId: string, userId: string): boolean {
    return !!this.db.get("SELECT 1 FROM runs WHERE id = ? AND owner_id = ?", runId, userId);
  }

  canManageRun(runId: string, userId: string): boolean {
    return !!this.db.get(`SELECT 1 FROM runs WHERE id = ? AND ${subjectManages("runs.owner_id")}`, runId, userId, userId);
  }

  recordHumanDesktopInput(runId: string): void {
    this.db.cached("UPDATE runs SET desktop_input_started = 1 WHERE id = ? AND desktop_input_started = 0").run(runId);
  }

  canExecute(id: string): boolean {
    const run = this.executionRecord(id);
    return !!run && !isTerminal(run.state) && !this.blockedExecution(run) && this.authorized(run);
  }

  disabledRunFeature(id: string) {
    const run = this.executionRecord(id);
    return run && this.blockedExecution(run);
  }

  private blockedExecution(run: ExecutionCheckRecord) {
    if (!run.conversationId && this.specialist(run.id)) {
      return !this.features.enabled("subagents") || !this.features.enabled("local-tools") ? "subagents" : undefined;
    }
    if (run.originConnectionId && !this.features.enabled("app-connections")) return "app-connections";
    return this.features.destination(run.groupId, run.handoffBotId ?? (run.parentRunId || run.roomReply ? run.botId : null));
  }

  disableApplication(appId: string): { runId: string; pause?: ToolPause }[] | undefined {
    return this.db.transaction(() => {
      if (!this.access.disableApplication(appId)) return undefined;
      return this.stopRevokedRuns("application_id", appId);
    });
  }

  removeWorkspaceMember(workspaceId: string, userId: string): { runId: string; pause?: ToolPause }[] | undefined {
    return this.db.transaction(() => {
      if (!this.workspaces.removeMember(workspaceId, userId)) return undefined;
      return this.stopRevokedRuns("owner_id", userId);
    });
  }

  removeGroupMember(groupId: string, kind: MemberKind, memberId: string): { runId: string; pause?: ToolPause }[] | undefined {
    return this.db.transaction(() => {
      if (!this.groups.removeMember(groupId, kind, memberId)) return undefined;
      const jobs = kind === "user"
        ? this.db.all<Run>(`SELECT ${runColumns} FROM runs WHERE group_id = ? AND owner_id = ?
          AND state IN ('queued', 'running') AND NOT ${hasHandoffChild} ORDER BY rowid`, groupId, memberId)
        : this.db.all<Run>(`SELECT ${runColumns} FROM runs WHERE group_id = ?
          AND state IN ('queued', 'running') AND NOT ${hasHandoffChild}
          AND (bot_id = ? OR handoff_bot_id = ? OR EXISTS (
            SELECT 1 FROM runs parent WHERE parent.id = runs.parent_run_id AND parent.bot_id = ?
          )) ORDER BY rowid`, groupId, memberId, memberId, memberId);
      const drafts = this.db.all<{ id: string }>(`
        SELECT draft.id FROM group_team_tasks team JOIN runs draft ON draft.id = team.draft_id
          JOIN runs coordinator ON coordinator.id = team.coordinator_id
        WHERE draft.state IN ('queued', 'running') AND coordinator.group_id = ?
          AND ((? = 'user' AND coordinator.owner_id = ?)
            OR (? = 'bot' AND (coordinator.bot_id = ? OR draft.bot_id = ?)))`,
        groupId, kind, memberId, kind, memberId, memberId).map(({ id }) => this.getRun(id)!);
      return this.settleRevokedRuns([...drafts, ...jobs]);
    });
  }

  private stopRevokedRuns(column: "owner_id" | "application_id", id: string) {
    const jobs = this.db.all<Run>(`
      SELECT ${runColumns} FROM runs WHERE ${column} = ? AND state IN ('queued', 'running')
      ORDER BY parent_run_id IS NULL, rowid
    `, id);
    return this.settleRevokedRuns(jobs);
  }

  revokeBotShare(botId: string, shareId: string): { runId: string; pause?: ToolPause }[] | undefined {
    return this.db.transaction(() => {
      const share = this.workspaces.revokeBotShare(botId, shareId);
      if (!share) return undefined;
      const jobs = this.db.all<Run>(`SELECT ${runColumns} FROM runs WHERE bot_id = ? AND application_id = ? AND owner_id = ?
        AND group_id IS NULL AND state IN ('queued', 'running') AND NOT EXISTS (
          SELECT 1 FROM bots WHERE id = runs.bot_id AND owner_id = runs.owner_id
        ) ORDER BY rowid`, botId, share.applicationId, share.userId);
      return this.settleRevokedRuns(jobs);
    });
  }

  setBotTool(botId: string, name: string, enabled: boolean): { runId: string; pause?: ToolPause }[] {
    return this.db.transaction(() => {
      if (workspaceModes.some(mode => mode === name)) {
        const previous = workspaceMode(this.tools.enabled(botId), !!this.botHarness(botId));
        const next = enabled ? name : "workspace_chat";
        if ((!enabled && previous !== name) || next === previous) return [];
        for (const mode of workspaceModes) this.tools.setEnabled(botId, mode, mode === next);
        this.workspaceGenerations.set(botId, randomUUID());
        this.db.prepare("DELETE FROM harness_sessions WHERE run_id IN (SELECT id FROM runs WHERE bot_id = ?)").run(botId);
        return this.settleRevokedRuns(this.db.all<Run>(`
          SELECT ${runColumns} FROM runs WHERE bot_id = ? AND state = 'running' AND NOT ${hasHandoffChild}
        `, botId));
      }
      this.tools.setEnabled(botId, name, enabled);
      if (enabled) return [];
      const jobs = this.db.all<Run>(`
        SELECT ${runColumns} FROM runs WHERE bot_id = ? AND state = 'running' AND NOT ${hasHandoffChild}
        AND EXISTS (
          SELECT 1 FROM tool_calls c WHERE c.run_id = runs.id AND c.attempt = runs.execution_attempt
            AND (c.name = ? OR (? AND c.binding IS NOT NULL)) AND c.status IN ('pending', 'ready', 'executing')
        ) ORDER BY rowid
      `, botId, name, Number(name === "harness_connectors" && !!this.botHarness(botId)));
      return this.settleRevokedRuns(jobs);
    });
  }

  revokeConnection(connectionId: string): { runId: string; pause?: ToolPause }[] {
    return this.db.transaction(() => {
      this.connections.revoke(connectionId);
      return this.stopConnectorRuns(connectionId, null);
    });
  }

  removeConnectionGrant(connectionId: string, grantId: string): { runId: string; pause?: ToolPause }[] | undefined {
    return this.db.transaction(() => {
      if (!this.connections.removeGrant(connectionId, grantId)) return undefined;
      return this.stopConnectorRuns(connectionId, grantId);
    });
  }

  private stopConnectorRuns(connectionId: string, grantId: string | null) {
    const jobs = this.db.all<Run>(`SELECT ${runColumns} FROM runs
      WHERE state IN ('queued', 'running') AND NOT ${hasHandoffChild} AND (
        (? IS NULL AND origin_connection_id = ?) OR EXISTS (
          SELECT 1 FROM tool_calls call LEFT JOIN connector_grants grant ON grant.id = call.binding
          WHERE call.run_id = runs.id AND call.attempt = runs.execution_attempt
            AND call.status IN ('pending', 'ready', 'executing')
            AND ((grant.connection_id = ? AND (? IS NULL OR grant.id = ?))
              OR (? IS NULL AND call.binding = 'connected:' || ?))
        )
      ) ORDER BY rowid`, grantId, connectionId, connectionId, grantId, grantId, grantId, connectionId);
    return this.settleRevokedRuns(jobs);
  }

  private settleRevokedRuns(jobs: Run[]) {
    return jobs.map((run) => {
      const pause = this.tools.pause(run.id);
      const uncertain = this.tools.hasExecutingCalls(run.id);
      this.settle(run, uncertain ? "interrupted" : "failed", null,
        uncertain ? "tool_outcome_unknown" : "execution_authorization_revoked", true);
      return { runId: run.id, pause };
    });
  }

  cancelRun(run: Run, expectedAttempt?: number, onlyIfQueued = false): { run: Run; stopped: { runId: string; pause?: ToolPause }[] } | "attempt_changed" {
    return this.db.transaction(() => this.cancelRunInTransaction(run, expectedAttempt, onlyIfQueued));
  }

  private cancelRunInTransaction(run: Run, expectedAttempt?: number, onlyIfQueued = false) {
    const stopped: { runId: string; pause?: ToolPause }[] = [];
    const current = this.getRun(run.id)!;
    if (expectedAttempt !== undefined && expectedAttempt !== (current.attempt ?? 0)) return "attempt_changed";
    if (isTerminal(current.state) || (onlyIfQueued && current.state !== "queued")) return { run: current, stopped };
    const coordinator = this.groupTeam.task(current.id)?.coordinatorId;
    const root = this.getRun(coordinator ?? current.parentRunId ?? current.id)!;
    const ids = [...this.groupTeam.draftIds(root.id), ...this.subagents(root).map(task => task.id), root.id, ...(root.childRunId ? [root.childRunId] : [])];
    if (this.waitingPeer(root.id)) {
      const peer = this.db.get<{ id: string }>("SELECT id FROM runs WHERE parent_run_id = ? AND group_id IS NULL AND conversation_id IS NOT NULL", root.id);
      if (peer) ids.push(peer.id);
    }
    const descendants = this.db.all<{ id: string }>(`
      WITH RECURSIVE descendants(id) AS (
        SELECT child_run_id FROM host_tool_waits WHERE run_id = ? AND child_run_id IS NOT NULL AND cancelled = 0
        UNION
        SELECT w.child_run_id FROM host_tool_waits w JOIN descendants d ON w.run_id = d.id
        WHERE w.child_run_id IS NOT NULL AND w.cancelled = 0
      ) SELECT id FROM descendants
    `, current.id);
    ids.push(...descendants.map(({ id }) => id));
    const uncertain = ids.some((id) => this.tools.hasUnconfirmedSideEffects(id));
    const error = uncertain ? "tool_outcome_unknown" : "cancelled";
    const abort = this.db.cached(`
      UPDATE runs SET state = 'interrupted', error = ? WHERE id = ? AND state IN ('queued', 'running')
    `);
    for (const id of ids) {
      if (!abort.run(error, id).changes) continue;
      const pause = this.tools.pause(id);
      this.interruptTools(id);
      this.clearRunOutput(id);
      this.addEvent(id, uncertain ? "interrupted" : "cancelled");
      stopped.push({ runId: id, pause });
    }
    return { run: this.getRun(current.id)!, stopped };
  }

  authorizedInputArtifacts(id: string): Artifact[] {
    const run = this.runRecord(id);
    return run ? this.filterInputArtifacts(run, this.tools.inputArtifacts(id)) : [];
  }

  // Owner approvals do not publish files to a group. Only the same managed
  // Home can reopen its own approved output, by name, after public reply
  // delivery. Never attach it to the new turn or offer it to a teammate.
  private namedHomeFiles(run: RunRecord): Artifact[] {
    if (!run.groupId || !run.originMessageId || run.parentRunId || run.triggerSource || run.originConnectionId
        || this.hostExecutionRequest(run.id) || !this.authorized(run)) return [];
    const team = this.automaticTeam(run.groupId);
    if (!team || team.ownerId !== run.ownerId || team.homeId !== run.botId) return [];
    if (this.groups.members(run.groupId).some(member => member.kind === "user" && member.id !== run.ownerId)) return [];
    const files = this.db.all<{ id: string }>(`
      SELECT a.id FROM messages source
      JOIN messages reply ON reply.conversation_id = source.conversation_id AND reply.sequence < source.sequence
      JOIN runs prior ON prior.id = reply.run_id AND prior.group_id = reply.conversation_id
      JOIN artifacts a ON a.run_id = prior.id AND a.intermediate = 0
      JOIN tool_calls call ON call.id = a.id AND call.run_id = prior.id AND call.attempt = prior.execution_attempt
      JOIN action_requests approval ON approval.id = call.id AND approval.kind = 'approval'
      WHERE source.id = ? AND source.conversation_id = ? AND source.author_kind = 'user' AND source.source = 'chat'
        AND source.author_id = ? AND reply.author_kind = 'bot' AND reply.author_id = ? AND reply.source = 'chat'
        AND prior.bot_id = reply.author_id AND prior.owner_id = source.author_id AND prior.application_id IS ?
        AND prior.trigger_source IS NULL AND prior.parent_run_id IS NULL AND prior.state = 'succeeded'
        AND call.status = 'complete' AND approval.status = 'approved' AND approval.resolved_by = source.author_id
        AND instr(source.text, a.name) > 0
        AND NOT EXISTS (SELECT 1 FROM run_artifact_inputs active WHERE active.run_id = ? AND active.artifact_id = a.id)
      ORDER BY (reply.id IS source.reply_to_id) DESC, reply.sequence DESC, a.rowid DESC LIMIT 8
    `, run.originMessageId, run.groupId, run.ownerId, run.botId, run.appId, run.id);
    return files.flatMap(({ id }) => {
      const file = this.tools.artifact(id);
      if (!file || file.groupId !== run.groupId) return [];
      const escaped = file.name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      return new RegExp(`(?<![a-zA-Z0-9._-])${escaped}(?![a-zA-Z0-9_-]|[.][a-zA-Z0-9])`).test(run.input) ? [file] : [];
    });
  }

  // Reader-only history. Never stage previous files as new task inputs for other tools.
  authorizedConversationUploads(id: string): Artifact[] {
    if (!this.features.enabled("context-history")) return [];
    const run = this.runRecord(id);
    if (!run || !(run.conversationId || run.groupId) || !run.originMessageId || run.triggerSource || run.parentRunId
        || this.hostExecutionRequest(id) || !this.authorized(run)) return [];
    if (run.groupId && (run.originConnectionId || !this.features.enabled("group-chat"))) return [];

    const team = run.groupId && this.automaticTeam(run.groupId);
    const namedIds = team ? this.namedHomeFiles(run).map(file => file.id) : [];
    // A task card in a group can show the owner files that were never shared.
    // Reopen these only for the same owner and Bot in a single-human room.
    const ownOutputs = !run.groupId || (!team && !run.roomReply && this.access.isHuman(run.ownerId)
      && this.ownsBot(run.botId, run.ownerId)
      && !this.groups.members(run.groupId).some(m => m.kind === "user" && m.id !== run.ownerId));
    const rows = this.db.all<{ id: string }>(`
      WITH source AS (
        SELECT m.conversation_id, m.sequence, m.reply_to_id, r.group_id, r.bot_id, r.owner_id, r.application_id
        FROM runs r JOIN messages m ON m.id = r.origin_message_id AND m.conversation_id = r.conversation_id
        WHERE r.id = ? AND m.source = 'chat' AND m.author_kind = 'user' AND m.author_id = r.owner_id
      ), history AS (
        -- Keep the original private upload grant and message attachment checks.
        SELECT i.artifact_id AS id, m.sequence, m.id IS s.reply_to_id AS quoted
        FROM source s JOIN runs prior ON prior.conversation_id = s.conversation_id
          AND prior.bot_id = s.bot_id AND prior.owner_id = s.owner_id AND prior.application_id IS s.application_id
        JOIN messages m ON m.id = prior.origin_message_id AND m.conversation_id = s.conversation_id
        JOIN run_artifact_inputs i ON i.run_id = prior.id
        WHERE s.group_id IS NULL AND prior.group_id IS NULL AND prior.trigger_source IS NULL
          AND m.source = 'chat' AND m.author_kind = 'user' AND m.author_id = s.owner_id AND m.sequence < s.sequence
          AND EXISTS (SELECT 1 FROM artifact_uploads u WHERE u.artifact_id = i.artifact_id AND u.owner_id = s.owner_id
            AND u.application_id = COALESCE(s.application_id, '') AND u.group_id IS NULL)
          AND EXISTS (SELECT 1 FROM json_each(m.attachments) WHERE json_extract(value, '$.id') = i.artifact_id)
        UNION ALL
        -- Count publication from the share message, never from file creation.
        SELECT a.id, m.sequence, m.id IS s.reply_to_id OR (r.id IS NOT NULL AND r.id IS quoted.run_id)
        FROM source s JOIN messages m ON m.conversation_id = s.group_id AND m.sequence < s.sequence
        JOIN json_each(m.attachments) ref JOIN artifacts a ON a.id = json_extract(ref.value, '$.id')
        LEFT JOIN artifact_uploads u ON u.artifact_id = a.id
        LEFT JOIN runs r ON r.id = a.run_id
        LEFT JOIN messages quoted ON quoted.id = s.reply_to_id AND quoted.conversation_id = s.group_id
        WHERE m.source IN ('chat', 'artifact') AND m.attachments <> '[]' AND a.published = 1
          AND COALESCE(r.group_id, u.group_id) = s.group_id
        UNION ALL
        -- Private replies carry attachments. Group replies display the run's
        -- deliverables alongside the reply without attaching them to it.
        SELECT a.id, m.sequence, m.id IS s.reply_to_id
        FROM source s JOIN messages m ON m.conversation_id = s.conversation_id AND m.sequence < s.sequence
        JOIN runs prior ON prior.id = m.run_id AND prior.conversation_id = s.conversation_id AND prior.group_id IS s.group_id
        JOIN artifacts a ON a.run_id = prior.id
        WHERE (? OR a.id IN (SELECT value FROM json_each(?)))
          AND m.source = 'chat' AND m.author_kind = 'bot' AND m.author_id = s.bot_id
          AND prior.bot_id = s.bot_id AND prior.owner_id = s.owner_id AND prior.application_id IS s.application_id
          AND prior.state = 'succeeded' AND prior.trigger_source IS NULL AND prior.origin_connection_id IS NULL
          AND prior.parent_run_id IS NULL AND NOT EXISTS (
            SELECT 1 FROM tool_calls c WHERE c.id = a.id AND c.run_id = prior.id AND c.name = 'fetch_webpage')
          AND (s.group_id IS NOT NULL OR EXISTS (
            SELECT 1 FROM json_each(m.attachments) WHERE json_extract(value, '$.id') = a.id))
      )
      SELECT a.id FROM history h JOIN artifacts a ON a.id = h.id
      WHERE a.intermediate = 0 AND NOT EXISTS (
        SELECT 1 FROM run_artifact_inputs i WHERE i.run_id = ? AND i.artifact_id = a.id)
      GROUP BY a.id ORDER BY MAX(h.quoted) DESC, (instr(?, a.name) > 0) DESC,
        MAX(h.sequence) DESC, a.rowid DESC LIMIT 8
    `, id, Number(ownOutputs), JSON.stringify(namedIds), id, run.input);
    const files = rows.flatMap(({ id }) => this.tools.artifact(id) ?? []);
    return run.groupId ? files : this.filterInputArtifacts(run, files);
  }

  private filterInputArtifacts(run: RunRecord, files: Artifact[]): Artifact[] {
    if (!files.length || !this.authorized(run)) return [];
    return run.groupId ? files.filter((file) => file.groupId === run.groupId && (file.published || (!!file.runId && file.runId === run.parentRunId)))
      : files.filter((file) => this.canReferencePrivateArtifact(file, { userId: run.ownerId, appId: run.appId }));
  }

  inputArtifactContextAvailable(runId: string, ids: readonly string[]): boolean {
    if (!ids.length) return true;
    const authorized = new Set(this.authorizedInputArtifacts(runId).map(({ id }) => id));
    return ids.every((id) => authorized.has(id));
  }

  private canReferencePrivateArtifact(file: Artifact, subject: ApplicationSubject): boolean {
    const { userId, appId } = subject;
    if (appId && this.workspaces.canReadSharedArtifact(file.id, appId, userId)) return true;
    if (file.groupId) return this.access.canUse(subject, "groups") && this.groups.hasMember(file.groupId, "user", userId)
      && (file.published || (!!file.runId && this.isRunOwner(file.runId, userId)));
    if (!file.runId) return this.access.canUse(subject, "bots") && this.ownsUpload(file.id, subject);
    const origin = this.runRecord(file.runId);
    return !!origin && origin.ownerId === userId && (this.ownsBot(origin.botId, userId)
      || (appId === origin.appId && this.hasBotGrant(origin.botId, subject)));
  }

  ownsUpload(id: string, { userId, appId }: ApplicationSubject): boolean {
    const upload = this.tools.uploadOwner(id);
    return !!upload && upload.userId === userId && upload.appId === (appId ?? "");
  }

  saveUpload(storage: ArtifactStore, principal: Principal, key: string, groupId: string | null, name: string, bytes: Uint8Array) {
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    return this.db.transaction(() => {
      const existing = this.tools.uploadReceipt(principal.userId, principal.appId, key);
      if (existing) {
        const file = this.tools.artifact(existing.id);
        if (!file || name !== file.name || groupId !== file.groupId || sha256 !== existing.sha256) return undefined;
        if (!this.tools.readContent(storage, file)) storage.put(file.id, bytes);
        return { file, created: false };
      }
      const file: Artifact = { id: randomUUID(), runId: null, groupId, name, mediaType: uploadMediaType(name, bytes),
        size: bytes.byteLength, createdAt: new Date().toISOString(), published: false };
      storage.put(file.id, bytes);
      this.tools.recordUpload({ ...file, sha256 }, principal.userId, principal.appId, key);
      return { file, created: true };
    });
  }

  private invitation(run: ExecutionCheckRecord) {
    if (!run.roomReply || run.roomSelected || !run.groupId) return undefined;
    const inviter = this.db.get<{ id: string }>(`
      SELECT id FROM runs WHERE group_id = ? AND origin_message_id = ?
      AND 'room-reply:' || id || ':' || ? = (SELECT request_key FROM runs WHERE id = ?)
    `, run.groupId, run.originMessageId, run.botId, run.id);
    return inviter && this.groups.replyForRun(run.groupId, inviter.id);
  }

  private roundSpeakers(run: RunRecord): Set<string> {
    return new Set(this.db.all<{ id: string }>(
      "SELECT bot_id AS id FROM runs WHERE group_id = ? AND origin_message_id = ? ORDER BY rowid", run.groupId, run.originMessageId,
    ).map(({ id }) => id));
  }

  private saveReplyOptions(messageId: string, options?: ReplyOptions) {
    if (options) this.db.cached("UPDATE messages SET reply_options = ? WHERE id = ?").run(JSON.stringify(options), messageId);
  }

  private messageOptions(id: string) {
    return this.db.get<{ options: string | null }>("SELECT reply_options AS options FROM messages WHERE id = ?", id)?.options ?? undefined;
  }

  // The source message survives pauses and retries and is shared by scheduled room speakers.
  replyOptions(runId: string): (ReplyOptions & { audience?: GroupAudience }) | undefined {
    const row = this.db.get<{ options: string | null }>(`
      SELECT m.reply_options AS options FROM runs r JOIN messages m ON m.id = r.origin_message_id
      WHERE r.id = ? AND r.parent_run_id IS NULL`, runId);
    return row?.options ? JSON.parse(row.options) : undefined;
  }

  canOmitGroupTools(id: string): boolean {
    const run = this.runRecord(id);
    return !!run?.groupId && !!run.originMessageId && !run.originConnectionId
      && this.replyOptions(id)?.toolMode === "text" && !this.automaticTeam(run.groupId);
  }

  private roomAudience(run: RunRecord, entry: GroupMessage, members: { id: string; name: string }[]) {
    if (run.parentRunId || run.roomReply || run.triggerSource || run.originConnectionId
      || entry.replyTo || entry.mentionedBotIds.length || entry.routing?.kind !== "respond"
      || entry.routing.botIds[0] !== run.botId || entry.authorKind !== "user" || entry.authorId !== run.ownerId
      || !this.access.isHuman(run.ownerId) || !this.features.enabled("bot-handoff")
      || members.length < 2 || members.length > 8 || !this.policies.messageRouter?.nativeAudience) return;
    return { collaborate: this.collaborative(run) };
  }

  private roomPeersKey(run: ClaimedRun) {
    return `pa:${run.botId}:${this.agentState.sessionId(run)}:hyperbot_room:peers`;
  }

  private collaborative(run: RunRecord) {
    return this.replyOptions(run.id)?.audience === "collaborate";
  }

  // Both runtimes answer the public invitation when directly called. A
  // collective round keeps the human as the source for every speaker.
  private roomSchedule(run: RunRecord, entry: GroupMessage) {
    const members = this.groups.members(run.groupId!).filter(m => m.kind === "bot");
    const invitation = this.invitation(run);
    const lead = invitation?.runId && this.runRecord(invitation.runId);
    const collective = !!lead && this.collectiveSpeakers(lead, members).includes(run.botId);
    const assigned = run.roomSelected ? this.db.all<{ id: string }>(`
      SELECT bot_id AS id FROM runs WHERE group_id = ? AND origin_message_id = ?
      AND request_key GLOB 'room-reply:*:selected:*' ORDER BY rowid
    `, run.groupId, entry.id).map(row => row.id) : collective ? [...this.roundSpeakers(run)]
      : entry.routing?.kind === "multiple" ? entry.routing.botIds : [];
    const responsibility = members.find(m => m.id === run.botId)?.responsibility ?? null;
    return { members, invitation: collective ? undefined : invitation, collective, assigned, responsibility };
  }

  harnessRoom(claim: ClaimedRun) {
    const run = this.runRecord(claim.id);
    if (!run?.groupId || !run.originMessageId || run.parentRunId || !this.botHarness(run.botId) || !this.authorized(run)) return;
    const group = this.groups.get(run.groupId);
    const entry = this.groups.message(run.groupId, run.originMessageId);
    if (!group || !entry || this.automaticTeam(group.id)) return;
    const { members, invitation, assigned, responsibility } = this.roomSchedule(run, entry);
    const names = members.map(m => m.name);
    const speakers = assigned.flatMap(id => members.filter(m => m.id === id).map(m => m.name));
    const room: RoomTurn = { name: group.name, members: names, author: agentGroupMessage(entry).authorName, responsibility,
      ...(speakers.length && !invitation ? { speakers } : {}),
      ...(invitation && { invitation: { from: invitation.authorName, text: invitation.text } }) };
    const audience = this.roomAudience(run, entry, members);
    const text = audience && entry.text;
    const targets = text && this.groupTargets(run.id, true);
    if (!audience || !text || text.length > 8000 || !targets || !targets.bots.length || targets.assigned) return { room };
    const peers = targets.bots.map(bot => bot.id);
    const candidates = members.filter(m => m.id === run.botId || peers.includes(m.id));
    const floor: RoomAudience = { room: group.name, members: candidates.map(m => m.name), provisional: members.find(m => m.id === run.botId)!.name,
      botIds: candidates.map(m => m.id), ...roomRoles(candidates), collaborate: audience.collaborate, new_message: { from: room.author, text } };
    room.open = true;
    // Freeze IDs before invoking the CLI. Neither model output nor a later
    // roster change can expand this set. Retain it for delivery retries.
    const apply = (choice: "ALL" | "NONE" | string[]) => this.db.transaction(() => {
      const current = this.runRecord(claim.id);
      if (!current || current.state !== "running" || current.attempt !== run.attempt || !this.authorized(current)
          || !this.db.get("SELECT 1 FROM run_leases WHERE run_id = ? AND id = ?", run.id, claim.leaseId)
          || !isDeepStrictEqual(members, this.groups.members(group.id).filter(m => m.kind === "bot"))) return false;
      const key = `pa:${run.botId}:${this.agentState.sessionId(claim)}:hyperbot_room`;
      this.agentState.apply(claim, { operation: "put", key: this.roomPeersKey(claim), data: { encoding: "text", data: JSON.stringify(peers) } });
      if (choice !== "ALL") return this.selectSpeakers(current, choice);
      if (!floor.collaborate || !this.eligibleRoomPeers(current, members, true).length) return false;
      this.agentState.apply(claim, { operation: "put", key, data: { encoding: "text", data: "all" } });
      room.joint = true;
      room.speakers = [floor.provisional, ...targets.bots.map(bot => bot.name)];
      return true;
    });
    return { room, floor, apply };
  }

  private collectiveSpeakers(run: RunRecord, members: { id: string; name: string }[]): string[] {
    return this.agentState.roomMode(run) === "all" ? this.eligibleRoomPeers(run, members, true) : [];
  }

  private eligibleRoomPeers(run: RunRecord, members: { id: string; name: string }[], collective = false): string[] {
    if (!run.groupId || !run.originMessageId || run.parentRunId || run.roomReply) return [];
    const source = this.groups.message(run.groupId, run.originMessageId);
    const audience = source && this.roomAudience(run, source, members);
    if (!audience || (collective && !audience.collaborate)
      || this.db.get("SELECT 1 FROM run_steering WHERE run_id = ?", run.id)
      || this.tools.attemptedDelegation(run.id, run.attempt ?? 0)) return [];
    // Only the roster frozen for this attempt can participate. Joining later
    // or gaining access after the first response cannot expand the audience.
    const roster = this.agentState.roomMode(run, ":peers");
    if (typeof roster !== "string") return [];
    const ids: unknown = JSON.parse(roster);
    if (!Array.isArray(ids) || ids.length > 7 || !ids.every(id => typeof id === "string")) return [];
    return ids.filter(id => members.some(m => m.id === id)
      && this.handoffAllowed({ userId: run.ownerId, appId: run.appId }, run.groupId!, run.botId, id));
  }

  // Within the lease-checked host transaction, replace a provisional speaker
  // with an ordered subset before it publishes anything or begins a tool.
  private selectSpeakers(run: RunRecord, botIds: string[] | "NONE"): boolean {
    const { groupId, originMessageId, ownerId: userId, appId } = run;
    if (!groupId || !originMessageId || run.outputPreview || this.roundSpeakers(run).size !== 1
      || this.db.get("SELECT 1 FROM agent_events WHERE run_id = ?", run.id)) return false;
    const source = this.groups.message(groupId, originMessageId);
    if (!source || source.artifacts?.length || !source.text.trim() || source.text !== run.input) return false;
    const members = this.groups.members(groupId).filter(m => m.kind === "bot");
    const peers = this.eligibleRoomPeers(run, members);
    if (botIds === "NONE") {
      // Only an untouched automatic turn can end silently. Keep the receipt
      // for retries and never suppress a selected, quoted or collaborative turn.
      if (!peers.length || this.collaborative(run)) return false;
      this.settle(run, "succeeded", null, null);
      return true;
    }
    const principal = { userId, appId };
    const selected = new Set<string>();
    for (const id of botIds) {
      if (!members.some(m => m.id === id) || selected.has(id)) return false;
      if (id !== run.botId && (!peers.includes(id) || !this.handoffAllowed(principal, groupId, run.botId, id))) return false;
      selected.add(id);
    }
    if (!peers.length || !selected.size || (selected.size === 1 && selected.has(run.botId))) return false;
    if (selected.size > 1 && !this.collaborative(run)) return false;
    this.settle(run, "succeeded", null, null);
    for (const botId of selected) {
      this.insertRun({ botId, groupId, originMessageId, principal, input: run.input, key: `room-reply:${run.id}:selected:${botId}` });
    }
    return true;
  }

  private selectionOrigin(run: ExecutionCheckRecord) {
    return this.db.get<{ bot: string; capture: number }>(`
      SELECT bot_id AS bot, capture_allowed AS capture FROM runs
      WHERE group_id = ? AND origin_message_id = ? AND state = 'succeeded'
      AND 'room-reply:' || id || ':selected:' || ? = (SELECT request_key FROM runs WHERE id = ?)
    `, run.groupId, run.originMessageId, run.botId, run.id);
  }

  // A committed invitation continues the human's round under the receiver's
  // identity. Never import private task state, tool permissions or files.
  invitationTargets(id: string) {
    const run = this.runRecord(id);
    if (!run?.groupId || !run.originMessageId || run.state !== "running" || run.roomSelected || run.parentRunId
        || run.handoffBotId || run.triggerSource || run.originConnectionId || this.automaticTeam(run.groupId)
        || !this.features.enabled("bot-handoff") || !this.access.isHuman(run.ownerId) || !this.authorized(run)
        || this.agentState.roomMode(run) === "all" || !this.collaborative(run) || this.canOmitGroupTools(id)) return [];
    const principal = { userId: run.ownerId, appId: run.appId };
    return this.groups.members(run.groupId).filter(member => member.kind === "bot" && member.id !== run.botId
      && this.handoffAllowed(principal, run.groupId!, run.botId, member.id)).map(({ id, name }) => ({ id, name }));
  }

  completeInvitation(id: string, callId: string): boolean {
    return this.db.transaction(() => {
      const run = this.runRecord(id);
      if (!run || run.state !== "running") return false;
      const call = this.db.get<{ parameters: string }>(`SELECT parameters FROM tool_calls WHERE run_id = ? AND id = ?
        AND attempt = ? AND name = 'invite_speakers' AND binding = 'handoff:invite'
        AND effect = 'handoff' AND status = 'executing'`, id, callId, run.attempt ?? 0);
      if (!call) return false;
      const { bot_ids: ids, public_reply: text } = JSON.parse(call.parameters);
      const eligible = new Set(this.invitationTargets(id).map(bot => bot.id));
      if (!Array.isArray(ids) || ids.length < 1 || ids.length > 8 || new Set(ids).size !== ids.length
          || !ids.every(target => eligible.has(target)) || typeof text !== "string" || !text.trim()
          || text.length > 12000 || containsRoomProtocol(text)) {
        this.tools.finishCall(callId, "failed", "No invitation issued. Check the recipients and public reply.");
        return false;
      }
      if (!this.tools.finishCall(callId, "complete", "Public reply accepted.")) return false;
      this.conclude(run, "succeeded", text.trim().toWellFormed(), null);
      this.interruptTools(id);
      return true;
    });
  }

  private inviteSpeakers(run: RunRecord, text: string): void {
    const { groupId, originMessageId, ownerId: userId, appId } = run;
    if (!groupId || !originMessageId || this.automaticTeam(groupId) || run.roomSelected || run.triggerSource || run.originConnectionId
      || !this.features.enabled("bot-handoff") || !this.access.isHuman(userId)) return;
    const members = this.groups.members(groupId).filter(m => m.kind === "bot");
    const collective = this.collectiveSpeakers(run, members);
    // Retry publication from the committed tool receipt. Public prose is never a dispatch instruction.
    const receipt = this.db.get<{ parameters: string }>(`SELECT parameters FROM tool_calls
      WHERE run_id = ? AND attempt = ? AND binding = 'handoff:invite' AND name = 'invite_speakers'
      AND status = 'complete' AND effect = 'handoff' LIMIT 1`, run.id, run.attempt ?? 0);
    const invited: string[] = collective.length ? collective : receipt ? JSON.parse(receipt.parameters).bot_ids : [];
    if (!invited.length) return;
    // Bound a public round even if the Bots keep varying the request.
    // Count persisted runs under the same write lock as insertion.
    let remaining = 32 - this.db.get<{ n: number }>(
      "SELECT count(*) AS n FROM runs WHERE group_id = ? AND origin_message_id = ?", groupId, originMessageId,
    )!.n;
    const spoken = this.roundSpeakers(run);
    const principal = { userId, appId };
    for (const botId of new Set(invited)) {
      if (remaining <= 0) break;
      if (botId === run.botId || !members.some(m => m.id === botId)) continue;
      if (!collective.length) {
        // A second identical pass from the same sender to the same Bot
        // would reopen work on stale evidence. A changed draft may return.
        if (spoken.has(botId) && this.db.get(`SELECT 1 FROM runs prior
          JOIN messages m ON m.run_id = prior.id AND m.conversation_id = prior.group_id
          JOIN runs next ON next.group_id = prior.group_id AND next.origin_message_id = prior.origin_message_id
            AND next.request_key = 'room-reply:' || prior.id || ':' || next.bot_id
          WHERE prior.group_id = ? AND prior.origin_message_id = ? AND prior.bot_id = ?
            AND next.bot_id = ? AND m.text = ?`, groupId, originMessageId, run.botId, botId, text)) continue;
        // The sender run, not the human round, is the idempotency boundary.
        // Do not queue behind a sibling that is already answering this round.
        if (this.db.get(`SELECT 1 FROM runs WHERE group_id = ? AND origin_message_id = ? AND bot_id = ?
            AND (state IN ('queued','running') OR request_key = ?)`, groupId, originMessageId, botId,
            `room-reply:${run.id}:${botId}`)) continue;
        if (spoken.has(botId) && this.db.get(`SELECT 1 FROM runs WHERE group_id = ? AND origin_message_id = ?
            AND parent_run_id IS NULL AND request_key NOT GLOB 'room-reply:*' LIMIT 1 OFFSET 1`, groupId, originMessageId)) continue;
      } else if (spoken.size >= 8 || spoken.has(botId)) continue;
      if (!this.handoffAllowed(principal, groupId, run.botId, botId)) continue;
      this.insertRun({ botId, groupId, originMessageId, principal, input: run.input, key: `room-reply:${run.id}:${botId}` });
      remaining--;
      spoken.add(botId);
    }
  }

  private mentionsOnly(id: string) {
    return !!this.db.get("SELECT 1 FROM groups WHERE id = ? AND mentions_only = 1", id);
  }

  groupSettings(id: string): GroupSettings | undefined {
    const group: GroupSettings | undefined = this.groups.get(id);
    if (!group) return;
    const settings = this.db.get<{ mentions: number; learning: number }>(
      "SELECT mentions_only AS mentions, learning_enabled AS learning FROM groups WHERE id = ?", id);
    if (settings?.mentions) group.mentionsOnly = true;
    if (this.groupCapture && this.features.enabled("bot-memory")) group.learningEnabled = settings?.learning !== 0;
    return group;
  }

  updateGroupSettings(id: string, ownerId: string, edit: GroupSettingsEdit): GroupSettings | undefined {
    return this.db.transaction(() => {
      const current = this.groupSettings(id);
      if (!current || current.ownerId !== ownerId || !this.groups.hasMember(id, "user", ownerId)) return;
      const name = edit.name ?? current.name;
      const learningEnabled = edit.learningEnabled ?? current.learningEnabled;
      const mentionsOnly = edit.mentionsOnly ?? !!current.mentionsOnly;
      if (edit.botRole) {
        const { botId, label } = edit.botRole;
        if (label.length > 60 || !this.db.cached(`UPDATE conversation_members SET responsibility = ?
          WHERE conversation_id = ? AND member_id = ? AND kind = 'bot' AND left_at IS NULL`)
          .run(label.trim() || null, id, botId).changes) return;
        this.groups.addEvent(id, { type: "group.members.changed" }, new Date().toISOString());
      }
      if (name === current.name && learningEnabled === current.learningEnabled && mentionsOnly === !!current.mentionsOnly) return current;
      const changeLearning = current.learningEnabled !== undefined && learningEnabled !== current.learningEnabled;
      this.db.cached(`UPDATE groups SET original_name = COALESCE(original_name, ?), mentions_only = ?,
        learning_enabled = COALESCE(?, learning_enabled),
        resume_after = CASE WHEN ? THEN (SELECT COALESCE(MAX(sequence), 0) FROM messages WHERE conversation_id = ?)
          ELSE resume_after END WHERE id = ?`)
        .run(current.name, Number(mentionsOnly), changeLearning ? Number(learningEnabled) : null, Number(changeLearning), id, id);
      if (name !== current.name) this.db.cached("UPDATE conversations SET name = ? WHERE id = ? AND kind = 'group'").run(name, id);
      if (changeLearning && !learningEnabled) {
        this.cancelCaptureJobs("group_id", id);
      }
      this.groups.addEvent(id, { type: "group.settings.changed", name, learningEnabled, mentionsOnly }, new Date().toISOString());
      current.name = name;
      if (mentionsOnly) current.mentionsOnly = true;
      else delete current.mentionsOnly;
      if (changeLearning) current.learningEnabled = learningEnabled;
      return current;
    });
  }

  createAutomaticTeam(name: string, homeId: string, key: string, principal: Principal): Group | "conflict" | undefined {
    const owner = principal.userId;
    if (!this.features.enabled("bot-handoff") || !this.features.enabled("bot-creation")
        || principal.appId !== null || !this.access.isHuman(owner) || !this.ownsBot(homeId, owner)
        || !principal.scopes.includes("bots") || !principal.scopes.includes("groups")
        || !this.access.canUsePrincipal(principal, "groups") || !this.access.canUsePrincipal(principal, "bots")) return;
    const existing = this.db.get<{ id: string; home: string }>(
      "SELECT group_id AS id, home_id AS home FROM automatic_teams WHERE owner_id = ? AND request_key = ?", owner, key);
    if (!existing) return this.conversations.createGroup(name, owner, { homeId, key });
    const group = this.groups.get(existing.id);
    // An idempotency key compares the creation request, even after the owner renames the team.
    const original = this.db.get<{ name: string | null }>("SELECT original_name AS name FROM groups WHERE id = ?", existing.id);
    return group && existing.home === homeId && (original?.name ?? group.name) === name ? group : "conflict";
  }

  automaticTeam(groupId: string) {
    return automaticTeam(this.db, groupId);
  }

  private automaticTargets(run: RunRecord, groupId: string) {
    const team = this.automaticTeam(groupId);
    if (!team || team.ownerId !== run.ownerId || team.homeId !== run.botId || run.appId !== null
        || run.handoffBotId || run.roomReply || run.triggerSource || !run.originMessageId
        || !this.features.enabled("bot-creation") || !this.ownsBot(team.homeId, team.ownerId)
        || !this.access.canUse({ userId: team.ownerId, appId: null }, "bots")) return;
    const members = this.groups.members(groupId);
    const known = teammates(this.db, team.ownerId, team.homeId, groupId);
    if (!members.every(m => m.kind === "user" ? m.id === team.ownerId :
      m.id === team.homeId || known.some(t => t.id === m.id && !t.removed))) return;
    return known;
  }

  // Private messages run in their own project chat. The sender is a Bot, never an
  // impersonated human. A group-originated private message never grants personal recall.
  privateBotSender(id: string) {
    return this.db.get<{ id: string; name: string; runId: string; personal: number }>(`
      SELECT m.author_id AS id, m.author_name AS name, p.id AS runId,
        (p.group_id IS NULL AND p.application_id IS r.application_id
          AND (p.application_id IS NULL OR p.application_id = ?) AND p.trigger_source IS NULL AND p.origin_connection_id IS NULL
          AND p.parent_run_id IS NULL AND EXISTS (SELECT 1 FROM messages src WHERE src.id = p.origin_message_id
          AND src.conversation_id = p.conversation_id AND src.author_kind = 'user' AND src.author_id = p.owner_id
          AND src.source = 'chat')) AS personal
      FROM runs r JOIN messages m ON m.id = r.origin_message_id AND m.conversation_id = r.conversation_id
      JOIN runs p ON p.id = r.parent_run_id AND p.bot_id = m.author_id AND p.owner_id = r.owner_id
      WHERE r.id = ? AND m.author_kind = 'bot' AND r.group_id IS NULL`, this.policies.privateBotMessagingAppId ?? null, id);
  }

  activePrivateGrant(childId: string, parentId: string): boolean {
    const child = this.runRecord(childId);
    if (!child || child.state !== "running" || !this.authorized(child) || !this.privateOwner(parentId, true)) return false;
    return !!this.db.get(`SELECT 1 FROM runs r JOIN runs p ON p.id = r.parent_run_id AND p.owner_id = r.owner_id
      JOIN automatic_teammates t ON t.owner_id = p.owner_id AND t.home_id = p.bot_id AND t.bot_id = r.bot_id
      JOIN tool_calls tc ON tc.run_id = p.id AND tc.attempt = p.execution_attempt AND tc.binding = 'peer:send'
        AND tc.name = 'send_bot_message' AND tc.status = 'executing' AND r.request_key = 'private-message:' || tc.id
      WHERE r.id = ? AND p.id = ? AND r.group_id IS NULL AND r.application_id IS NULL`, childId, parentId);
  }

  private peerProjects(sender: RunRecord) {
    // Sender scope + recipient + normalized label. A private thread never
    // shares a conversation or an Agent Core session with a public handoff.
    return this.db.all<{ bot: string; project: string; chat: string }>(`
      SELECT r.bot_id AS bot, s.project, s.conversation_id AS chat
      FROM runs p JOIN runs r ON r.parent_run_id = p.id AND r.group_id IS NULL
      JOIN project_turns pt ON pt.run_id = r.id
      JOIN bot_sessions s ON s.id = pt.session_id AND s.conversation_id = r.conversation_id AND s.bot_id = r.bot_id
      JOIN conversations c ON c.id = s.conversation_id AND c.kind = 'private' AND c.archived_at IS NULL
      WHERE p.conversation_id = ? AND p.bot_id = ? AND p.owner_id = ? AND r.owner_id = p.owner_id
        AND p.application_id IS ? AND r.application_id IS p.application_id AND c.application_id IS p.application_id
      GROUP BY s.id ORDER BY max(r.rowid) DESC`, sender.groupId ?? sender.conversationId, sender.botId, sender.ownerId, sender.appId);
  }

  canCreatePrivatePeer(id: string) {
    return this.privateOwner(id, false);
  }

  private privateOwner(id: string, waiting: boolean) {
    const run = this.runRecord(id);
    if (!this.features.privateSpecialists || !this.features.privateMessaging || !this.features.enabled("bot-creation")
        || !run || (waiting ? !this.waitingPeer(id) : run.state !== "running") || run.groupId || !run.conversationId || !run.originMessageId
        || run.parentRunId || run.roomSelected || run.appId !== null || run.originConnectionId || run.triggerSource
        || this.policies.handoffPolicy || !this.personalBot(run.botId, run.ownerId) || this.botHarness(run.botId)
        || !this.authorized(run) || !this.access.canUse({ userId: run.ownerId, appId: null }, "bots")
        || this.db.get("SELECT 1 FROM automatic_teammates WHERE bot_id = ?", run.botId)) return false;
    const source = this.conversations.message(run.conversationId, run.originMessageId);
    return source?.authorKind === "user" && source.authorId === run.ownerId && source.source === "chat";
  }

  privateBotTargets(id: string): Array<{id: string; name: string; projects: string[]; description?: string; capabilities?: string[]}> {
    const run = this.runRecord(id);
    if (!run || run.parentRunId || run.roomSelected || (run.state !== "running" && !this.waitingPeer(id))
        || !(run.groupId ? this.features.enabled("bot-handoff") : this.features.privateMessaging)
        || !this.access.isHuman(run.ownerId) || !this.authorized(run)) return [];
    const projects = this.peerProjects(run);
    const withProjects = ({id, name}: {id:string; name:string}) => ({
      id, name, projects: projects.filter(p => p.bot === id).slice(0, 16).map(p => p.project),
    });
    if (run?.groupId) {
      // Only a human's automatic Home can initiate a side conversation, and
      // only with a teammate already admitted to this particular generation.
      const group = run.groupId;
      return (this.automaticTargets(run, group) ?? []).filter(b => !b.archived && !b.removed
        && this.groups.hasMember(group, "bot", b.id) && !this.botHarness(b.id)
        && this.handoffAllowed({ userId: run.ownerId, appId: null }, group, run.botId, b.id))
        .map(withProjects);
    }
    // Group policies do not grant private messaging to custom hosts.
    if (!run.conversationId || run.groupId || run.originConnectionId || run.triggerSource
        || (run.appId !== null && run.appId !== this.policies.privateBotMessagingAppId)
        || !run.originMessageId || this.policies.handoffPolicy || !this.ownsBot(run.botId, run.ownerId)) return [];
    const source = this.conversations.message(run.conversationId, run.originMessageId);
    if (source?.authorKind !== "user" || source.authorId !== run.ownerId || source.source !== "chat") return [];
    return this.db.all<{ id: string; name: string; description: string | null; capabilities: string | null }>(`
      SELECT b.id, b.name, r.description, r.capabilities FROM bots b
      LEFT JOIN automatic_teammates t ON t.bot_id = b.id AND t.home_id = ? AND t.owner_id = b.owner_id
      LEFT JOIN managed_roles r ON r.bot_id = t.bot_id
      WHERE b.owner_id = ? AND b.archived_at IS NULL AND b.harness_id IS NULL AND b.id <> ? ORDER BY b.rowid`,
      run.botId, run.ownerId, run.botId).map(b => ({ ...withProjects(b),
        ...(b.description && b.capabilities ? { description: b.description, capabilities: JSON.parse(b.capabilities) as string[] } : {}) }));
  }

  private createPrivatePeer(sender: RunRecord, message: Delegation) {
    const role = parseRole(message.role);
    if (!role || !this.canCreatePrivatePeer(sender.id)) throw new Error("Private role unavailable");
    const peers = message.independent ? [] : this.privateBotTargets(sender.id);
    for (const peer of peers) {
      if (peer.description && peer.capabilities &&
          sameRole({ name: peer.name, description: peer.description, capabilities: peer.capabilities }, role)) return peer;
    }
    const count = this.db.get<{ n: number }>(`SELECT count(*) AS n FROM automatic_teammates t JOIN bots b ON b.id = t.bot_id
      WHERE t.home_id = ? AND t.owner_id = ? AND b.archived_at IS NULL`, sender.botId, sender.ownerId);
    if (!count || count.n >= 32) throw new Error("Private specialist limit reached");
    // A role describes expertise. Creation cannot grant tools, files or private learning.
    const peer = this.insertBot(role.name, role.instructions, sender.ownerId, null, [], false);
    this.db.run("INSERT INTO automatic_teammates VALUES (?, ?, ?, ?)", sender.ownerId, sender.botId, "role:" + peer.id, peer.id);
    this.db.run("INSERT INTO managed_roles VALUES (?, ?, ?, ?)", peer.id, role.description,
      JSON.stringify(role.capabilities), JSON.stringify(role.required_tools ?? []));
    return peer;
  }

  privateBotReply(id: string, receipt?: string, topic?: string, recipient?: string) {
    const run = this.runRecord(id);
    const origin = run?.groupId ?? run?.conversationId;
    if (!run || !origin) return;
    const peers = this.privateBotTargets(id);
    if (!peers.length) return;
    const project = topic === undefined ? null : roleKey(topic);
    const record = this.db.get<{ id: string; bot: string; project: string }>(`
      SELECT r.id, r.bot_id AS bot, s.project FROM runs p JOIN runs r ON r.parent_run_id = p.id
      JOIN project_turns pt ON pt.run_id = r.id
      JOIN bot_sessions s ON s.id = pt.session_id AND s.conversation_id = r.conversation_id AND s.bot_id = r.bot_id
      JOIN messages m ON m.id = r.origin_message_id AND m.author_kind = 'bot' AND m.author_id = p.bot_id
      WHERE p.conversation_id = ? AND p.bot_id = ? AND p.owner_id = ? AND r.owner_id = p.owner_id
        AND r.group_id IS NULL AND p.application_id IS ? AND r.application_id IS p.application_id AND (? IS NULL OR r.id = ?)
        AND (? IS NULL OR s.project = ?) AND (? IS NULL OR r.bot_id = ?)
      ORDER BY r.rowid DESC LIMIT 1`, origin, run.botId, run.ownerId, run.appId, receipt ?? null, receipt ?? null,
      project, project, recipient ?? null, recipient ?? null);
    if (!record || !peers.some(b => b.id === record.bot)) return;
    const child = this.runRecord(record.id);
    if (!child?.conversationId || !this.authorized(child)) return;
    // A turn that submitted an edit has no independent verification context.
    // The original coordinator alone can reconcile the draft with that edit.
    if (child.state === "succeeded" && this.db.get(
      "SELECT 1 FROM run_steering WHERE run_id = ? AND request_key = ?", record.id, privateUpdatePrefix + id)) {
      return { receipt: record.id, bot_id: record.bot, project: record.project, state: child.state,
        next: "await_original_delivery",
        detail: "Only acknowledge submission. The original task handles verification and delivery. Do not report a result or poll." };
    }
    // A later read must not silently upgrade an unconfirmed draft to a
    // revised result. Never disclose the owner's edit text to a later reader.
    const unconfirmed = child.state === "succeeded" && !!this.db.get(`
      SELECT 1 FROM run_steering WHERE run_id = ? AND attempt = ?
        AND received_at IS NULL AND request_key GLOB ? LIMIT 1`, child.id, child.attempt ?? 0, privateUpdatePrefix + "*");
    return { receipt: record.id, bot_id: record.bot, project: record.project, state: this.getRun(record.id)!.state,
      ...(unconfirmed && { next: "report_unconfirmed", detail: "The draft predates an unconfirmed change. Do not treat it as revised." }),
      ...(child.state === "succeeded" && { reply: child.output }) };
  }

  hasAmendedPrivateDelivery(id: string) {
    // Only the current attempt's originating send can carry acknowledged revisions.
    return !!this.db.get(`SELECT 1 FROM tool_calls tc JOIN runs r ON r.id = tc.run_id
      WHERE r.id = ? AND tc.attempt = r.execution_attempt AND tc.status = 'complete'
        AND tc.name = 'send_bot_message' AND tc.binding = 'peer:send'
        AND CASE WHEN json_valid(tc.content) THEN json_extract(tc.content, '$.state') = 'succeeded'
          AND (json_array_length(tc.content, '$.received_amendments') > 0
            OR json_array_length(tc.content, '$.amendment_outcomes') > 0) END LIMIT 1`, id);
  }

  activePrivateAssignments(id: string) {
    if (!this.features.enabled("run-steering") || !this.canCreatePrivatePeer(id)) return [];
    const sender = this.runRecord(id)!;
    const peers = new Set(this.privateBotTargets(id).map(b => b.id));
    return this.db.all<{receipt:string; bot_id:string; project:string; attempt:number; assignment:string}>(`
      SELECT child.id AS receipt, child.bot_id, s.project, child.execution_attempt AS attempt,
        substr(child.input, 1, 120) AS assignment
      FROM runs prior JOIN runs child ON child.parent_run_id = prior.id
      JOIN tool_calls tc ON tc.run_id = prior.id AND tc.attempt = prior.execution_attempt
        AND tc.name = 'send_bot_message' AND tc.status = 'executing'
        AND child.request_key = 'private-message:' || tc.id
      JOIN project_turns pt ON pt.run_id = child.id
      JOIN bot_sessions s ON s.id = pt.session_id AND s.bot_id = child.bot_id AND s.conversation_id = child.conversation_id
      WHERE prior.conversation_id = ? AND prior.owner_id = ? AND prior.bot_id = ? AND prior.id <> ?
        AND prior.application_id IS NULL AND prior.group_id IS NULL AND prior.state = 'running'
        AND child.owner_id = prior.owner_id AND child.application_id IS NULL AND child.group_id IS NULL
        AND child.state IN ('running','queued') ORDER BY child.rowid DESC LIMIT 16`,
      sender.conversationId, sender.ownerId, sender.botId, id).filter(row => peers.has(row.bot_id));
  }

  amendPrivateAssignment(root: ClaimedRun, callId: string, target: string, instruction: string, permits: (run: Run) => boolean) {
    this.db.transaction(() => {
      const call = this.db.get(`SELECT 1 FROM tool_calls tc JOIN run_leases l ON l.run_id = tc.run_id
        JOIN runs r ON r.id = tc.run_id AND r.execution_attempt = tc.attempt
        WHERE l.id = ? AND r.id = ? AND tc.id = ? AND tc.status = 'executing'
          AND tc.name = 'amend_bot_task' AND tc.binding = 'peer:amend'`, root.leaseId,root.id,callId);
      if (!call || !instruction.trim() || instruction.length > 2000) throw Error("Invalid amendment");
      const record = this.activePrivateAssignments(root.id).find(x => x.receipt + ":" + x.attempt === target);
      const child = record && this.runRecord(record.receipt);
      let status = "unavailable";
      if (child && record && this.authorized(child) && this.privateBotReply(root.id,child.id)
          && !this.db.get("SELECT 1 FROM runs WHERE parent_run_id = ?",root.id)) {
        const key = privateUpdatePrefix + root.id;
        const other = this.db.get("SELECT 1 FROM run_steering WHERE request_key = ? AND run_id <> ?",key,child.id);
        if (!other) {
          const result = this.steering.submit(child,record.attempt,key,instruction,permits(child),true);
          status = typeof result === "string" ? result : result.receipt.status;
        }
      }
      const response = status === "pending" ? { status, next: "acknowledge_submission",
        detail: "Confirm submission only. Do not solve the task, give a result or predict its status. The original turn verifies and delivers the answer." } : { status };
      if (!this.tools.finishCall(callId,"complete",JSON.stringify(response))) throw Error("Amendment closed");
    });
  }

  sendPrivateBotMessage(root: ClaimedRun, callId: string, message: Delegation) {
    return this.db.transaction(() => {
      const sender = this.runRecord(root.id);
      if (!sender || !this.db.get("SELECT 1 FROM run_leases WHERE id = ? AND run_id = ?", root.leaseId, root.id)
          || !this.db.get(`SELECT 1 FROM tool_calls WHERE id = ? AND run_id = ? AND attempt = ?
            AND name = 'send_bot_message' AND effect = 'handoff' AND status = 'executing'`, callId, root.id, sender.attempt ?? 0)) {
        throw new Error("Message call closed");
      }
      if (sender.groupId && this.agentState.roomMode(sender) !== "native") throw new Error("Message not selected");
      const text = message.instruction.trim();
      if (!text || text.length > 12000 || message.artifactIds.length > (sender.groupId ? 0 : 8)) throw new Error("Message unavailable");
      const finish = (receipt: object) => {
        if (!this.tools.finishCall(callId, "complete", JSON.stringify(receipt))) throw new Error("Message call closed");
      };
      if (this.db.get("SELECT 1 FROM run_steering WHERE request_key = ?", privateUpdatePrefix + root.id))
        return finish({ error: "already_amended" });
      // An active handle may expire while the model is preparing its edit.
      // No steering row exists in that case, but the edit still owns the turn.
      if (this.db.get("SELECT 1 FROM tool_calls WHERE run_id = ? AND name = 'amend_bot_task' LIMIT 1", root.id))
        return finish({ error: "amendment_unconfirmed", next: "report_unconfirmed",
          detail: "No new assignment was sent. Report the unconfirmed edit. A replacement needs a new user request." });
      // The first accepted message owns this turn, including retries.
      const prior = this.db.get<{ id: string }>(`SELECT id FROM runs WHERE parent_run_id = ?
        AND conversation_id IS NOT NULL AND group_id IS NULL`, root.id);
      if (prior) return finish({ error: "already_sent", receipt: prior.id });
      // A rejected public continuation must not silently open a private chat.
      // Check the durable turn, including retries and calls in the same batch.
      if (sender.groupId && this.db.get("SELECT 1 FROM tool_calls WHERE run_id = ? AND name = 'delegate' LIMIT 1", root.id)) {
        if (!this.tools.finishCall(callId, "failed",
          "No private message was sent. Correct the public delegation using a matching delivery, start a new public project if appropriate, or ask for clarification.")) {
          throw new Error("Message call closed");
        }
        return;
      }
      const available = this.authorizedInputArtifacts(root.id);
      const attachments = available.filter(x => message.artifactIds.includes(x.id)).map(artifactReference);
      if (attachments.length !== message.artifactIds.length) throw new Error("File not in this request");
      const project = roleKey(message.project ?? "");
      if (!project || project.length > 100 || /[\x00-\x1f]/u.test(project)) throw new Error("Invalid project");
      if (message.role && message.botId !== "new") throw new Error("Specify a role only for a new recipient");
      const fresh = message.botId === "new";
      const recipient = fresh ? undefined : this.privateBotTargets(root.id).find(b => b.id === message.botId);
      let target = fresh ? this.createPrivatePeer(sender, message) : recipient;
      if (!fresh && message.independent) {
        // Only role metadata already visible to this coordinator may be reused.
        // Do not copy the original Bot's system prompt, sessions or grants.
        if (!recipient?.description || !recipient.capabilities || !this.canCreatePrivatePeer(root.id))
          return finish({error:"role_unavailable",detail:"Define a fresh role with bot_id=new for an independent assignment."});
        target = this.createPrivatePeer(sender, { ...message, botId:"new", role: {
          name:recipient.name, description:recipient.description, instructions:defaultBotInstructions,
          capabilities:recipient.capabilities, required_tools:[],
        } });
      }
      if (!target) throw new Error("Message unavailable");
      // A second send to the same live assignment would queue behind the work it
      // is meant to change. Require an explicit amendment, never reinterpret text.
      const active = !sender.groupId && this.activePrivateAssignments(root.id)
        .find(row => row.bot_id === target.id && row.project === project);
      if (active) return finish({ error: "project_active", receipt: active.receipt + ":" + active.attempt,
        next: "amend_bot_task", detail: "Nothing sent. For a correction amend this assignment. For unrelated work choose a different project." });
      const priorChat = this.peerProjects(sender).find(p => p.bot === target.id && p.project === project);
      // Project labels select sessions. They cannot express whether to reuse the specialist.
      if (recipient?.capabilities && recipient.projects.length && message.independent === undefined
          && this.canCreatePrivatePeer(root.id)) {
        const rejection = { error: "recipient_choice_required", dispatched: false,
          next: "Choose independent=true for another Bot, even with identical skills. Use false only to address the same Bot. Project labels do not select a Bot. Retry once with that choice." };
        if (!this.tools.finishCall(callId, "failed", JSON.stringify(rejection))) throw new Error("Message call closed");
        return;
      }
      const chat = priorChat?.chat ?? this.conversations.insertPrivate(target.id, sender.ownerId, sender.appId);
      const source = this.conversations.insert({ conversationId: chat, authorKind: "bot",
        authorId: sender.botId, authorName: this.getBot(sender.botId)!.name, text, artifacts: attachments });
      const child = this.insertRun({ botId: target.id, input: text, key: "private-message:" + callId,
        parentRunId: root.id, conversationId: chat, originMessageId: source.id,
        artifactIds: message.artifactIds, handoffInstruction: text, principal: { userId: sender.ownerId, appId: sender.appId } });
      this.db.run("INSERT INTO project_turns VALUES (?, ?)", child.id, this.botSession(chat, target.id, project));
      if (sender.groupId) return finish({ receipt: child.id, bot_id: target.id, state: child.state });
      this.addEvent(root.id, "waiting_child");
      return "waiting" as const;
    });
  }

  // Only an explicit attempt handle opts into waiting. A bare receipt stays a status lookup.
  joinPrivateReply(root: ClaimedRun, callId: string, parameters: Record<string, unknown>) {
    return this.db.transaction(() => {
      const current = this.db.get(`SELECT 1 FROM tool_calls tc JOIN runs r ON r.id = tc.run_id
        JOIN run_leases l ON l.run_id = r.id WHERE tc.id = ? AND r.id = ? AND l.id = ?
        AND tc.name = 'read_bot_reply' AND tc.binding = 'peer:reply' AND tc.attempt = r.execution_attempt
        AND tc.status = 'ready' AND r.state = 'running'`, callId, root.id, root.leaseId);
      if (!current || !this.tools.beginCall(callId)) throw Error("Reply lookup closed");
      const target = String(parameters.receipt);
      const id = target.split(":")[0]!;
      const child = this.runRecord(id);
      const reply = child && target === id + ":" + (child.attempt ?? 0) && this.canCreatePrivatePeer(root.id)
        && this.privateBotReply(root.id, id, parameters.project as string | undefined, parameters.bot_id as string | undefined);
      if (reply && this.activePrivateAssignments(root.id).some(row => row.receipt === id)) {
        this.db.run("INSERT INTO private_reply_waits VALUES (?, ?, ?)", callId, id, child.attempt ?? 0);
        this.addEvent(root.id, "waiting_child");
        return "waiting" as const;
      }
      const result = reply && isTerminal(reply.state) ? reply : { error: "unavailable" };
      if (!this.tools.finishCall(callId, "complete", JSON.stringify(result))) throw Error("Reply lookup closed");
      return "complete" as const;
    });
  }

  private resolvePrivateReaders(id: string) {
    this.db.run("DELETE FROM private_reply_waits WHERE call_id IN (SELECT id FROM tool_calls WHERE run_id = ?)", id);
    const readers = this.db.all<{call_id:string; reader:string; attempt:number}>(`
      SELECT w.call_id, r.id AS reader, w.attempt FROM private_reply_waits w
      JOIN tool_calls tc ON tc.id = w.call_id AND tc.status = 'executing'
      JOIN runs r ON r.id = tc.run_id AND tc.attempt = r.execution_attempt AND r.state = 'running'
      WHERE w.recipient_run = ?`, id);
    this.db.run("DELETE FROM private_reply_waits WHERE recipient_run = ?", id);
    for (const {call_id, reader, attempt} of readers) {
      const receipt = (this.runRecord(id)?.attempt ?? 0) === attempt && this.privateBotReply(reader, id);
      if (this.tools.finishCall(call_id, "complete", JSON.stringify(receipt || {error:"unavailable"})))
        this.addEvent(reader, "running");
    }
  }

  private resolvePeerWait(id: string) {
    this.resolvePrivateReaders(id);
    const wait = this.db.get<{ call: string; parent: string }>(`
      SELECT tc.id AS call, p.id AS parent FROM runs child
      JOIN runs p ON p.id = child.parent_run_id AND p.group_id IS NULL AND p.state = 'running'
      JOIN tool_calls tc ON tc.run_id = p.id AND tc.attempt = p.execution_attempt
      WHERE child.id = ? AND child.group_id IS NULL AND child.request_key = 'private-message:' || tc.id
        AND tc.name = 'send_bot_message' AND tc.status = 'executing'`, id);
    if (!wait) return;
    // Re-check the recipient, owner, project and source conversation before release.
    const receipt = this.privateBotReply(wait.parent, id);
    // Only the original sender can reconcile this attempt's owner updates.
    const scoped = receipt?.state === "succeeded" ? this.db.all<{id:string; input:string}>(`
      SELECT u.id, source.input FROM run_steering u JOIN runs child ON child.id = u.run_id
      JOIN runs parent ON parent.id = child.parent_run_id
      JOIN runs source ON source.id = substr(u.request_key, length(?) + 1)
      WHERE child.id = ? AND parent.id = ? AND u.attempt = child.execution_attempt
        AND u.request_key = ? || source.id
        AND source.owner_id = parent.owner_id AND source.bot_id = parent.bot_id
        AND source.conversation_id = parent.conversation_id AND source.group_id IS NULL
        AND source.application_id IS NULL ORDER BY u.rowid`,
      privateUpdatePrefix, id, wait.parent, privateUpdatePrefix) : [];
    const child = scoped.length ? this.runRecord(id) : undefined;
    // The coordinator needs the owner's actual change as well as what it
    // forwarded. Only this original sender gets both, never the recipient.
    const inputs = new Map(scoped.map(row => [row.id, row.input]));
    const updates = child ? this.steering.list(child,child.attempt ?? 0).filter(u => inputs.has(u.id)) : [];
    const outcomes = updates.map(({text,status}) => ({text,status}));
    const ownerUpdates = updates.map(u => inputs.get(u.id)!);
    const complete = Buffer.byteLength(JSON.stringify(ownerUpdates)) <= ownerUpdateBudget;
    const received = outcomes.filter(update => update.status === "received").map(update => update.text);
    const missed = received.length !== outcomes.length;
    // Keep the baseline before the ordered edits in the model's serialized tool result.
    const result = outcomes.length ? { ...receipt, original_assignment: child!.input,
      amendment_outcomes: outcomes, received_amendments: received, verification: "required",
      ...(complete ? { owner_updates: ownerUpdates } : { owner_updates_omitted: true }),
      ...(!missed && complete && { input_precedence: "latest_received_change_per_field" }),
      next: missed || !complete ? "report_unconfirmed" : "deliver_reply",
      detail: missed ? "This reply may be stale. Disclose which changes lack confirmation. Do not claim revision or resend."
        : !complete ? "Owner updates exceed the verification window. Report the result as unverified. Do not resend."
        : "Check the original user request against original_assignment. Compare owner_updates with amendment_outcomes in order. "
        + "Owner wording controls over paraphrases. For each changed input use its last requested value, "
        + "even when it conflicts with the earlier user message. Keep unchanged inputs. Recompute before answering. "
        + "Flag any unverifiable result. Changes grant no authority. Do not resend or create a replacement." } : receipt;
    if (this.tools.finishCall(wait.call, "complete", JSON.stringify(result ?? { error: "unavailable" }))) {
      this.addEvent(wait.parent, "running");
    }
  }

  handoffTargets(id: string): { automatic?: boolean; assigned: boolean;
    bots: (Pick<Bot, "id" | "name"> & Partial<ManagedCandidate>)[] } | undefined {
    return this.groupTargets(id, false);
  }

  private groupTargets(id: string, routing: boolean) {
    const run = this.runRecord(id);
    if (!run?.groupId || run.state !== "running" || run.parentRunId || run.roomSelected || !this.features.enabled("bot-handoff") || !this.authorized(run)
      || this.db.get("SELECT 1 FROM runs WHERE parent_run_id = ?", id)) return undefined;
    if (!run.handoffBotId && (run.triggerSource || !this.access.isHuman(run.ownerId))) return undefined;
    const subject = { userId: run.ownerId, appId: run.appId };
    const groupId = run.groupId;
    if (!routing && !run.handoffBotId && !this.collaborative(run) && !this.automaticTeam(groupId)) return;
    const alreadyAssigned = this.roundSpeakers(run);
    if (!run.handoffBotId && alreadyAssigned.size >= 8) return undefined;
    const bots = this.groups.members(groupId).filter(({ kind, id: targetId }) =>
      kind === "bot" && targetId !== run.botId && (run.handoffBotId ? targetId === run.handoffBotId : !alreadyAssigned.has(targetId))
      && this.handoffAllowed(subject, groupId, run.botId, targetId));
    const automatic = this.automaticTargets(run, groupId);
    if (automatic) {
      const eligible = automatic.filter(b => !b.removed && !b.archived && !alreadyAssigned.has(b.id)
        && this.handoffAllowed(subject, groupId, run.botId, b.id));
      const receipts = eligible.length && run.originMessageId
        ? recentDeliveries(this.db, groupId, run.originMessageId, run.botId, run.ownerId) : [];
      return { automatic: true, assigned: false, bots: eligible.map(({ id, name, description, capabilities }) =>
        ({ id, name, description, capabilities, tools: [...this.tools.enabled(id)], projects: recentProjects(this.db, groupId, id),
           deliveries: receipts.filter(r => r.bot === id).map(({project, resume_from}) => ({project, resume_from})) })) };
    }
    return { assigned: !!run.handoffBotId, bots: bots.map(({ id, name }) => ({ id, name })) };
  }

  completeDelegation(id: string, callId: string, delegation: Delegation): boolean {
    return this.db.transaction(() => {
      const run = this.runRecord(id);
      // Keep the tool inventory stable across pauses, but enforce the decision at commit.
      if (run && this.agentState.roomMode(run) === "direct") return false;
      const targets = run && this.handoffTargets(id);
      // Resolve again under the write lock. Two callers can both have seen an empty roster.
      const automatic = run?.groupId && targets?.automatic ? this.automaticTargets(run, run.groupId) : undefined;
      const native = run && this.agentState.roomMode(run) === "native";
      const continuation = native ? delegation.resumeFrom : run && this.agentState.roomMode(run, ":continue");
      if (!native && delegation.resumeFrom !== undefined) return false;
      const project = automatic && typeof delegation.project === "string" ? roleKey(delegation.project) : "";
      // These references are recomputed by handoffTargets under the write lock,
      // never trusted from an earlier tool offer or the model's own roster.
      const prior = continuation && targets?.bots.find(b => b.id === delegation.botId)
        ?.deliveries?.find(d => d.resume_from === continuation)?.project;
      // A delivery selection and the actual tool call must agree. Neither may
      // silently retarget the other, even when both projects use the same Bot.
      if (run && continuation !== undefined && (!project ||
          project !== (prior || this.continuationProject(run, delegation.botId, continuation)))) {
        this.tools.finishCall(callId, "failed", "No handoff. Use the same delivery, Bot and project from this conversation.");
        return false;
      }
      if (run?.groupId && run.originMessageId && native && typeof continuation === "string" &&
          !matchesReplySession(this.db, run.groupId, run.originMessageId, run.ownerId, continuation,
            { project, reference: delegation.requestProject,
              alternatives: targets?.bots.flatMap(bot => bot.deliveries?.map(d => d.project) ?? []) })) {
        this.tools.finishCall(callId, "failed",
          "No handoff. Check the current request and quoted turn. Supply request_project verbatim with its matching public delivery. Use an empty string only for an unnamed revision. Ask the user to reply to the intended delivery if another label is only a caption.");
        return false;
      }
      const creating = automatic && delegation.botId === "new";
      const staged = creating && !delegation.role && this.db.get<{ parameters: string }>(
        "SELECT parameters FROM tool_calls WHERE run_id = ? AND attempt = ? AND name = 'ensure_bot' AND status = 'complete' ORDER BY rowid DESC LIMIT 1",
        id, run?.attempt ?? 0);
      const profile = creating ? parseRole(delegation.role ?? (staged && JSON.parse(staged.parameters).role)) : undefined;
      const known = profile && automatic?.find(b => !b.archived && sameRole(b, profile));
      const recipient = profile ? known?.id ?? randomUUID() : delegation.botId;
      if (native && automatic && run?.groupId && continuation === undefined && targets?.bots.some(b => b.id === recipient)
          && this.db.get("SELECT 1 FROM bot_sessions WHERE conversation_id = ? AND bot_id = ? AND project = ?",
            run.groupId, recipient, project)) {
        this.tools.finishCall(callId, "failed",
          "No handoff. Use resume_from for a matching delivery or choose a distinct project label for new work.");
        return false;
      }
      const available = run?.groupId
        && (continuation === undefined || !!automatic)
        && (!automatic || !!project && project.length <= 100 && !/[\x00-\x1f]/u.test(project))
        && (!creating || !!profile) && (!delegation.role || creating)
        && (profile && !known ? automatic && automatic.filter(b => !b.archived).length < 32
          && this.handoffAllowed({ userId: run.ownerId, appId: run.appId }, run.groupId, run.botId, recipient)
          : targets?.bots.some(({ id: targetId }) => targetId === recipient));
      const allowedFiles = available ? new Set([...this.tools.artifacts(id, true), ...this.authorizedInputArtifacts(id)].map(({ id }) => id)) : new Set<string>();
      if (!run?.groupId || !available || delegation.artifactIds.some((file) => !allowedFiles.has(file))) {
        this.tools.finishCall(callId, "failed", creating && !staged && !delegation.role
          ? "No assignment was made. For bot_id=new supply role inline with name, description, instructions and capabilities. Keep the same project and task. Do not select an unrelated Bot."
          : "Delegation target or selected artifact is unavailable to this task.");
        return false;
      }
      if (!this.db.get("SELECT 1 FROM tool_calls WHERE id = ? AND run_id = ? AND attempt = ? AND name = 'delegate'",
        callId, id, run.attempt ?? 0) || !this.tools.finishCall(callId, "complete", "Delegation accepted.")) return false;
      if (automatic) {
        if (profile && !known) {
          const requested = profile.required_tools ?? [];
          const enabled = this.tools.enabled(run.botId);
          const grants = requested.filter(name => enabled.has(name) &&
            ["get_utc_time", "ask_user", "save_text_artifact"].includes(name));
          this.insertBot(profile.name, profile.instructions, run.ownerId, null, grants, false, undefined, recipient);
          this.db.run("INSERT INTO automatic_teammates VALUES (?, ?, ?, ?)", run.ownerId, run.botId, "role:" + recipient, recipient);
          this.db.run("INSERT INTO managed_roles VALUES (?, ?, ?, ?)", recipient, profile.description,
            JSON.stringify(profile.capabilities), JSON.stringify(requested));
        }
        if (!this.groups.hasMember(run.groupId, "bot", recipient)) this.groups.joinInTransaction(run.groupId, "bot", recipient);
      }
      if (!run.handoffBotId && delegation.publicReply && !containsRoomProtocol(delegation.publicReply)) {
        this.deliverReply(this.deliveries.prepare(id, run.groupId, null), this.publicTeamText(run, delegation.publicReply));
      }
      const child = this.startHandoff(run, { ...delegation, botId: recipient });
      if (automatic) {
        const session = this.botSession(run.groupId, recipient, project);
        this.db.run("INSERT INTO project_turns VALUES (?, ?)", child.id, session);
      }
      this.interruptTools(id);
      return true;
    });
  }

  retryHandoff(runId: string, key: string, principal: Principal, expectedAttempt?: number): { run: Run; created: boolean } | "unavailable" | undefined {
    return this.db.transaction(() => {
      const child = this.runRecord(runId);
      if (!child || child.ownerId !== principal.userId || !this.visibleRun(runId, principal)) return undefined;
      if (this.db.get("SELECT 1 FROM run_retries WHERE kind = 'handoff' AND run_id = ? AND request_key = ?", runId, key)) {
        return { run: this.getRun(runId)!, created: false };
      }
      const attempt = child.attempt ?? 0;
      if (expectedAttempt !== undefined && expectedAttempt !== attempt) {
        return expectedAttempt < attempt ? { run: this.getRun(runId)!, created: false } : "unavailable";
      }
      const parent = this.handoffRetryParent(child);
      if (!parent) return "unavailable";
      this.db.cached("INSERT INTO run_retries VALUES (?, 'handoff', ?)").run(runId, key);
      const restart = this.db.cached(`UPDATE runs SET state = ?, error = NULL, output = NULL, desktop_revision = NULL,
        execution_attempt = execution_attempt + 1 WHERE id = ?`);
      restart.run("running", parent.id);
      restart.run("queued", runId);
      this.addEvent(parent.id, "waiting_child");
      this.addEvent(runId, "queued");
      return { run: this.getRun(runId)!, created: true };
    });
  }

  private mayRetryHandoff(run: SummaryRow, principal: Principal): boolean {
    if ((run.state !== "failed" && run.state !== "interrupted") || run.ownerId !== principal.userId) return false;
    const child = this.runRecord(run.id);
    return !!child && !!this.handoffRetryParent(child);
  }

  private handoffRetryParent(child: RunRecord): RunRecord | undefined {
    const interruptedByHost = child.state === "interrupted" &&
      (child.error === "host_restarted" || child.error === "worker_disconnected" || child.error === "worker_timeout");
    if (!child.parentRunId || (child.state !== "failed" && !interruptedByHost) || this.blockedExecution(child)
      || !this.authorized(child) || child.desktopInputStarted || this.tools.hasNonReplayableCalls(child.id)) return undefined;
    const parent = this.runRecord(child.parentRunId);
    if (parent?.state !== child.state || this.blockedExecution(parent) || !this.authorized(parent)) return undefined;
    // A plain execution failure can be retried while the old continuation is discarded.
    // Claiming the retry still requires the child's previous lease to be released.
    if (child.error !== "execution_failed"
      && this.db.get("SELECT 1 FROM run_leases WHERE run_id IN (?, ?)", child.id, parent.id)) return undefined;
    return parent;
  }

  private mayRetryAutomation(run: Pick<Run, "id" | "state" | "triggerSource">, principal: Principal): boolean {
    if (!run.triggerSource || (run.state !== "failed" && run.state !== "interrupted")
      || !this.automationRecoveryScope(run.triggerSource, principal) || !this.canManageRun(run.id, principal.userId)) return false;
    const record = this.runRecord(run.id);
    return !!record && this.automationRetryAvailable(record);
  }

  private automationRecoveryScope(source: AutomationSource, principal: Principal): boolean {
    return principal.scopes.includes("bots") && (source !== "composio" || principal.scopes.includes("connections"));
  }

  private automationRetryAvailable(run: RunRecord): boolean {
    // Ordinary failures discard a specific continuation. Claiming the retry still waits for the old lease.
    return !!run.triggerSource && (run.state === "failed" || run.state === "interrupted")
      && !run.parentRunId && !run.childRunId && !run.desktopInputStarted && run.error !== "tool_outcome_unknown"
      && this.features.enabled(automationFeature[run.triggerSource])
      && this.authorized(run) && this.canConfigureAutomation({ userId: run.ownerId, appId: run.appId }, run.botId, run)
      && !this.tools.hasNonReplayableCalls(run.id)
      && (run.error === "execution_failed" || !this.db.get("SELECT 1 FROM run_leases WHERE run_id = ?", run.id));
  }

  retryAutomation(runId: string, key: string, principal: Principal, expectedAttempt?: number): { run: Run; created: boolean } | "unavailable" | undefined {
    return this.db.transaction(() => {
      const run = this.runRecord(runId);
      if (!run?.triggerSource || !this.automationRecoveryScope(run.triggerSource, principal)
        || !this.canManageRun(runId, principal.userId) || !this.visibleRun(runId, principal)) return undefined;
      if (this.db.get("SELECT 1 FROM run_retries WHERE kind = 'automation' AND run_id = ? AND request_key = ?", runId, key)) {
        return { run: this.getRun(runId)!, created: false };
      }
      const attempt = run.attempt ?? 0;
      if (expectedAttempt !== undefined && expectedAttempt !== attempt) {
        return expectedAttempt < attempt ? { run: this.getRun(runId)!, created: false } : "unavailable";
      }
      if (!this.automationRetryAvailable(run)) return "unavailable";
      this.db.cached("INSERT INTO run_retries VALUES (?, 'automation', ?)").run(runId, key);
      this.db.cached(`UPDATE runs SET state = 'queued', output = NULL, error = NULL, desktop_revision = NULL,
        execution_attempt = execution_attempt + 1 WHERE id = ?`).run(runId);
      this.addEvent(runId, "queued");
      return { run: this.getRun(runId)!, created: true };
    });
  }

  private continuationProject(run: RunRecord, recipient: string, messageId: unknown): string {
    if (typeof messageId !== "string" || !run.groupId) return "";
    const context = this.agentGroupContext(run, { includeDeliveries: true });
    if (!context || !("deliveredMessageIds" in context) || !context.deliveredMessageIds?.includes(messageId)) return "";
    // The delegate call still has to pass the normal current-grant checks.
    // A changed label cannot create a session or retarget another Bot here.
    return this.db.get<{ project: string }>(`
      SELECT s.project FROM messages m JOIN project_turns p ON p.run_id = m.run_id
      JOIN bot_sessions s ON s.id = p.session_id
      WHERE m.id = ? AND s.bot_id = ? AND s.conversation_id = ?
    `, messageId, recipient, run.groupId)?.project ?? "";
  }

  private botSession(conversation: string, bot: string, project = "") {
    this.db.cached("INSERT INTO bot_sessions VALUES (?, ?, ?, ?) ON CONFLICT (conversation_id, bot_id, project) DO NOTHING")
      .run(randomUUID(), conversation, bot, project);
    return this.db.get<{ id: string }>(
      "SELECT id FROM bot_sessions WHERE conversation_id = ? AND bot_id = ? AND project = ?", conversation, bot, project)!.id;
  }

  private startHandoff(run: RunRecord, delegation: Omit<Delegation, "instruction"> & { instruction?: string }) {
    const child = this.insertRun({
      groupId: run.groupId, originMessageId: run.originMessageId, originConnectionId: run.originConnectionId,
      botId: delegation.botId, input: run.input, parentRunId: run.id, key: `handoff:${run.id}`,
      handoffText: delegation.summary, handoffInstruction: delegation.instruction, artifactIds: delegation.artifactIds,
      triggerSource: run.triggerSource, triggerName: run.triggerName,
      principal: { userId: run.ownerId, appId: run.appId },
    });
    this.clearRunOutput(run.id);
    this.addEvent(run.id, "waiting_child");
    return child;
  }

  executionContext(id: string): Pick<ExecutionRequest, "handoff" | "inputArtifacts" | "quotedMessage" | "teamDrafts">
    & { delegatedInput?: string; missingInputArtifacts?: true } {
    const run = this.runRecord(id);
    if (!run) return {};
    const files = this.tools.inputArtifacts(id);
    const artifacts = this.filterInputArtifacts(run, files).map(artifactReference);
    if (artifacts.length !== files.length) return { missingInputArtifacts: true };
    const inputs: Pick<ExecutionRequest, "inputArtifacts" | "teamDrafts"> = artifacts.length ? { inputArtifacts: artifacts } : {};
    const drafts = this.groupTeam.drafts(id, (draftId) => {
      const draft = this.runRecord(draftId);
      return !!draft && this.authorized(draft);
    });
    if (drafts.length) inputs.teamDrafts = drafts;
    const sender = run.conversationId && !run.groupId && this.privateBotSender(run.id);
    if (sender) return { ...inputs, delegatedInput: JSON.stringify({
      from_bot: sender.name, message: run.input,
      ...(sender.personal && { reply_guidance: "Answer for our shared owner. Use your own available history and memory tools when relevant."
        + " Stop once supported. Distinguish your own work from information supplied by others. Preserve exact values. Return only requested facts, without internal IDs or unrelated details. Report missing evidence honestly." }),
    }) };
    if (run.parentRunId && run.handoffText !== null) {
      const parent = this.getRun(run.parentRunId)!;
      return { ...inputs, handoff: { fromBotId: parent.botId, output: run.handoffText },
        ...(run.handoffInstruction ? { delegatedInput: run.handoffInstruction } : {}) };
    }
    if (!run.originMessageId) return inputs;
    const conversationId = run.groupId ?? run.conversationId;
    const quotedMessage = conversationId && this.conversations.quotedMessage(conversationId, run.originMessageId);
    return quotedMessage ? { ...inputs, quotedMessage } : inputs;
  }

  // A native CLI may write to its session before it fails. Never reuse an
  // interrupted turn. Only successful settlement can restore the binding.
  takeHarnessSession(key: string) {
    return this.db.get<{ data: string }>("DELETE FROM harness_sessions WHERE scope = ? RETURNING data", key)?.data;
  }

  finish(id: string, state: "succeeded" | "failed" | "interrupted", output: string | null, error: string | null,
         options?: { memoryCommand?: boolean; failureStage?: RunFailureStage; releaseLeaseId?: string;
           harness?: { key: string; data: string }; attachments?: SavedArtifact[] }): void {
    this.db.transaction(() => {
      const run = this.runRecord(id);
      if (run?.state !== "running" && run?.state !== "waiting_user" && run?.state !== "waiting_computer") return;
      if (options?.releaseLeaseId && !this.db.cached("DELETE FROM run_leases WHERE run_id = ? AND id = ?")
        .run(id, options.releaseLeaseId).changes) return;
      if (!this.authorized(run)) {
        this.settle(run, "failed", null, "execution_authorization_revoked");
        return;
      }
      if (options?.memoryCommand) this.db.cached("UPDATE runs SET memory_command = 1 WHERE id = ?").run(id);
      if (state === "succeeded") {
        for (const file of options?.attachments ?? []) this.tools.registerArtifact(file, file.sha256);
      }
      this.conclude(run, state, output, error, options?.failureStage);
      if (options?.harness && this.getRun(id)?.state === "succeeded") {
        this.db.cached("INSERT OR REPLACE INTO harness_sessions VALUES (?, ?, ?)")
          .run(options.harness.key, id, options.harness.data);
      }
    });
  }

  private reviewTeamDraft(run: RunRecord, output: string) {
    const task = this.groupTeam.task(run.id);
    const planner = this.policies.teamPlanner;
    if (!task || !planner) return;
    let review: ReturnType<NonNullable<GroupTeamPlanner["review"]>>;
    try {
      review = planner.review?.({ botId: run.botId, instruction: run.input, output, revision: task.revision })
        ?? { action: "accept" };
    } catch { review = { action: "reject" }; }
    if (review.action === "accept") this.groupTeam.decide(run.id, "accepted");
    else if (review.action === "revise" && task.revision === 0 && typeof review.instruction === "string"
      && review.instruction.trim() && review.instruction.length <= 12_000) {
      const next = this.insertRun({
        botId: run.botId, input: review.instruction, key: `team-revision:${run.id}`,
        principal: { userId: run.ownerId, appId: run.appId },
      });
      this.groupTeam.record(task.coordinatorId, next.id, planner, JSON.parse(task.tools) as string[], 1);
      this.groupTeam.decide(run.id, "superseded");
    } else this.groupTeam.decide(run.id, "rejected");
  }

  // Keep the machine receipt in the tool ledger. Only the automatic
  // coordinator's public presentation is filtered. Do not mask arbitrary
  // UUIDs, numbers or codes the owner supplied in this request.
  private publicTeamText(run: RunRecord, text: string, previous?: string): string {
    if (!run.groupId || run.parentRunId || !run.originMessageId || !text
        || this.automaticTeam(run.groupId)?.homeId !== run.botId) return text;
    const refs = new Set(recentDeliveries(this.db, run.groupId, run.originMessageId, run.botId, run.ownerId)
      .flatMap(row => [row.resume_from, row.bot]));
    const calls = this.db.all<{ receipt: string | null }>(`
      SELECT CASE WHEN json_valid(content) THEN json_extract(content, '$.receipt') END AS receipt
      FROM tool_calls WHERE run_id = ? AND attempt = ? AND status = 'complete' AND
        ((name = 'send_bot_message' AND binding = 'peer:send') OR
         (name = 'read_bot_reply' AND binding = 'peer:reply'))
    `, run.id, run.attempt ?? 0);
    for (const {receipt} of calls) if (typeof receipt === "string") refs.add(receipt);
    return visibleReferences(text, run.input, refs, previous);
  }

  private unconfirmedReply(run: RunRecord): boolean {
    return !!run.groupId && !run.parentRunId && !run.childRunId && !run.handoffBotId
      && this.automaticTeam(run.groupId)?.homeId === run.botId
      && (this.agentState.roomMode(run) === "delegate" || this.tools.attemptedDelegation(run.id, run.attempt ?? 0));
  }

  private conclude(run: RunRecord, state: "succeeded" | "failed" | "interrupted", output: string | null, error: string | null,
                   stage?: RunFailureStage): void {
    if (state === "succeeded" && output && run.groupId && (containsRoomProtocol(output) || this.unconfirmedReply(run))) {
      this.settle(run, "failed", null, "handoff_invalid");
      return;
    }
    if (state === "succeeded" && output && run.groupId) output = this.publicTeamText(run, output);
    if (state === "succeeded" && output && !run.groupId) this.reviewTeamDraft(run, output);
    if (state === "succeeded" && output && run.groupId && run.handoffBotId) {
      if (!this.groups.hasMember(run.groupId, "bot", run.handoffBotId)) {
        this.settle(run, "failed", null, "handoff_bot_unavailable");
        return;
      }
      if (!this.handoffAllowed({ userId: run.ownerId, appId: run.appId }, run.groupId, run.botId, run.handoffBotId)) {
        this.settle(run, "failed", null, "handoff_policy_denied");
        return;
      }
      if (this.tools.attemptedDelegation(run.id, run.attempt ?? 0)) {
        this.settle(run, "failed", null, "handoff_invalid");
        return;
      }
      this.startHandoff(run, { botId: run.handoffBotId, artifactIds: [],
        summary: output.length > 12_000 ? output.slice(0, 11_970).toWellFormed() + "\n[Handoff output shortened]" : output });
      if (this.tools.pause(run.id)) this.interruptTools(run.id);
      return;
    }
    this.settle(run, state, output, error, false, stage);
    if (state === "succeeded" && output && run.groupId) {
      const delivery = this.deliveries.prepare(run.id, run.groupId, null);
      if (this.features.enabled("group-chat") && this.deliverReply(delivery, output).status === "published") {
        this.inviteSpeakers(run, output);
      }
    }
    if (state === "succeeded" && output && !run.groupId) {
      const bot = this.runBot(run.id);
      if (bot && run.conversationId) this.conversations.insert({ conversationId: run.conversationId, authorKind: "bot", authorId: bot.id,
        authorName: bot.name, text: output, runId: run.id, artifacts: this.tools.artifacts(run.id, true).map(artifactReference) });
    }
    if (state === "succeeded" && output && (!run.groupId || this.groupCapture)) {
      const captureImplementation = this.memoryCaptureImplementation;
      const captureSource = captureImplementation && this.memoryCaptureSource(run.id);
      if (captureImplementation && captureSource && eligibleStatements(captureSource.message, !!captureSource.groupId).length) {
        const job = this.db.cached("INSERT OR IGNORE INTO memory_capture_jobs (run_id, implementation, available_at) VALUES (?, ?, ?)")
          .run(run.id, captureImplementation, Date.now());
        if (job.changes) this.db.eventChanged("memory-capture");
      }
    }
  }

  timeZone(userId: string, appId: string | null, botId: string): string | null {
    return this.db.get<{ zone: string }>("SELECT zone FROM bot_time_zones WHERE user_id = ? AND app = ? AND bot_id = ?",
      userId, appId ?? "", botId)?.zone ?? null;
  }

  setTimeZone(userId: string, appId: string | null, botId: string, zone: string | null) {
    if (zone === null) this.db.cached("DELETE FROM bot_time_zones WHERE user_id = ? AND app = ? AND bot_id = ?")
      .run(userId, appId ?? "", botId);
    else this.db.cached("INSERT OR REPLACE INTO bot_time_zones VALUES (?, ?, ?, ?)").run(userId, appId ?? "", botId, zone);
  }

  location(userId: string, appId: string | null, botId: string): SavedLocation | null {
    const row = this.db.get<{ data: string }>("SELECT data FROM location_grants WHERE user_id = ? AND app = ? AND bot_id = ?", userId, appId ?? "", botId);
    return row ? JSON.parse(row.data) : null;
  }

  setLocation(userId: string, appId: string | null, botId: string, location: SavedLocation | null) {
    if (!location) this.db.cached("DELETE FROM location_grants WHERE user_id = ? AND app = ? AND bot_id = ?").run(userId, appId ?? "", botId);
    else this.db.cached("INSERT OR REPLACE INTO location_grants VALUES (?, ?, ?, ?)").run(userId, appId ?? "", botId, JSON.stringify(location));
  }

  ownerMemory(userId: string, appId: string | null = null) {
    const row = this.db.get<{ capture: number | null; preference: string; audience: string | null }>(
      "SELECT capture, preference, audience FROM owner_memory WHERE user_id = ? AND app = ?", userId, appId ?? "");
    return { capture: row?.capture == null ? null : !!row.capture, preference: row?.preference ?? "",
      ...(row?.audience && { preferenceBotIds: JSON.parse(row.audience) as string[] }) };
  }

  updateOwnerMemory(userId: string, patch: { capture?: boolean; preference?: string; preferenceBotIds?: string[] | null }, appId: string | null = null) {
    return this.db.transaction(() => {
      this.db.cached("INSERT OR IGNORE INTO owner_memory (user_id, app) VALUES (?, ?)").run(userId, appId ?? "");
      if (patch.preferenceBotIds !== undefined) {
        this.db.cached("UPDATE owner_memory SET audience = ? WHERE user_id = ? AND app = ?")
          .run(patch.preferenceBotIds === null ? null : JSON.stringify(patch.preferenceBotIds), userId, appId ?? "");
      }
      if (patch.preference !== undefined) this.db.cached("UPDATE owner_memory SET preference = ? WHERE user_id = ? AND app = ?")
        .run(patch.preference, userId, appId ?? "");
      if (patch.capture !== undefined) {
        if (patch.capture) {
          this.db.cached(`UPDATE owner_memory SET capture_after = (SELECT COALESCE(MAX(sequence), 0) FROM messages),
            capture_after_event = (SELECT COALESCE(MAX(id), 0) FROM events)
            WHERE user_id = ? AND app = ? AND capture = 0`).run(userId, appId ?? "");
        }
        this.db.cached("UPDATE owner_memory SET capture = ? WHERE user_id = ? AND app = ?").run(Number(patch.capture), userId, appId ?? "");
        if (!patch.capture) this.cancelCaptureJobs("owner_id", userId, appId);
      }
      return this.ownerMemory(userId, appId);
    });
  }

  private personalBot(botId: string, userId: string): boolean {
    return this.ownsBot(botId, userId) && this.access.isHuman(userId)
      && !this.db.get("SELECT 1 FROM bot_shares WHERE bot_id = ? AND revoked_at IS NULL", botId)
      && !this.db.get(`SELECT 1 FROM conversation_members m JOIN groups g ON g.id = m.conversation_id
        WHERE m.kind = 'bot' AND m.member_id = ? AND m.left_at IS NULL`, botId);
  }

  memoryEnabled(botId: string): boolean {
    return !!this.db.get(`SELECT 1 FROM bots b LEFT JOIN bot_memory_policy p ON p.bot_id = b.id
      WHERE b.id = ? AND COALESCE(p.paused, 0) = 0`, botId);
  }

  // Group history uses message sequences. Other runs use the first event, including hosted runs without a message.
  // Completion time is insufficient: an old run can finish after learning resumes.
  private resumeBotCapture(botId: string, groupOnly = false) {
    this.db.cached(`INSERT INTO bot_memory_policy (bot_id, capture_after, capture_after_event)
      VALUES (?, (SELECT COALESCE(MAX(sequence), 0) FROM messages), CASE WHEN ? THEN 0 ELSE (SELECT COALESCE(MAX(id), 0) FROM events) END)
      ON CONFLICT(bot_id) DO UPDATE SET capture_after = excluded.capture_after,
        capture_after_event = MAX(capture_after_event, excluded.capture_after_event)`).run(botId, Number(groupOnly));
  }

  // Start from pending work. Building a list of every historical run for a
  // single Bot can evict the entire hot page set even when the queue is empty.
  private cancelCaptureJobs(scope: "bot_id" | "group_id" | "owner_id", id: string, app?: string | null) {
    const match = scope === "owner_id" ? "owner_id = ? AND application_id IS ?" : `${scope} = ?`;
    this.db.cached(`DELETE FROM memory_capture_jobs WHERE EXISTS (
      SELECT 1 FROM runs WHERE id = memory_capture_jobs.run_id AND ${match}
    )`).run(id, ...(scope === "owner_id" ? [app ?? null] : []));
  }

  setMemoryEnabled(botId: string, enabled: boolean) {
    this.db.transaction(() => {
      if (enabled && !this.memoryEnabled(botId)) this.resumeBotCapture(botId);
      this.db.cached(`INSERT INTO bot_memory_policy (bot_id, paused) VALUES (?, ?)
        ON CONFLICT(bot_id) DO UPDATE SET paused = excluded.paused`).run(botId, Number(!enabled));
      if (!enabled) this.cancelCaptureJobs("bot_id", botId);
    });
  }

  ownerPreference(scope: ToolScope) {
    if (!this.memoryEnabled(scope.botId)) return;
    if (!scope.conversationId || scope.groupId || scope.hostExecution || scope.triggerSource
      || this.isTeamDraft(scope.runId) || !this.personalBot(scope.botId, scope.userId)) return;
    const policy = this.ownerMemory(scope.userId, scope.appId);
    if (policy.preferenceBotIds && !policy.preferenceBotIds.includes(scope.botId)) return;
    return policy.preference || undefined;
  }

  get scopedGroupMemory() { return this.policies.scopedGroupMemory === true; }

  groupMemoryCaptureEnabled(botId: string, appId: string | null): boolean {
    return this.groupCapture && this.features.enabled("group-chat") && this.captureAllowed(botId, appId, "group");
  }

  memoryCaptureEnabled(botId: string, appId: string | null = null, explicitOnly = false): boolean {
    return this.captureAllowed(botId, appId, explicitOnly ? "explicit" : "private");
  }

  private captureAllowed(botId: string, appId: string | null, mode: "private" | "group" | "explicit") {
    const explicitOnly = mode !== "private";
    const bot = this.db.get<{ owner: string; harness: string | null; optedIn: number | null; personal: number | null }>(`
      SELECT b.owner_id AS owner, b.harness_id AS harness, p.capture_override AS optedIn, p.personal
      FROM bots b LEFT JOIN bot_memory_policy p ON p.bot_id = b.id
      WHERE b.id = ? AND p.paused IS NOT 1 AND p.capture_override IS NOT 0`, botId);
    // Local adapters opt into extraction separately. Never extract their group or hosted turns.
    if (!bot || (bot.harness && explicitOnly)) return false;
    const { capture } = this.ownerMemory(bot.owner, appId);
    if (capture === false) return false;
    if (mode === "group" && this.scopedGroupMemory) return this.access.isHuman(bot.owner);
    return bot.optedIn === 1 || (!explicitOnly && ((!bot.harness && capture === true) || bot.personal === 1)
      && this.personalBot(botId, bot.owner));
  }

  setMemoryCapture(botId: string, enabled: boolean): void {
    this.db.transaction(() => {
      const previous = this.db.get<{ value: number | null }>(
        "SELECT capture_override AS value FROM bot_memory_policy WHERE bot_id = ?", botId)?.value;
      if (previous !== Number(enabled)) {
        this.db.cached(`INSERT INTO bot_memory_policy (bot_id, capture_override) VALUES (?, ?)
          ON CONFLICT(bot_id) DO UPDATE SET capture_override = excluded.capture_override`).run(botId, Number(enabled));
      }
      if (!enabled) {
        this.cancelCaptureJobs("bot_id", botId);
      } else if (previous === 0) this.resumeBotCapture(botId);
      else if (previous !== 1 && !this.scopedGroupMemory) this.resumeBotCapture(botId, true);
    });
  }

  privateCaptureStatus(runId: string) {
    const run = this.runRecord(runId);
    if (!this.features.privateSpecialists || !run || run.state !== "running" || !run.conversationId
        || run.groupId || run.appId !== null || run.parentRunId || run.triggerSource || run.originConnectionId
        || !run.originMessageId || !this.memoryEnabled(run.botId) || !this.authorized(run)
        || !this.access.isHuman(run.ownerId) || !this.ownsBot(run.botId,run.ownerId)) return;
    const message = this.conversations.message(run.conversationId,run.originMessageId);
    if (message?.authorKind !== "user" || message.authorId !== run.ownerId || message.source !== "chat") return;
    if (!this.memoryCaptureImplementation || !this.memoryCaptureEnabled(run.botId))
      return {current:"disabled",pending_previous:false};
    const eligible = !message.artifacts?.length && !message.replyTo
      && !this.db.get("SELECT 1 FROM run_steering WHERE run_id = ?",runId)
      && this.db.get(`SELECT 1 ${captureWindow} AND r.id = ?`,runId);
    const pending = this.db.get(`SELECT 1 FROM memory_capture_jobs j JOIN runs prior ON prior.id = j.run_id
      WHERE prior.bot_id = ? AND prior.owner_id = ? AND prior.group_id IS NULL AND prior.application_id IS NULL
        AND j.implementation = ? AND prior.rowid < (SELECT rowid FROM runs WHERE id = ?) LIMIT 1`,
      run.botId,run.ownerId,this.memoryCaptureImplementation,runId);
    return {current:eligible ? "review_after_success" : "ineligible",pending_previous:!!pending};
  }

  configureMemoryCapture(implementation: ContextStrategy, groupCapture = false): void {
    this.groupCapture = groupCapture;
    this.memoryCaptureImplementation = JSON.stringify([implementation.id, implementation.version]);
  }

  claimMemoryCapture(idleMs = 0): MemoryCaptureJob | undefined {
    if (!this.memoryCaptureImplementation || !this.db.hasTable("memory_capture_jobs")) return undefined;
    const now = Date.now();
    return this.db.get<MemoryCaptureJob>(`
      -- Capture jobs appear only at completion. Materialize the small active
      -- set once instead of scanning the Bot's entire private history per job.
      WITH pending AS MATERIALIZED (
        SELECT r.rowid AS run_order, r.bot_id, r.group_id, r.owner_id, m.sequence ${captureWindow}
          AND r.state IN ('queued', 'running')
          AND COALESCE(b.paused, 0) = 0 AND COALESCE(o.capture, 1) = 1
          AND b.capture_override IS NOT 0
          AND (m.id IS NULL OR (m.author_kind = 'user' AND m.author_id = r.owner_id
            AND m.reply_to_id IS NULL AND m.attachments = '[]'))
          AND NOT EXISTS (SELECT 1 FROM run_steering WHERE run_id = r.id)
      )
      UPDATE memory_capture_jobs SET lease = ?, attempts = attempts + 1, available_at = ?
      WHERE run_id = (
        SELECT candidate.run_id FROM memory_capture_jobs candidate JOIN runs run ON run.id = candidate.run_id
        WHERE candidate.implementation = ? AND candidate.available_at <= ? AND NOT EXISTS (
          SELECT 1 FROM memory_capture_jobs active JOIN runs owner ON owner.id = active.run_id
          WHERE (owner.bot_id = run.bot_id OR owner.group_id = run.group_id)
            AND active.lease IS NOT NULL AND active.available_at > ?
        )
        AND NOT EXISTS (
          SELECT 1 FROM pending p WHERE p.owner_id = run.owner_id AND p.group_id IS run.group_id
            AND ((run.group_id IS NULL AND p.bot_id = run.bot_id AND p.run_order < run.rowid)
              OR (run.group_id IS NOT NULL AND p.sequence < (SELECT sequence FROM messages WHERE id = run.origin_message_id)))
        )
        AND NOT EXISTS (
          SELECT 1 FROM memory_capture_jobs older CROSS JOIN runs prior ON prior.id = older.run_id
          WHERE run.group_id IS NULL AND prior.group_id IS NULL AND prior.bot_id = run.bot_id
            AND prior.rowid < run.rowid AND older.implementation = candidate.implementation
            AND NOT EXISTS (SELECT 1 FROM run_steering WHERE run_id = prior.id)
        )
        AND NOT EXISTS (
          SELECT 1 FROM memory_capture_jobs older JOIN runs prior ON prior.id = older.run_id
          JOIN messages a ON a.id = prior.origin_message_id JOIN messages b ON b.id = run.origin_message_id
          WHERE prior.group_id = run.group_id AND older.implementation = candidate.implementation AND a.sequence < b.sequence
            AND NOT EXISTS (SELECT 1 FROM run_steering WHERE run_id = prior.id)
        )
        AND NOT EXISTS (SELECT 1 FROM run_steering WHERE run_id = candidate.run_id)
        AND (? = 0 OR NOT EXISTS (
          SELECT 1 FROM runs recent LEFT JOIN messages response ON response.run_id = recent.id
          WHERE recent.bot_id = run.bot_id AND (recent.state IN ('queued', 'running') OR response.at > ?)
        ))
        ORDER BY candidate.available_at, candidate.rowid LIMIT 1
      )
      RETURNING run_id AS runId, lease, attempts
    `, randomUUID(), now + 45_000, this.memoryCaptureImplementation, now, now, idleMs, new Date(now - idleMs).toISOString());
  }

  memoryCaptureSource(runId: string) {
    const run = this.runRecord(runId);
    if (run?.state !== "succeeded") return;
    const hosted = this.hostExecutionRequest(runId);
    const boundary = this.db.get<{ after: number; answer: string | null }>(
      `SELECT ${captureAfter} AS "after", ${chatAnswers} AS answer ${captureWindow} AND r.id = ?`, runId);
    if (!boundary) return;
    if (run.groupId && this.groupCapture) {
      const groupId = run.groupId;
      if (!run.originMessageId || run.parentRunId || hosted || run.triggerSource
        || !this.groupMemoryCaptureEnabled(run.botId, run.appId) || !this.access.isHuman(run.ownerId)
        || !this.ownsBot(run.botId, run.ownerId) || !this.authorized(run)
        || !this.groups.hasMember(groupId, "user", run.ownerId) || !this.groups.hasMember(groupId, "bot", run.botId)
        || this.db.get("SELECT 1 FROM run_steering WHERE run_id = ?", runId)) return undefined;
      const message = this.groups.message(groupId, run.originMessageId);
      if (message?.authorKind !== "user" || message.authorId !== run.ownerId || message.artifacts?.length
        || message.replyTo || (message.source && message.source !== "chat")) return undefined;
      const roomOwner = this.groups.get(groupId)?.ownerId === run.ownerId;
      // Use the original routing decision, never the current roster or a follow-up speaker.
      // Only a group owner's own Bot may learn from a turn without explicit mentions.
      const recorder = message.mentionedBotIds[0] ?? (roomOwner ? message.routing?.botIds[0] : undefined);
      if (recorder !== run.botId) return undefined;
      // Selection restarts even the original recorder under a fresh lease.
      // Both submissions must have consent. Other speakers never inherit it.
      if (run.roomReply) {
        const original = run.roomSelected && this.selectionOrigin(run);
        if (!original || original.bot !== recorder || !original.capture) return undefined;
      }
      // Anchor history at the triggering turn. Never use later messages, generated replies
      // or unconfirmed proposals as instructions to the extractor.
      const text = groupStatement(message.text, this.runBot(runId)?.name ?? "");
      const history = roomOwner && eligibleStatements(text, true).length === 1
        ? groupEvidence(message, this.groups.before(groupId, message.id, boundary.after),
          id => this.access.isHuman(id) && this.groups.hasMember(groupId, "user", id))
        : [];
      return { botId: run.botId, userId: run.ownerId, message: text, groupId, roomOwner,
        evidence: { current: message.id, history } };
    }
    if ((!hosted && (!run.conversationId || !run.originMessageId)) || run.groupId
      || !this.memoryCaptureEnabled(run.botId, run.appId, !!hosted)
      || run.triggerSource || (!hosted && !this.access.isHuman(run.ownerId))
      || !this.ownsBot(run.botId, run.ownerId) || !this.authorized(run)) return undefined;
    if (hosted) return { botId: run.botId, userId: run.ownerId, message: hosted.input };
    if (!run.conversationId || !run.originMessageId) return undefined;
    // A correction on any attempt can supersede the entire original request.
    if (this.db.get("SELECT 1 FROM run_steering WHERE run_id = ?", runId)) return undefined;
    const message = this.conversations.message(run.conversationId, run.originMessageId);
    if (message?.authorKind !== "user" || message.authorId !== run.ownerId || message.artifacts?.length || message.replyTo) return undefined;
    return { botId: run.botId, userId: run.ownerId, message: boundary.answer ? message.text + "\n" + boundary.answer : message.text };
  }

  finishMemoryCapture(job: MemoryCaptureJob, retryAfter?: number): void {
    if (retryAfter !== undefined) {
      this.db.cached("UPDATE memory_capture_jobs SET lease = NULL, available_at = ? WHERE run_id = ? AND lease = ?")
        .run(Date.now() + retryAfter, job.runId, job.lease);
    } else {
      this.db.cached("DELETE FROM memory_capture_jobs WHERE run_id = ? AND lease = ?").run(job.runId, job.lease);
    }
  }

  ownsMemoryCapture(job: MemoryCaptureJob): boolean {
    return !!this.db.get("SELECT 1 FROM memory_capture_jobs WHERE run_id = ? AND lease = ? AND implementation = ?",
      job.runId, job.lease, this.memoryCaptureImplementation ?? "");
  }

  interruptStaleRuns(persistentAgent = false,
                     continuationAvailable?: (run: Run, pause: ToolPause, snapshot: NativeAgentSnapshot) => ContinuationCompatibility,
                     onAbandonedExecution?: (runId: string, executionId: string, workerId?: string) => void): void {
    const abandoned = this.db.transaction(() => {
      const abandoned: { runId: string; executionId: string; workerId: string | null }[] = [];
      const stale = this.db.get("SELECT 1 FROM runs WHERE state = 'running' LIMIT 1") ? this.db.all<RunRecord>(`
        SELECT ${runColumns}, ${executionColumns} FROM runs WHERE state = 'running'
        AND NOT ${hasHandoffChild}
      `) : [];
      for (const run of stale) {
        const lease = this.db.get<{ id: string; workerId: string | null; undispatched: number }>(`
          SELECT id, worker_id AS workerId, undispatched FROM run_leases WHERE run_id = ?
        `, run.id);
        const interrupt = (code: string) => {
          this.settle(run, "interrupted", null, code);
          if (lease && !lease.undispatched) abandoned.push({ runId: run.id, executionId: lease.id, workerId: lease.workerId });
        };
        const output = lease && this.authorized(run) ? this.agentState.completedReply(run, lease.id) : undefined;
        const disabled = this.blockedExecution(run);
        if (output && (!disabled || !run.handoffBotId)) { this.conclude(run, "succeeded", output, null); continue; }
        if (this.tools.hasExecutingCalls(run.id)) { interrupt("tool_outcome_unknown"); continue; }
        if (disabled) { interrupt(disabledRunCode(disabled)); continue; }
        const pause = this.tools.pause(run.id);
        const snapshot = persistentAgent && pause?.nativeExecutionId ? this.nativeAgentSnapshot(run) : undefined;
        if (snapshot && pause?.nativeExecutionId && pause.expiresAt > Date.now() && this.authorized(run)
          && this.agentState.hasPause(run, pause.nativeExecutionId)) {
          const compatible = continuationAvailable?.(run, pause, snapshot) ?? true;
          if (compatible === true) continue;
          interrupt(compatible || "continuation_unavailable");
          continue;
        }
        if (!pause && lease?.undispatched) {
          this.requeueClaim(run.id, lease.id);
          continue;
        }
        interrupt("host_restarted");
      }
      if ((!this.features.enabled("bot-handoff") || !this.features.enabled("app-connections"))
          && this.db.get("SELECT 1 FROM runs WHERE state = 'queued' LIMIT 1")) {
        const queued = this.db.all<RunRecord>(`SELECT ${runColumns}, ${executionColumns} FROM runs
          WHERE state = 'queued' AND (group_id IS NOT NULL OR origin_connection_id IS NOT NULL)`);
        for (const run of queued) {
          const disabled = this.blockedExecution(run);
          if (disabled) this.settle(run, "interrupted", null, disabledRunCode(disabled), true);
        }
      }
      this.db.cached("DELETE FROM run_leases").run();
      this.discardLostExpiredApprovalsInTx();
      return abandoned;
    });
    for (const { runId, executionId, workerId } of abandoned) onAbandonedExecution?.(runId, executionId, workerId ?? undefined);
  }

  private runRecord(id: string): RunRecord | undefined {
    return this.db.get(`SELECT ${runColumns}, ${executionColumns} FROM runs WHERE id = ?`, id);
  }

  private executionRecord(id: string): ExecutionCheckRecord | undefined {
    return this.db.get(`SELECT ${executionCheckColumns} FROM runs WHERE id = ?`, id);
  }

  private authorized(run: ExecutionCheckRecord): boolean {
    const specialist = !run.conversationId && this.specialist(run.id);
    if (specialist) {
      const root = this.executionRecord(specialist.rootId);
      if (!root || root.ownerId !== run.ownerId || root.appId !== run.appId || root.botId !== run.botId
        || (root.attempt ?? 0) !== specialist.attempt || (!isTerminal(run.state) && isTerminal(root.state))
        || !this.authorized(root)) return false;
    }
    const subject = { userId: run.ownerId, appId: run.appId };
    if (!this.access.canUse(subject, run.groupId ? "groups" : "bots")) return false;
    const hosted = this.db.get<{ id: string; version: string; route: string | null; routeVersion: string | null; modelScope: string | null;
      catalogId: string | null; catalogVersion: string | null; submitted: number }>(`
      SELECT profile_id AS id, profile_version AS version, json_extract(request, '$.modelRoute') AS route,
        route_version AS routeVersion, json_type(request, '$.model') AS modelScope, json_extract(request, '$.toolCatalog.id') AS catalogId,
        json_extract(request, '$.toolCatalog.version') AS catalogVersion, submitted_tool_catalog IS NOT NULL AS submitted
        FROM host_executions WHERE run_id = ?
    `, run.id);
    if (hosted) {
      const profile = this.hostProfile(subject);
      if (profile?.id !== hosted.id || profile.version !== hosted.version || profile.botId !== run.botId) return false;
      if (hosted.route !== null) {
        const route = profile.modelRoutes?.find(({ id }) => id === hosted.route);
        if (!route || route.version !== hosted.routeVersion || (route.mode === "execution") !== (hosted.modelScope === "object")) return false;
      }
      const catalogs = hosted.submitted ? profile.submittedToolCatalogs : profile.toolCatalogs;
      if (hosted.catalogId !== null && !catalogs?.some(({ id, version }) =>
        id === hosted.catalogId && version === hosted.catalogVersion)) return false;
      if (!isTerminal(run.state)) {
        const upstream = this.db.get<{ runId: string; expiresAt: number; cancelled: number }>(`
          SELECT run_id AS runId, expires_at AS expiresAt, cancelled FROM host_tool_waits WHERE child_run_id = ?
        `, run.id);
        if (upstream) {
          const parent = this.executionRecord(upstream.runId);
          if (!parent || isTerminal(parent.state) || upstream.cancelled || upstream.expiresAt <= Date.now() || !this.authorized(parent)) return false;
        }
      }
    }
    if (run.originConnectionId && (this.connections.account(run.originConnectionId)?.status !== "active"
      || !this.access.canUse(subject, "connections"))) return false;
    const draft = !run.groupId ? this.groupTeam.task(run.id) : undefined;
    if (draft) {
      const root = this.executionRecord(draft.coordinatorId);
      const planner = this.policies.teamPlanner;
      if (!root?.groupId || planner?.id !== draft.policyId || planner.version !== draft.policyVersion
        || !this.authorized(root) || !this.groups.hasMember(root.groupId, "bot", run.botId)
        || !this.handoffAllowed(subject, root.groupId, root.botId, run.botId)) return false;
    }
    if (run.conversationId && !run.groupId) {
      const sender = this.privateBotSender(run.id);
      if (sender) {
        const parent = this.executionRecord(sender.runId);
        if (!parent || parent.appId !== run.appId
            || (run.appId !== null && (parent.groupId || run.appId !== this.policies.privateBotMessagingAppId))
            || (!parent.groupId && !this.ownsBot(run.botId, run.ownerId))
            || !(parent.groupId ? this.features.enabled("bot-handoff") : this.features.privateMessaging) || !this.ownsBot(sender.id, run.ownerId)
            || !this.authorized(parent) || this.botHarness(run.botId)) return false;
        if (parent.groupId ? !this.groups.hasMember(parent.groupId, "bot", run.botId)
            || !this.handoffAllowed(subject, parent.groupId, sender.id, run.botId) : this.policies.handoffPolicy) return false;
      }
    }
    if (!run.groupId) return this.hasBotGrant(run.botId, subject)
      && (!run.conversationId || this.getConversation(run.conversationId, run.ownerId, run.appId)?.botId === run.botId);
    if (run.roomReply) {
      const sender = run.roomSelected ? this.selectionOrigin(run)?.bot : this.invitation(run)?.authorId;
      if (!sender || !this.features.enabled("bot-handoff") || !this.groups.hasMember(run.groupId, "bot", sender)
        || (sender !== run.botId && !this.handoffAllowed(subject, run.groupId, sender, run.botId))) return false;
    }
    if (run.parentRunId && this.policies.handoffPolicy) {
      const parent = this.db.get<{ botId: string }>("SELECT bot_id AS botId FROM runs WHERE id = ?", run.parentRunId);
      if (!parent || !this.handoffAllowed(subject, run.groupId, parent.botId, run.botId)) return false;
    }
    return this.groups.hasMember(run.groupId, "bot", run.botId)
      && this.groups.hasMember(run.groupId, "user", run.ownerId);
  }

  private settle(run: Run, state: "succeeded" | "failed" | "interrupted", output: string | null, error: string | null,
                 allowQueued = false, stage?: RunFailureStage): void {
    const update = this.db.cached(`UPDATE runs SET state = ?, output = ?, error = ? WHERE id = ?
      AND (state = 'running' OR (? AND state = 'queued'))`);
    if (update.run(state, output, error, run.id, Number(allowQueued)).changes) {
      if (this.tools.pause(run.id)) this.interruptTools(run.id);
      this.clearRunOutput(run.id);
      this.addEvent(run.id, state, false, stage);
    }
    if (run.parentRunId && update.run(state, output, error, run.parentRunId, 0).changes) this.addEvent(run.parentRunId, state, false, stage);
  }

  historyBefore(run: Run, routingCandidates?: readonly string[]): ContextSource[] {
    const specialist = !run.conversationId && this.specialist(run.id);
    if (specialist) return specialist.mode === "fork" ? this.privateHistoryBefore(this.getRun(specialist.rootId)!, { completedOnly: true }) : [];
    const hosted = this.hostExecutionRequest(run.id);
    if (hosted) return hosted.context.history.map(({ id, input, output }) => ({ kind: "turn", id, value: { input, output } }));
    if (run.groupId) {
      const record = this.runRecord(run.id);
      if (!record?.originMessageId) return [];
      if (run.parentRunId) return projectHistory(this.db, run.id);
      // A question still belongs to the parked run. Do not replay the request
      // that opened it as an unanswered instruction in a concurrent turn.
      const parked = new Set(this.db.all<{ origin: string }>(`
        SELECT prior.origin_message_id AS origin FROM runs
        JOIN runs prior ON prior.bot_id = runs.bot_id AND prior.group_id = runs.group_id
        WHERE runs.id = ? AND prior.state = 'running' AND ${parkedHomeQuestion}`, run.id).map(row => row.origin));
      const history = this.groups.turnHistory(run.groupId, record.originMessageId).filter(m => !parked.has(m.id));
      return history.map(agentGroupMessage).map(({ id, authorKind, authorId, authorName, text }) => ({
        kind: "group_message", id, value: { authorKind, authorName, text,
          ...(authorKind === "bot" && routingCandidates?.includes(authorId) && { botId: authorId }) },
      }));
    }
    if (run.conversationId && this.privateBotSender(run.id)) return projectHistory(this.db, run.id);
    return this.privateHistoryBefore(run);
  }

  private privateProgress(runId: string) {
    return this.db.get<{ run_id: string; data: string }>(`
      SELECT p.run_id, p.data FROM runs current JOIN history_progress p ON p.conversation_id = current.conversation_id
      JOIN runs r ON r.id = p.run_id AND r.conversation_id = current.conversation_id
      WHERE current.id = ? AND r.bot_id = current.bot_id AND r.owner_id = current.owner_id
      AND r.application_id IS current.application_id AND r.rowid <= current.rowid AND p.expires_at > ?
    `, runId, Date.now());
  }

  rollingHistoryBefore(run: Run, strategy: ContextStrategy, historyLimit = 32, portable = false): { history: ContextSource[]; previous?: ContextSummary } {
    if (!run.conversationId || run.groupId) return { history: this.historyBefore(run) };
    // Read one overflow row so the oldest turn enters the digest before eviction.
    let recent = this.privateHistoryBefore(run, { count: historyLimit + 1 });
    const portableHistory = portable && !run.triggerSource && !this.hostExecutionRequest(run.id);
    // A fallback reply advances the window. Re-read the original authorized
    // slice so that the Worker can verify the cursor before evicting its prefix.
    const progress = portableHistory && recent.length > historyLimit && this.privateProgress(run.id);
    if (progress && progress.run_id !== run.id) {
      const prior = this.privateHistoryBefore({ ...run, id: progress.run_id }, { count: historyLimit + 1 });
      const overlap = prior.findIndex(source => source.id === recent[0]?.id);
      if (overlap > 0) recent = [...prior.slice(0, overlap), ...recent];
    }
    const row = this.db.get<{ snapshot: string }>(`
      SELECT c.snapshot FROM runs current JOIN runs r ON r.conversation_id = current.conversation_id
      JOIN context_snapshots c ON c.run_id = r.id
      WHERE current.id = ? AND r.bot_id = current.bot_id AND r.owner_id = current.owner_id
      AND r.application_id IS current.application_id AND r.rowid < current.rowid AND r.state = 'succeeded'
      AND (r.model IS current.model OR ? = 1)
      AND c.attempt = r.execution_attempt
      AND json_extract(c.snapshot, '$.strategy.id') = ? AND json_extract(c.snapshot, '$.strategy.version') = ?
      AND json_extract(c.snapshot, '$.fragments[0].kind') = 'summary'
      ORDER BY r.rowid DESC, c.rowid DESC LIMIT 1
    `, run.id, Number(portableHistory), strategy.id, strategy.version);
    if (!row) return { history: recent };
    const previous = (JSON.parse(row.snapshot) as ContextSnapshot).fragments[0] as ContextSummary;
    if (!previous.sourceIds.length) return { history: recent };
    if (previous.sourceIds.every((id, i) => recent[i]?.id === id)) return { history: recent, previous };
    const history = this.privateHistoryBefore(run, { sourceIds: [...new Set([...previous.sourceIds, ...recent.map(({ id }) => id)])] });
    // A carry is usable only while every original source belongs to the authorized slice.
    if (!previous.sourceIds.every((id, index) => history[index]?.id === id)) return { history };
    return { history, previous };
  }

  previousTurns(runId: string, filter: ({ query?: string; session?: string; candidates?: boolean; tool?: string; since?: string; until?: string } | { id: string; offset?: number }) & { current?: boolean }) {
    const scope = this.toolScope(runId);
    if (!scope?.conversationId || scope.groupId || scope.triggerSource || scope.hostExecution || !this.memoryEnabled(scope.botId)) return [];
    const sender = this.privateBotSender(runId);
    if (sender && !sender.personal) return [];
    const detail = "id" in filter;
    const value = (detail ? filter.id : filter.query ?? "").trim();
    const tool = detail ? null : filter.tool?.trim() || null;
    const bound = (s?: string) => s === undefined ? null
      : /^\d{4}-\d\d-\d\d(?:T.*(?:Z|[+-]\d\d:\d\d))?$/.test(s) ? Date.parse(s) : NaN;
    const since = detail ? null : bound(filter.since), until = detail ? null : bound(filter.until);
    if ((!value && !tool && (detail || !filter.session) && since === null && until === null) || value.length > 256 || (tool && tool.length > 128)
      || Number.isNaN(since) || Number.isNaN(until) || (since !== null && until !== null && since >= until)) return [];
    const offset = detail ? filter.offset ?? 0 : 0;
    if (!Number.isSafeInteger(offset) || offset < 0 || offset > 64_000) return [];
    const session = detail ? null : filter.session ?? null;
    const expanded = !detail && filter.candidates && !tool && !filter.current;
    const tokens = !detail && value ? chatMatch(value) : "";
    const match = tokens && !/\p{Script=Han}/u.test(value) && /\s/.test(value)
      ? 'body:"' + value.normalize("NFKC").replaceAll('"', '""') + '"' : tokens;
    if (!detail && value && !match) return [];
    // Sparse terms should drive indexed run lookups, not a walk through every
    // run in the application. For common terms keep the newest-first LIMIT.
    // Probe only for the plan. Both paths recheck matches and scope together.
    const hits = "SELECT rowid FROM chat_fts WHERE chat_fts MATCH ?";
    const sparseLimit = 128;
    const hitCount = match ? this.db.get<{ n: number }>(`SELECT count(*) AS n FROM (${hits} LIMIT ?)`, match, sparseLimit + 1)!.n : undefined;
    if (hitCount === 0) return [];
    const sparse = hitCount !== undefined && hitCount <= sparseLimit;
    const matchingRuns = sparse ? `r.rowid IN (
      SELECT source.rowid FROM chat_fts JOIN messages m ON m.sequence = chat_fts.rowid
        JOIN runs source ON source.origin_message_id = m.id WHERE chat_fts MATCH ?
      UNION ALL
      SELECT response.rowid FROM chat_fts JOIN messages m ON m.sequence = chat_fts.rowid
        JOIN runs response ON response.id = m.run_id WHERE chat_fts MATCH ?
    )` : `(request.sequence IN (${hits}) OR reply.sequence IN (${hits}))`;
    const rows = this.db.iterate<Turn & { session: string; id: string; at: string; attempt: number }>(`
      SELECT r.id, r.conversation_id AS session, request.at, r.execution_attempt AS attempt, request.text AS input, COALESCE(reply.text, r.output) AS output
      FROM runs r JOIN messages request ON request.id = r.origin_message_id LEFT JOIN messages reply ON reply.run_id = r.id
      JOIN conversations chat ON chat.id = r.conversation_id AND chat.archived_at IS NULL
      WHERE r.owner_id = ? AND r.application_id IS ? AND r.bot_id = ? AND r.conversation_id ${filter.current ? "=" : "<>"} ?
        AND r.group_id IS NULL AND r.trigger_source IS NULL AND r.state = 'succeeded' AND r.output IS NOT NULL
        ${sender && !filter.current ? "AND request.author_kind = 'user' AND request.author_id = r.owner_id AND request.source = 'chat'" : ""}
        AND r.memory_command = 0 AND r.rowid < (SELECT rowid FROM runs WHERE id = ?)
        AND (? IS NULL OR request.at >= ?) AND (? IS NULL OR request.at < ?)
        AND (? IS NULL OR EXISTS (SELECT 1 FROM tool_calls c WHERE c.run_id = r.id
          AND c.attempt = r.execution_attempt AND c.name = ?))
        AND (? IS NULL OR r.conversation_id = ?)
        AND ${detail ? "r.id = ?" : match ? matchingRuns : "1"}
      ORDER BY r.rowid DESC LIMIT ?`, scope.userId, scope.appId, scope.botId, scope.conversationId, runId,
      since, since === null ? null : new Date(since).toISOString(),
      until, until === null ? null : new Date(until).toISOString(), tool, tool, session, session, ...(detail ? [value] : match ? [match, match] : []), expanded ? 1001 : 5);
    const needle = value.toLowerCase();
    function excerpt(text: string) {
      const start = needle ? Math.max(0, text.toLowerCase().indexOf(needle) - 80) : 0;
      return historySlice(text, start, start + 320);
    }
    return Array.from(rows, ({ id, input, output, at, attempt, session }) => {
      const steps = tool ? this.db.all<{ name: string; status: string; reason: string | null; delivered: number; effect: string | null }>(`
        SELECT c.name, c.status, c.effect,
          CASE WHEN c.status = 'denied' THEN 'denied'
               WHEN c.status = 'unknown' THEN 'unknown'
               WHEN json_valid(c.content) THEN CASE
                 WHEN json_extract(c.content, '$.error') IN ('artifact_out_of_scope', 'tool_read_failed',
                   'tool_unavailable', 'desktop_unavailable') THEN json_extract(c.content, '$.error')
                 WHEN json_extract(c.content, '$.error') OR json_type(c.content, '$.error') IN ('text','object','array')
                   OR json_extract(c.content, '$.ok') = 0 THEN 'reported_error'
               END
          END AS reason,
          EXISTS (SELECT 1 FROM artifacts a WHERE a.run_id = c.run_id AND a.id = c.id
            AND a.published = 1 AND a.intermediate = 0) AS delivered
        FROM tool_calls c WHERE c.run_id = ? AND c.attempt = ? ORDER BY c.rowid LIMIT 32`, id, attempt) : undefined;
      if (!detail) return { id, at, input: excerpt(input), output: excerpt(output), ...(steps && { steps }),
        ...(expanded && { session, ...(input.length > 320 || output.length > 320 ? { clipped: true } : {}) }) };
      const prompt = historyPage(input, offset), reply = historyPage(output, offset);
      return { id, input: prompt.text, output: reply.text,
        ...(prompt.more || reply.more ? { next_offset: offset + 4000 } : {}) };
    });
  }

  previousGroupMessages(runId: string, filter: (
    { query?: string; queries?: readonly string[]; candidates?: boolean; since?: string; until?: string }
    | { id: string; offset?: number }
  )) {
    const scope = this.toolScope(runId);
    if (!scope?.groupId || scope.triggerSource || scope.hostExecution || !this.memoryEnabled(scope.botId)) return [];
    if (!this.groups.hasMember(scope.groupId, "user", scope.userId)
      || !this.groups.hasMember(scope.groupId, "bot", scope.botId)) return [];
    const origin = this.db.get<{ sequence: number }>(`
      SELECT m.sequence FROM runs r
      JOIN messages m ON m.id = r.origin_message_id AND m.conversation_id = r.group_id
      WHERE r.id = ? AND r.group_id = ? AND r.bot_id = ? AND r.owner_id = ?
    `, runId, scope.groupId, scope.botId, scope.userId);
    if (!origin) return [];
    const detail = "id" in filter;
    if (detail) {
      const id = filter.id.trim();
      const offset = filter.offset ?? 0;
      if (!id || id.length > 256 || !Number.isSafeInteger(offset) || offset < 0 || offset > 64_000) return [];
      const row = this.db.get<{ id: string; at: string; authorKind: MemberKind; authorName: string; text: string; replyToMessageId: string | null }>(`
        SELECT id, at, author_kind AS authorKind, author_name AS authorName, text, reply_to_id AS replyToMessageId
        FROM messages
        WHERE conversation_id = ? AND sequence < ? AND text != '' AND id = ?
        LIMIT 1
      `, scope.groupId, origin.sequence, id);
      if (!row) return [];
      const page = historyPage(row.text, offset);
      return [{
        id: row.id, at: row.at, authorKind: row.authorKind, authorName: row.authorName,
        text: page.text,
        ...(row.replyToMessageId ? { replyToMessageId: row.replyToMessageId } : {}),
        ...(page.more ? { next_offset: offset + 4000 } : {}),
      }];
    }
    const bound = (s?: string) => s === undefined ? null
      : /^\d{4}-\d\d-\d\d(?:T.*(?:Z|[+-]\d\d:\d\d))?$/.test(s) ? Date.parse(s) : NaN;
    const since = bound(filter.since), until = bound(filter.until);
    const rawQueries = filter.queries?.length ? [...filter.queries] : filter.query ? [filter.query] : [];
    const queries: string[] = [];
    const seenQ = new Set<string>();
    for (const raw of rawQueries) {
      const trimmed = raw.trim();
      if (!trimmed) continue;
      if (trimmed.length > 256 || queries.length >= 7) return [];
      const key = trimmed.normalize("NFKC").toLowerCase();
      if (seenQ.has(key)) continue;
      seenQ.add(key);
      queries.push(trimmed);
    }
    if ((!queries.length && since === null && until === null)
      || Number.isNaN(since) || Number.isNaN(until) || (since !== null && until !== null && since >= until)) return [];
    const terms: string[] = [];
    const seenTerms = new Set<string>();
    for (const q of queries) {
      for (const term of [q.normalize("NFKC").toLowerCase(), ...memoryIndexTerms(q)]) {
        if (!term || seenTerms.has(term)) continue;
        seenTerms.add(term);
        terms.push(term);
        if (terms.length >= 32) break;
      }
      if (terms.length >= 32) break;
    }
    const match = chatMatch(queries.join(" "), true);
    if (queries.length && !match) return [];
    const termClause = match ? "AND sequence IN (SELECT rowid FROM chat_fts WHERE chat_fts MATCH ?)" : "";
    const limit = filter.candidates ? 1001 : 5;
    const rows = this.db.iterate<{ id: string; at: string; authorKind: MemberKind; authorName: string; text: string; replyToMessageId: string | null }>(`
      SELECT id, at, author_kind AS authorKind, author_name AS authorName, text, reply_to_id AS replyToMessageId
      FROM messages
      WHERE conversation_id = ? AND sequence < ? AND text != ''
        AND (? IS NULL OR at >= ?) AND (? IS NULL OR at < ?)
        ${termClause}
      ORDER BY sequence DESC LIMIT ?
    `, scope.groupId, origin.sequence,
      since, since === null ? null : new Date(since).toISOString(),
      until, until === null ? null : new Date(until).toISOString(),
      ...(match ? [match] : []), limit);
    const needles = [...queries.map(q => q.toLowerCase()), ...terms];
    function excerpt(text: string) {
      const lower = text.toLowerCase();
      let pos = -1;
      for (const needle of needles) {
        const idx = lower.indexOf(needle);
        if (idx >= 0 && (pos < 0 || idx < pos)) pos = idx;
      }
      const start = Math.max(0, (pos >= 0 ? pos : 0) - 80);
      return historySlice(text, start, start + 320);
    }
    return Array.from(rows, ({ id, at, authorKind, authorName, text, replyToMessageId }) => ({
      id, at, authorKind, authorName, text: excerpt(text),
      ...(replyToMessageId ? { replyToMessageId } : {}),
      ...(text.length > 320 ? { clipped: true } : {}),
    }));
  }

  private interruptionNotice(runId: string, error: string | null): string {
    if (error === "tool_outcome_unknown") {
      return "[Task interrupted before a final reply. A tool's outcome is unknown. Neither success nor failure is confirmed. Verify the destination before repeating any action.]";
    }
    if (error !== "action_expired") return "[Task interrupted before a final reply.]";

    // A resumable approval keeps a pending tool call, while an expired clarification
    // leaves a denied call. Only the action records distinguish expiry from a user decision.
    const limit = 4;
    const actions = this.db.all<{ name: string; kind: ActionRequest["kind"] }>(`
      SELECT c.name, CASE WHEN c.name = 'computer_request_takeover' THEN 'takeover' ELSE a.kind END AS kind
      FROM tool_calls c JOIN action_requests a ON a.id = c.id
      JOIN runs r ON r.id = c.run_id AND r.execution_attempt = c.attempt
      WHERE c.run_id = ? AND a.status = 'expired' ORDER BY a.rowid LIMIT ?
    `, runId, limit + 1);
    const details = actions.slice(0, limit).map(({ name, kind }) => `${name} (${kind} expired)`);
    if (actions.length > limit) details.push("more expired actions");
    return `[Task interrupted before a final reply. Error code action_expired.${details.length ? " " + details.join(", ") + "." : ""}]`;
  }

  private privateHistoryBefore(run: Run, { sourceIds, count = 32, completedOnly = false }: {
    sourceIds?: readonly string[]; count?: number; completedOnly?: boolean;
  } = {}): ContextSource[] {
    if (!run.conversationId || sourceIds?.length === 0) return [];
    // Recover saved sources within the same conversation even if newer completed turns changed the recent window.
    const selection = sourceIds ? "AND r.id IN (SELECT value FROM json_each(?))" : "";
    const limit = sourceIds ? "" : "LIMIT ?";
    // Keep an interruption in its conversational position. Never replay a partial
    // answer, tool payload or raw diagnostic as a completed assistant response.
    const rows = this.db.all<Turn & { id: string; interrupted: number; error: string | null; answer: string | null }>(`
      SELECT r.id, request.text AS input, ${chatAnswers} AS answer, COALESCE(reply.text, r.output) AS output,
        r.state = 'interrupted' AS interrupted, r.error
      FROM runs current JOIN runs r ON r.conversation_id = current.conversation_id
        AND r.bot_id = current.bot_id AND r.owner_id = current.owner_id AND r.application_id IS current.application_id
      JOIN messages request ON request.id = r.origin_message_id LEFT JOIN messages reply ON reply.run_id = r.id
      WHERE current.id = ? AND r.conversation_id = ? AND r.bot_id = ? AND r.memory_command = 0
        AND ((r.state = 'succeeded' AND r.output IS NOT NULL)
          OR (? AND r.state = 'interrupted' AND r.error IS NOT 'cancelled' AND r.trigger_source IS NULL))
        AND r.rowid < current.rowid ${selection} ORDER BY r.rowid DESC ${limit}
    `, run.id, run.conversationId, run.botId, Number(!completedOnly && !run.triggerSource), sourceIds ? JSON.stringify(sourceIds) : count);
    return rows.reverse().map(({ id, input, output, interrupted, error, answer }) => {
      if (answer && !interrupted) {
        const combined = input + "\n" + answer;
        input = combined.length <= 64000 ? combined : answer.length <= 64000 ? answer : input;
      }
      if (interrupted) output = this.interruptionNotice(id, error);
      return { kind: "turn", id, value: { input, output } };
    });
  }

  saveRunContext(claim: ClaimedRun, snapshot: ContextSnapshot): boolean {
    return this.db.transaction(() => {
      const run = this.runRecord(claim.id);
      if (!run || run.state !== "running" || !this.authorized(run)
        || !this.db.get("SELECT 1 FROM run_leases WHERE run_id = ? AND id = ?", claim.id, claim.leaseId)) return false;
      if (run.conversationId && snapshot.fragments[0]?.kind === "summary" && !snapshot.fallbackFrom) {
        this.db.cached("DELETE FROM history_progress WHERE conversation_id = ?").run(run.conversationId);
      }
      this.db.cached("INSERT INTO context_snapshots VALUES (?, ?, ?, ?, ?)")
        .run(claim.leaseId, claim.id, run.attempt ?? 0, new Date().toISOString(), JSON.stringify(snapshot));
      return true;
    });
  }

  private steerableOwnedRun(runId: string, principal: Principal): RunRecord | undefined {
    const run = this.runRecord(runId);
    if (!run || run.ownerId !== principal.userId || run.appId !== principal.appId
      || !this.access.isHuman(principal.userId) || !this.visibleRun(runId, principal) || !this.authorized(run)) return;
    return run;
  }

  canSubmitSteering(runId: string, principal: Principal): boolean {
    const run = this.steerableOwnedRun(runId, principal);
    return !!run && (openForSteering(run.state) || !!this.waitingSpecialist(run.id));
  }

  submitSteering(runId: string, principal: Principal, expectedAttempt: number | undefined, key: string, text: string, available: () => boolean, onlyIfQueued = false) {
    return this.db.transaction(() => {
      const run = this.steerableOwnedRun(runId, principal);
      if (!run) return;
      // Check pickup inside the writer transaction. The steering store checks
      // an existing receipt before availability, so a retry survives pickup.
      if (onlyIfQueued) return this.steering.submit(run, expectedAttempt, key, text, run.state === "queued" && available(), true);
      const wait = this.waitingSpecialist(run.id);
      const result = this.steering.submit(wait ? { ...run, state: "running" } : run, expectedAttempt, key, text, available());
      if (wait && typeof result !== "string" && !result.replayed) this.resolveSpecialistWait(wait.id, true);
      return result;
    });
  }

  handleActiveFollowUp(
    conversationId: string,
    botId: string,
    principal: Principal,
    key: string,
    intent: ActiveFollowUpIntent,
    answerId?: string,
  ): { dispatch: MessageDispatch; replayed: boolean; stopped: { runId: string; pause?: ToolPause }[] } | "idempotency_conflict" | undefined {
    if (!this.access.isHuman(principal.userId)) return undefined;
    if (intent !== "status" && intent !== "cancel") return undefined;
    const input = intent === "status" ? "/status" : "/stop";
    const receipt = JSON.stringify({ control: intent, answerToActionId: answerId });
    // Bind the idempotency key and target in the same transaction as the stop.
    // A failed receipt must not let a retry advance to the next queued run.
    return this.db.transaction(() => {
      const existing = this.conversations.messageForKey(conversationId, principal.userId, key);
      if (existing) {
        const reply = this.conversations.replyForMessage(conversationId, existing.id);
        if (!reply || existing.text !== input || this.messageOptions(existing.id) !== receipt) {
          return "idempotency_conflict";
        }
        return { dispatch: { message: existing, runs: [], reply }, replayed: true, stopped: [] };
      }
      const activeRow = this.db.get<{ id: string }>(`SELECT id FROM runs
        WHERE conversation_id = ? AND bot_id = ? AND group_id IS NULL
          AND owner_id = ? AND application_id IS ? AND trigger_source IS NULL
          AND state IN ('queued', 'running')
        ORDER BY state = 'running' DESC, queue_order DESC LIMIT 1`,
      conversationId, botId, principal.userId, principal.appId);
      if (!activeRow || !this.canManageRun(activeRow.id, principal.userId)) return undefined;
      if (answerId) {
        const action = this.actions.get(answerId);
        if (!action || action.runId !== activeRow.id || action.status !== "pending" ||
            action.toolName !== "ask_user" || Date.parse(action.expiresAt) <= Date.now()) return undefined;
      }
      const activeRun = this.getRun(activeRow.id);
      const bot = activeRun ? this.runBot(activeRun.id) : undefined;
      const author = this.access.getUser(principal.userId);
      if (!activeRun || !bot || !author) return undefined;

      // A late stop must not withdraw a queued follow-up. Queued work has
      // its own run-specific cancellation endpoint with an attempt guard.
      if (intent === "cancel" && activeRun.state === "queued") return undefined;
      const cancelled = intent === "cancel" ? this.cancelRunInTransaction(activeRun) : undefined;
      if (cancelled === "attempt_changed") return undefined;
      let replyText: string;
      if (cancelled) {
        replyText = formatCancelConfirmation(activeRun.input, cancelled.run.error === "tool_outcome_unknown");
      } else {
        const activeTool = this.db.get<{ name: string }>(
          "SELECT name FROM tool_calls WHERE run_id = ? AND attempt = ? AND status = 'executing' ORDER BY id DESC LIMIT 1",
          activeRun.id, activeRun.attempt ?? 0,
        );
        replyText = formatInstantStatusReply({
          state: activeRun.state,
          activeTool: activeTool?.name ?? null,
          progressUpdates: activeRun.progressUpdates,
          outputPreview: activeRun.outputPreview,
          userPrompt: activeRun.input,
        });
      }
      const message = this.conversations.insert({
        conversationId, authorKind: "user", authorId: author.id, authorName: author.name, text: input, key,
        replyToMessageId: this.messageForRun(conversationId, activeRun.id)?.id,
      });
      this.db.cached("UPDATE messages SET reply_options = ? WHERE id = ?").run(receipt, message.id);
      const reply = this.conversations.insert({
        conversationId, authorKind: "bot", authorId: bot.id, authorName: bot.name, text: replyText,
        replyToMessageId: message.id,
      });
      return { dispatch: { message, runs: cancelled ? [cancelled.run] : [], reply },
        replayed: false, stopped: cancelled?.stopped ?? [] };
    });
  }

  steerConversation(id: string, group: boolean, principal: Principal, key: string, text: string, mentions: string[],
                    canSteer: (run: Run) => boolean): { dispatch: MessageDispatch; replayed: boolean } | string | undefined {
    if (!this.access.isHuman(principal.userId) || mentions.length > 1) return undefined;
    return this.db.transaction(() => {
      const requestKey = "\x01chat:" + key;
      const existing = this.conversations.messageForKey(id, principal.userId, key);
      if (existing) {
        const previous = this.db.get<{ id: string }>(`SELECT runs.id FROM runs JOIN run_steering s ON s.run_id = runs.id
          WHERE runs.conversation_id = ? AND runs.owner_id = ? AND runs.application_id IS ? AND s.request_key = ?`,
        id, principal.userId, principal.appId, requestKey);
        const run = previous && this.steerableOwnedRun(previous.id, principal);
        if (!run) return undefined;
        if (existing.text !== text || JSON.stringify(existing.mentionedBotIds) !== JSON.stringify(mentions)) return "idempotency_conflict";
        const replay = this.steering.submit(run, undefined, requestKey, text, false);
        if (typeof replay === "string") return replay;
        return { dispatch: { message: existing, runs: [], steering: replay.receipt }, replayed: true };
      }
      if (mentions.length > 1 || (group && !mentions.length && this.mentionsOnly(id))) return undefined;
      const target = mentions[0] ?? null;
      const candidates = this.db.all<Run>(`SELECT ${runColumns} FROM runs
        WHERE conversation_id = ? AND owner_id = ? AND application_id IS ? AND state IN ('queued', 'running')
        AND trigger_source IS NULL AND (? IS NULL OR bot_id = ?)
        ORDER BY state = 'running' DESC, queue_order DESC`, id, principal.userId, principal.appId, target, target);
      if (group && !target && candidates.filter(candidate => candidate.state === "running").length > 1) return undefined;
      const run = candidates.find((candidate) => (candidate.state === "queued" || openForSteering(candidate.state) || !!this.waitingSpecialist(candidate.id))
        && this.steerableOwnedRun(candidate.id, principal) && canSteer(candidate));
      if (!run) return undefined;
      if (text.length > 2_000) return "invalid_steering";
      const wait = this.waitingSpecialist(run.id);
      const result = this.steering.submit(wait ? { ...run, state: "running" } : run, run.attempt, requestKey, text, true, true);
      if (wait && typeof result !== "string" && !result.replayed) this.resolveSpecialistWait(wait.id, true);
      if (typeof result === "string") return result;
      const author = this.access.getUser(principal.userId)!;
      const message = group
        ? conversationMessage(this.groups.insert(id, "user", author.id, author.name, text, mentions, key, null))
        : this.conversations.insert({ conversationId: id, authorKind: "user", authorId: author.id, authorName: author.name, text, key,
          replyToMessageId: this.messageForRun(id, run.id)?.id });
      return { dispatch: { message, runs: [], steering: result.receipt }, replayed: false };
    });
  }

  listSteering(runId: string, principal: Principal, attempt?: number) {
    const run = this.steerableOwnedRun(runId, principal);
    return run && this.steering.list(run, attempt ?? run.attempt ?? 0);
  }

  usageForRun(id: string, principal: Principal, attempt?: number) {
    const run = this.runRecord(id);
    if (!run || (run.groupId && !this.features.enabled("group-chat"))
      || run.ownerId !== principal.userId || run.appId !== principal.appId || !this.visibleRun(id, principal)) return;
    return this.modelUsage.forRun(id, attempt);
  }

  usageForOwner(principal: Principal, from: number, to: number, botId?: string, groupBy?: UsageDimension, conversationId?: string, series?: "day") {
    const visibilityScope = {
      where: `${visibleRunFilter} AND (? OR runs.group_id IS NULL)`,
      bindings: [...visibility(principal), Number(this.features.enabled("group-chat"))],
    };
    const { userId, appId } = principal;
    const report = this.modelUsage.forOwner(userId, appId, from, to, botId, groupBy, visibilityScope, conversationId, series);
    const owned = botId && principal.scopes.includes("bots") && this.ownsBot(botId, userId) ? botId : undefined;
    const limits = this.modelUsage.currentLimits(userId, appId, owned, visibilityScope);
    return limits ? { ...report, limits } : report;
  }

  trajectoryForRun(id: string, principal: Principal, attempt?: number): TrajectoryRun | undefined {
    const run = this.runRecord(id);
    if (!run || (run.groupId && !this.features.enabled("group-chat"))
      || run.ownerId !== principal.userId || run.appId !== principal.appId || !this.visibleRun(id, principal)) return;
    return this.trajectory.forRun(id, attempt);
  }

  trajectoryForOwner(principal: Principal, query: TrajectoryQuery): TrajectoryReport {
    return this.trajectory.forOwner(principal.userId, principal.appId, query, {
      where: `${visibleRunFilter} AND (? OR runs.group_id IS NULL)`,
      bindings: [...visibility(principal), Number(this.features.enabled("group-chat"))],
    });
  }

  modelBudgetDenied(claim: ClaimedRun): boolean {
    return this.modelUsage.denied(claim.id, claim.leaseId);
  }

  helperBudgetOperation(target: { claim: ClaimedRun; summaryModelId?: string; privateCheckpoint?: boolean } | { job: MemoryCaptureJob }, body: unknown, models?: AuxiliaryModels): unknown {
    if ("purpose" in target) return undefined; // Reject retired helper grants, including scratch access.
    return this.db.transaction(() => {
      const run = this.runRecord("claim" in target ? target.claim.id : target.job.runId);
      if (!run || !isWorkerMessage("HostRequest", body)) return undefined;
      if ("claim" in target) {
        if (run.state !== "running" || !this.authorized(run)
          || !this.db.get("SELECT 1 FROM run_leases WHERE run_id = ? AND id = ?", run.id, target.claim.leaseId)) return undefined;
        // The helper grant has a single private scratch slot. It never gives
        // access to the agent window store or to another conversation.
        if (body.operation === "get" || body.operation === "put") {
          if (body.key !== "history-progress-v3" || !run.conversationId || run.groupId || run.triggerSource
            || this.hostExecutionRequest(run.id)) return undefined;
          const row = this.privateProgress(run.id);
          if (body.operation === "get") {
            return row ? { encoding: "text", data: row.data } : null;
          }
          if (!("data" in body) || body.data.encoding !== "text" || body.data.data.length > 32_000) return false;
          this.db.cached(`INSERT INTO history_progress VALUES (?, ?, ?, ?) ON CONFLICT(conversation_id)
            DO UPDATE SET run_id = excluded.run_id, data = excluded.data, expires_at = excluded.expires_at`)
            .run(run.conversationId, row?.run_id ?? run.id, body.data.data, Date.now() + 86_400_000);
          return true;
        }
        if (body.operation !== "admit" && body.operation !== "report") return undefined;
        return this.applyModelBudget(run, target.claim.leaseId, "context_compaction", body, target.summaryModelId, target.privateCheckpoint, models);
      }
      if (body.operation !== "admit" && body.operation !== "report") return undefined;
      if (!this.ownsMemoryCapture(target.job) || !this.memoryCaptureSource(run.id)) return undefined;
      return this.applyModelBudget(run, target.job.lease, "memory_capture", body, undefined, false, models);
    });
  }

  private applyModelBudget(run: RunRecord, executionId: string, purpose: ModelCallPurpose,
                           body: Extract<AgentHostRequest, { operation: "admit" | "report" }>, summaryModelId?: string, privateCheckpoint = false,
                           models?: AuxiliaryModels): boolean | null {
    if (body.operation === "report") return this.modelUsage.report(run.id, executionId, body.modelCallId, body.usage);
    const fallback = body.auxiliary === "compaction_fallback";
    if (fallback && (purpose !== "context_compaction" || !models?.compactionFallback)) return false;
    const auxiliary = body.auxiliary === "room_routing" ? "room_routing" : body.auxiliary === "reply_opening";
    if (auxiliary && purpose !== "agent") return false;
    const hosted = this.hostExecutionRequest(run.id);
    const helper = hosted ? undefined : fallback ? models?.compactionFallback
      : purpose === "memory_capture" ? models?.memoryExtraction
      : auxiliary === "room_routing" ? models?.roomRouting : auxiliary ? models?.replyOpening : undefined;
    return this.modelUsage.admit({ runId: run.id, attempt: run.attempt ?? 0, botId: run.botId,
      userId: run.ownerId, appId: run.appId, modelId: helper ?? summaryModelId ?? this.runModel(run.id)?.id ?? null, purpose,
      automated: !!run.triggerSource || !!run.parentRunId || !!run.roomReply || purpose === "memory_capture",
    }, executionId, body.modelCallId, Date.now(), auxiliary, hosted?.budget?.maxModelCalls,
      privateCheckpoint && !!run.conversationId && !hosted && !run.groupId && !run.triggerSource && !run.parentRunId);
  }

  agentStateOperation(claim: ClaimedRun, body: unknown, preparePause: (tools: WorkerToolCall[]) => PreparedCall[],
                      steering = false, toolSchemas?: (names: readonly string[]) => ToolDefinition[], models?: AuxiliaryModels): unknown {
    return this.db.transaction(() => {
      const run = this.runRecord(claim.id);
      if (!run || !this.authorized(run)
        || !this.db.get("SELECT 1 FROM run_leases WHERE run_id = ? AND id = ?", claim.id, claim.leaseId)) return undefined;
      if (!isWorkerMessage("HostRequest", body)) throw new InvalidAgentState();
      // Only the host may populate the frozen audience for this attempt.
      if (run.groupId && (body.operation === "put" || body.operation === "reserve")
          && body.key === this.roomPeersKey(claim)) throw new InvalidAgentState();
      if (run.state === "cancelled") return this.agentState.settleCancelled?.(claim, body);
      if (run.state !== "running" && run.state !== "waiting_computer" && run.state !== "waiting_user") return undefined;
      // The previous checkpoint can only be read before a queued desktop tool starts.
      if (run.state === "waiting_computer" && body.operation !== "get") return undefined;
      if (run.state === "waiting_user" && body.operation !== "pause") return undefined;
      const isSteering = body.operation === "steeringPull" || body.operation === "steeringOffer" || body.operation === "steeringAck";
      if (isSteering && !steering) return undefined;
      const result = body.operation === "admit" || body.operation === "report" ? this.applyModelBudget(run, claim.leaseId, "agent", body, undefined, false, models)
        : body.operation === "steeringPull" ? this.steering.instructions(run)
        : body.operation === "steeringOffer" ? this.offerSteering(run, claim.leaseId, body.ids)
        : body.operation === "steeringAck" ? this.steering.acknowledge(run, body.ids)
        : body.operation === "toolImage" ? this.tools.image(run.id, run.attempt ?? 0, body.digest)
        : body.operation === "toolSchemas" ? toolSchemas?.(body.names)
        : body.operation === "group" ? this.agentGroupContext(run, body)
        : body.operation === "selectSpeakers" ? this.selectSpeakers(run, body.botIds)
        : body.operation === "quietRoom" ? this.selectSpeakers(run, "NONE")
        : body.operation === "pause" ? this.recordAgentPause(claim, body, preparePause) : this.agentState.apply(claim, body);
      if (result !== undefined && !isWorkerMessage(agentHostReplySchemas[body.operation], { value: result })) {
        throw new Error("Invalid Agent host callback reply");
      }
      return result;
    });
  }

  private recordAgentPause(claim: ClaimedRun, { event, tools }: Extract<AgentHostRequest, { operation: "pause" }>,
                           prepare: (tools: WorkerToolCall[]) => PreparedCall[]): null {
    if (event.payload.reason !== "awaiting_confirmation" || new Set(tools.map(({ interruptId }) => interruptId)).size !== tools.length
      || new Set(tools.map(({ callId }) => callId)).size !== tools.length) throw new InvalidAgentState();
    const digest = createHash("sha256").update(JSON.stringify(tools)).digest("hex");
    const prior = this.db.get<{ eventId: string; digest: string }>(
      "SELECT event_id AS eventId, tool_digest AS digest FROM agent_pause_receipts WHERE execution_id = ?", claim.leaseId);
    this.agentState.apply(claim, { operation: "record", event });
    if (prior) {
      if (prior.eventId !== event.event_id || prior.digest !== digest) throw new AgentStateConflict();
      return null;
    }
    if (!this.agentState.hasPause(claim, claim.leaseId)) throw new AgentStateConflict();
    this.writeToolPause(claim.id, claim.leaseId.replaceAll("-", ""), prepare(tools), Date.now() + 20 * 60_000, undefined, claim.leaseId);
    this.db.cached("INSERT INTO agent_pause_receipts VALUES (?, ?, ?)").run(claim.leaseId, event.event_id, digest);
    return null;
  }

  private agentGroupContext(run: RunRecord, { includeDeliveries, includeProjectRefs, includeMessageContext, includeResponsibility }:
    Omit<Extract<AgentHostRequest, { operation: "group" }>, "operation">) {
    if (!run.groupId || !run.originMessageId) return undefined;
    const group = this.groups.get(run.groupId);
    const entry = this.groups.message(run.groupId, run.originMessageId);
    const frozen = this.db.get<{ snapshot: string }>(`
      SELECT c.snapshot FROM agent_requests a JOIN context_snapshots c ON c.execution_id = a.context_execution_id
      WHERE a.run_id = ? AND a.attempt = ? AND c.run_id = a.run_id AND c.attempt = a.attempt`, run.id, run.attempt ?? 0);
    if (!group || !entry || !frozen) return undefined;
    // Older Workers reject unknown fields. A handoff has its own assignment and no public quote.
    const withContext = includeMessageContext && !run.parentRunId;
    const project = (item: GroupMessage) => ({ ...agentGroupMessage(item),
      ...(withContext && item.replyTo && { replyToMessageId: item.replyTo.messageId }) });
    const message = project(entry);
    const snapshot = JSON.parse(frozen.snapshot) as ContextSnapshot;
    const allowed = new Set(snapshot.fragments.flatMap((fragment) => fragment.kind === "source" ? [fragment.sourceId] : []));
    const visible = run.parentRunId ? []
      : this.groups.turnHistory(group.id, message.id).filter(({ id }) => allowed.has(id));
    // A queued human request is background for this turn, even if it mentions this Bot.
    const queued = new Set(withContext && visible.length ? this.db.all<{ id: string }>(`
      SELECT origin_message_id AS id FROM runs WHERE group_id = ? AND parent_run_id IS NULL AND state = 'queued'
        AND origin_message_id IN (SELECT value FROM json_each(?))`,
      group.id, JSON.stringify(visible.map(m => m.id))).map(row => row.id) : []);
    const messages = visible.map(item => ({ ...project(item),
      ...(item.authorKind === "user" && queued.has(item.id) && { queuedRequest: true }) }));
    const roundReplyIds = visible.filter(m => m.authorKind === "bot" && m.replyTo?.messageId === message.id).slice(-8).map(m => m.id);
    const { members, invitation, collective, assigned, responsibility } = this.roomSchedule(run, entry);
    // The answer can come from a different Bot than the audience chooser.
    // Resolve the current membership by ID, even for an invitation or a direct reply.
    const room = { groupId: group.id, name: group.name,
      ...(includeResponsibility && !run.parentRunId && !run.triggerSource && !this.automaticTeam(group.id)
        ? { responsibility } : {}) };
    if (invitation) {
      const source = { ...project(invitation), mentionedBotIds: [run.botId] };
      return { ...room, source, messages: messages.filter(m => m.id !== source.id) };
    }
    const mentionedBotIds = [...new Set([...assigned, run.botId])];
    const source = run.parentRunId ? { ...message, text: "", artifacts: [], mentionedBotIds }
      : { ...message, ...(collective ? { artifacts: [] } : {}), mentionedBotIds };
    const audience = this.roomAudience(run, entry, members);
    const peers = audience ? this.eligibleRoomPeers(run, members) : [];
    const candidates = members.filter(m => m.id === run.botId || peers.includes(m.id));
    const openFloor = audience && peers.length && entry.text;
    const speakerNames = assigned.flatMap(id => members.filter(m => m.id === id).map(m => m.name));
    // A delegate summary can omit the draft. Only attach text already published
    // by this parent in this group, never its pending delivery or another turn.
    const published = run.parentRunId && this.groups.replyForRun(group.id, run.parentRunId);
    // Only mark already visible replies. A draft, an invitation or a private
    // summary does not prove that a different Bot accepted and delivered.
    const deliveries = includeDeliveries && !run.parentRunId && this.automaticTeam(group.id)?.homeId === run.botId
      ? this.db.all<{ id: string; project: string }>(`
        SELECT m.id, s.project FROM messages m JOIN runs child ON child.id = m.run_id
        JOIN runs parent ON parent.id = child.parent_run_id
        JOIN project_turns pt ON pt.run_id = child.id
        JOIN bot_sessions s ON s.id = pt.session_id AND s.bot_id = child.bot_id AND s.conversation_id = m.conversation_id
        WHERE m.id IN (SELECT value FROM json_each(?)) AND m.conversation_id = ?
          AND child.group_id = m.conversation_id AND parent.group_id = m.conversation_id
          AND child.state = 'succeeded' AND m.author_kind = 'bot' AND m.author_id = child.bot_id
          AND parent.bot_id = ? AND child.bot_id <> parent.bot_id
          AND parent.owner_id = ? AND child.owner_id = parent.owner_id
      `, JSON.stringify(messages.map(m => m.id)), group.id, run.botId, run.ownerId) : [];
    // Keep the worker's request in sync with delegate's authorized roster even
    // when short history has already dropped an entire project.
    const projectRefs = includeDeliveries && includeProjectRefs && !run.parentRunId
      ? this.handoffTargets(run.id)?.bots.flatMap(bot => (bot.deliveries ?? []).map(ref =>
          ({ botId: bot.id, name: bot.name, messageId: ref.resume_from, project: ref.project }))) : undefined;
    return { ...room, source, messages,
      ...(projectRefs?.length ? { projectRefs } : {}),
      ...(deliveries.length ? {
        deliveredMessageIds: deliveries.map(row => row.id),
        deliveryProjects: Object.fromEntries(deliveries.map(row => [row.id, row.project])),
      } : {}),
      ...(openFloor && openFloor.length <= 8000 ? { openFloor: { text: openFloor, collaborate: audience.collaborate,
        botIds: candidates.map(m => m.id), members: candidates.map(m => m.name), ...(includeResponsibility && roomRoles(candidates)) } } : {}),
      ...(assigned.length && roundReplyIds.length ? { roundReplyIds } : {}),
      ...(speakerNames.length === assigned.length && speakerNames.length ? { speakerNames } : {}),
      ...(published && published.replyTo?.messageId === message.id ? { publicDraft: published.text.slice(0, 12_000).toWellFormed() } : {}) };
  }

  completedAgentReply(claim: ClaimedRun): string | undefined {
    return this.agentState.completedReply(claim, claim.leaseId);
  }

  nativeAgentFailure(claim: ClaimedRun) {
    return this.agentState.failure(claim, claim.leaseId);
  }

  hasNativePause(run: Run, executionId: string): boolean {
    return this.agentState.hasPause(run, executionId);
  }

  nativeAgentSnapshot(run: Run): NativeAgentSnapshot | undefined {
    const attempt = run.attempt ?? 0;
    const stored = this.db.get<{ body: string; toolBindings: string | null; memoryIds: string | null }>(
      "SELECT body, tool_bindings AS toolBindings, memory_ids AS memoryIds FROM agent_requests WHERE run_id = ? AND attempt = ?", run.id, attempt);
    if (!stored) return undefined;
    // Before bindings were snapshotted, only a recorded tool call can prove which grant was used.
    const toolBindings = stored.toolBindings === null ? Object.fromEntries(this.db.all<{ name: string; binding: string }>(`
      SELECT name, MIN(binding) AS binding FROM tool_calls WHERE run_id = ? AND attempt = ? AND binding IS NOT NULL
      GROUP BY name HAVING COUNT(DISTINCT binding) = 1`, run.id, attempt).map(({ name, binding }) => [name, binding]))
      : JSON.parse(stored.toolBindings) as NativeAgentSnapshot["toolBindings"];
    return { request: readSnapshot(stored.body) as ExecutionRequest, toolBindings,
      ...(stored.memoryIds !== null ? { memoryIds: JSON.parse(stored.memoryIds) as string[] } : {}) };
  }

  nativeAgentSessionId(run: ClaimedRun): string {
    return this.agentState.sessionId(run);
  }

  saveConnectorPublication(run: ClaimedRun, snapshot: NativeAgentSnapshot) {
    if (!this.hasNativePause(run, run.leaseId) || this.db.prepare(`
      UPDATE agent_requests SET body = ?, tool_bindings = ? WHERE run_id = ? AND attempt = ?
      AND EXISTS (SELECT 1 FROM run_leases WHERE run_id = ? AND id = ?)`)
      .run(packSnapshot(JSON.stringify(snapshot.request)), JSON.stringify(snapshot.toolBindings),
        run.id, run.attempt ?? 0, run.id, run.leaseId).changes !== 1) throw new InvalidAgentState();
  }

  rememberNativeRequest(run: ClaimedRun, snapshot: NativeAgentSnapshot): NativeAgentSnapshot {
    return this.db.transaction(() => {
      const saved = this.nativeAgentSnapshot(run);
      if (saved) return saved;
      const record = this.runRecord(run.id);
      const rootId = run.groupId ? run.parentRunId ?? run.id : run.conversationId ? run.id : this.specialist(run.id)?.rootId;
      if (record && rootId && !record.triggerSource && this.access.isHuman(record.ownerId) && this.authorized(record)) {
        const input = conversationInput(this.db, rootId, snapshot.request.input);
        if (input !== snapshot.request.input) snapshot = { ...snapshot, request: { ...snapshot.request, input } };
      }
      const conversationId = run.groupId ?? run.conversationId;
      let sessionId: string | null = null;
      // A paused turn owns its persistent checkpoint until it finishes. A
      // concurrent root uses the existing per-run fallback (null session_id).
      // Capture this in the snapshot so resumption never switches sessions.
      const overlappingHome = run.groupId && !run.parentRunId && this.db.get(`
        SELECT 1 FROM automatic_teams team JOIN runs prior ON prior.group_id = team.group_id
        WHERE team.group_id = ? AND team.home_id = ? AND prior.bot_id = team.home_id
          AND prior.id <> ? AND prior.state = 'running' AND prior.parent_run_id IS NULL
          AND NOT EXISTS (SELECT 1 FROM runs child WHERE child.parent_run_id = prior.id AND child.group_id IS NOT NULL)
          AND EXISTS (SELECT 1 FROM agent_requests snapshot WHERE snapshot.run_id = prior.id
            AND snapshot.attempt = prior.execution_attempt AND snapshot.session_id IS NOT NULL)`, run.groupId, run.botId, run.id);
      if (conversationId && !overlappingHome) {
        sessionId = ((run.parentRunId && run.groupId) || (run.conversationId && this.privateBotSender(run.id))
          ? this.db.get<{ id: string }>("SELECT session_id AS id FROM project_turns WHERE run_id = ?", run.id)?.id
          : undefined) ?? this.botSession(conversationId, run.botId);
      }
      this.db.cached(`INSERT INTO agent_requests (run_id, attempt, body, context_execution_id, session_id, tool_bindings, memory_ids)
        VALUES (?, ?, ?, ?, ?, ?, ?)`)
        .run(run.id, run.attempt ?? 0, packSnapshot(JSON.stringify(snapshot.request)), run.leaseId, sessionId, JSON.stringify(snapshot.toolBindings),
          snapshot.memoryIds ? JSON.stringify(snapshot.memoryIds) : null);
      // Selecting a speaker or staying silent requires a frozen roster even
      // when the human has disabled tools for the reply.
      if (record?.groupId && record.originMessageId) {
        const source = this.groups.message(record.groupId, record.originMessageId);
        const members = this.groups.members(record.groupId).filter(m => m.kind === "bot");
        if (source && this.roomAudience(record, source, members)) {
          const peers = this.groupTargets(run.id, true)?.bots.map(bot => bot.id) ?? [];
          const key = this.roomPeersKey(run);
          this.agentState.apply(run, { operation: "put", key, data: { encoding: "text", data: JSON.stringify(peers) } });
        }
      }
      return snapshot;
    });
  }

  runCreatedAt(runId: string): string | undefined {
    return this.db.get<{ at: string }>("SELECT at FROM events WHERE run_id = ? ORDER BY id LIMIT 1", runId)?.at;
  }

  runContext(run: Run, attempt?: number): RunContext | undefined {
    const row = this.db.get<{ attempt: number; createdAt: string; snapshot: string }>(`
      SELECT attempt, created_at AS createdAt, snapshot FROM context_snapshots
      WHERE run_id = ? AND (? IS NULL OR attempt = ?) ORDER BY rowid DESC LIMIT 1
    `, run.id, attempt ?? null, attempt ?? null);
    if (!row) return undefined;
    const saved = JSON.parse(row.snapshot) as ContextSnapshot;
    const history = run.groupId || this.specialist(run.id) || this.privateBotSender(run.id) || saved.sourceRevision !== undefined ? this.historyBefore(run) : this.privateHistoryBefore(run, {
      sourceIds: saved.fragments.flatMap(fragment => fragment.kind === "source" ? [fragment.sourceId] : fragment.sourceIds),
    });
    return { ...saved, runId: run.id, attempt: row.attempt, createdAt: row.createdAt,
      modelHistory: materializeContext(history, saved.fragments) };
  }

  // Once a stream flattens a tool call, later chunks can contain its arguments.
  // Never publish the tail, even when it arrives without the opening marker.
  private readonly withheldPreviews = new WeakSet<ClaimedRun>();
  // Opening acknowledgements stay visible across steering until the revised reply starts streaming.
  private readonly openingPreviews = new Set<string>();
  // A steering update offered to the model supersedes whatever draft is currently previewed.
  // The next visible output of that lease replaces the preview instead of appending to it.
  private readonly supersededPreviews = new Map<string, string>();

  appendRunOutput(claim: ClaimedRun, text: string, phase?: "opening" | "replace"): void {
    if (this.withheldPreviews.has(claim)) return;
    this.db.transaction(() => {
      const run = this.runRecord(claim.id);
      if (!run || run.state !== "running" || (run.handoffBotId && phase !== "opening") || !this.authorized(run)
        || !this.db.get(`SELECT 1 FROM run_leases WHERE run_id = ? AND id = ?
          AND NOT EXISTS (SELECT 1 FROM agent_pause_receipts WHERE execution_id = run_leases.id)`, claim.id, claim.leaseId)) return;
      if (phase === "opening" && run.outputPreview) return;
      const superseded = phase !== "opening" && this.supersededPreviews.get(claim.id) === claim.leaseId;
      const replacing = phase === "replace" || superseded;
      const preview = replacing ? "" : run.outputPreview ?? "";
      const delta = text.slice(0, phase === "opening" ? 220 : 64_000 - preview.length).toWellFormed();
      if (!delta) return;
      if (run.groupId && (containsRoomProtocol(preview + delta) || this.unconfirmedReply(run))) {
        this.withheldPreviews.add(claim);
        this.clearRunOutput(run.id);
        return;
      }
      if (run.groupId && this.publicTeamText(run, delta, preview) !== delta) {
        // Withhold the rest of this draft. Replacing just this delta can
        // expose a split reference or corrupt the stream's revision cursor.
        this.withheldPreviews.add(claim);
        return;
      }
      const replace = replacing && !!run.outputPreview;
      if (superseded) this.supersededPreviews.delete(claim.id);
      if (phase === "opening") this.openingPreviews.add(run.id);
      else this.openingPreviews.delete(run.id);
      this.writeRunOutput(run.id, run, (run.outputRevision ?? 0) + 1, preview + delta, delta, replace);
    });
  }

  private offerSteering(run: Run, leaseId: string, ids: string[]): null {
    if (this.steering.offer(run, ids)) {
      if (!this.openingPreviews.has(run.id)) this.clearRunOutput(run.id);
      this.supersededPreviews.set(run.id, leaseId);
    }
    return null;
  }

  private clearRunOutput(runId: string): void {
    this.openingPreviews.delete(runId);
    this.supersededPreviews.delete(runId);
    const existing = this.db.get<Pick<Run, "groupId" | "conversationId" | "attempt"> & { revision: number }>(`
      SELECT group_id AS groupId, conversation_id AS conversationId, execution_attempt AS attempt, output_revision AS revision
      FROM runs WHERE id = ? AND output_preview IS NOT NULL
    `, runId);
    if (existing) this.writeRunOutput(runId, existing, existing.revision + 1, null, null);
  }

  latestContinuationCheckpoint(runId: string): ContinuationCheckpoint | undefined {
    const row = this.db.get<{ payload: string }>(
      "SELECT payload FROM events WHERE run_id = ? AND kind = 'run.continuation_checkpoint' ORDER BY id DESC LIMIT 1",
      runId,
    );
    if (!row) return undefined;
    // The local write boundary is never part of the Worker protocol.
    const { writeBoundary, ...checkpoint } = JSON.parse(row.payload) as ContinuationCheckpoint & { writeBoundary?: string };
    return checkpoint;
  }

  hasDeniedAction(runId: string, attempt: number): boolean {
    return !!this.db.get(
      // Invalid or unavailable tools also get a denied receipt, but no effect
      // or action. Keep real denials sticky, including older action records.
      `SELECT 1 FROM tool_calls c
       WHERE c.run_id = ? AND c.attempt = ? AND c.status = 'denied'
         AND (c.effect IS NOT NULL OR EXISTS (SELECT 1 FROM action_requests a WHERE a.id = c.id))
       LIMIT 1`,
      runId, attempt,
    );
  }

  recentToolFingerprints(runId: string, attempt: number, limit = 16, scope: "all" | "work" = "all"): ToolCallFingerprint[] {
    const rows = this.db.all<{ name: string; effect: string | null; parameters: string; status: string; content: string | null }>(`
      SELECT name, effect, parameters, status, content FROM tool_calls
      WHERE run_id = ? AND attempt = ? AND status IN ('complete', 'failed')
        AND (? OR binding IS NOT ?)
      ORDER BY rowid DESC LIMIT ?
    `, runId, attempt, Number(scope === "all"), runProgressBinding, limit).reverse();
    return rows.map((row) => ({
      name: row.name,
      read: row.effect === "read",
      argsHash: createHash("sha256").update(row.parameters ?? "").digest("hex").slice(0, 16),
      resultHash: createHash("sha256").update(`${row.status}:${row.content ?? ""}`).digest("hex").slice(0, 16),
      ok: row.status === "complete",
    }));
  }

  buildContinuationCheckpoint(run: ClaimedRun, nextRound: number, maxRounds: number, previousSummary: string): ContinuationCheckpoint {
    const attempt = run.attempt ?? 0;
    const progressUpdates = this.progressUpdatesFor(run.id).filter(u => u.kind !== "checkin").slice(-8).map((u) => u.text);
    const toolRows = this.db.all<{ id: string; name: string; effect: string | null; status: string; content: string | null }>(`
      SELECT id, name, effect, status, content FROM tool_calls WHERE rowid IN (
        SELECT position FROM (
          SELECT rowid AS position, effect, status,
            row_number() OVER (ORDER BY rowid DESC) AS recency
          FROM tool_calls WHERE run_id = ? AND attempt = ? AND status IN ('complete', 'failed')
            AND binding IS NOT ?
        ) ORDER BY (recency <= 8) DESC, (effect = 'write' AND status = 'complete') DESC, position DESC LIMIT 24
      ) ORDER BY rowid
    `, run.id, attempt, runProgressBinding);
    const completedTools: ContinuationToolReceipt[] = toolRows.map((row) => ({
      name: row.name,
      ...(row.effect ? { effect: row.effect as ContinuationToolReceipt["effect"] } : {}),
      ok: row.status === "complete",
      ...(row.status === "complete" && reportedFailure(row.content) && { reportedFailure: true }),
      summary: redactProgressText((row.content ?? "").slice(0, 320)),
      ...(row.status === "complete" && row.name !== "read_tool_result"
        && (row.content?.length ?? 0) > maxProgressTextLength && { resultId: row.id }),
    }));
    const steering = this.steering.list(run, attempt).slice(-8).map((item) => item.text.slice(0, 1000));
    const artifactNames = this.db.all<{ name: string }>(
      "SELECT name FROM artifacts WHERE run_id = ? ORDER BY rowid DESC LIMIT 8",
      run.id,
    ).map((r) => r.name.slice(0, 160));
    return {
      round: nextRound,
      maxRounds,
      previousSummary: previousSummary.slice(0, 2000).toWellFormed(),
      progressUpdates,
      completedTools,
      steering,
      artifactNames,
    };
  }

  continueRun(run: ClaimedRun, checkpoint: ContinuationCheckpoint, _policy?: ProgressPolicy): boolean {
    let continued = false;
    this.db.transaction(() => {
      const current = this.runRecord(run.id);
      if (!current || current.state !== "running" || !this.authorized(current)) return;
      if (!this.db.get("SELECT 1 FROM run_leases WHERE run_id = ? AND id = ?", run.id, run.leaseId)) return;
      if (!this.openingPreviews.has(run.id)) this.clearRunOutput(run.id);
      this.db.cached("UPDATE runs SET state = 'queued' WHERE id = ? AND state = 'running'").run(run.id);
      this.db.cached("DELETE FROM agent_requests WHERE run_id = ? AND attempt = ?").run(run.id, run.attempt ?? 0);
      this.db.cached("DELETE FROM agent_windows WHERE run_id = ? AND attempt = ?").run(run.id, run.attempt ?? 0);
      this.tools.clearPause(run.id);
      this.db.cached("DELETE FROM context_snapshots WHERE run_id = ? AND execution_id = ?").run(run.id, run.leaseId);
      const writeBoundary = this.db.get<{ id: string }>(`SELECT id FROM tool_calls
        WHERE run_id = ? AND attempt = ? AND effect = 'write' AND status = 'complete'
        ORDER BY rowid DESC LIMIT 1`, run.id, run.attempt ?? 0)?.id;
      this.db.cached("INSERT INTO events (run_id, state, at, kind, reference_id, payload) VALUES (?, '', ?, 'run.continuation_checkpoint', ?, ?)")
        .run(run.id, new Date().toISOString(), String(checkpoint.round), JSON.stringify({ ...checkpoint, writeBoundary }));
      this.addEvent(run.id, "queued", true, undefined, checkpoint.round);
      continued = true;
    });
    return continued;
  }

  recordRunProgress(
    runId: string,
    input: { kind: RunProgressKind; text: string; dedupeKey?: string; nowMs?: number },
    policy?: ProgressPolicy,
  ): { recorded: true; update: RunProgressUpdate } | { recorded: false; reason: string } {
    return this.db.transaction(() => {
      const run = this.db.get<Pick<Run, "state" | "conversationId" | "groupId">>(
        `SELECT ${projectedState} AS state, conversation_id AS conversationId, group_id AS groupId FROM runs WHERE id = ?`,
        runId,
      );
      if (!run) return { recorded: false as const, reason: "missing" };
      if (this.replyOptions(runId)?.progress?.mode === "off") return { recorded: false as const, reason: "disabled" };
      const existingRows = this.db.all<{ id: number; payload: string; dedupeKey: string | null }>(
        "SELECT id, payload, reference_id AS dedupeKey FROM events WHERE run_id = ? AND kind = 'run.progress_updated' ORDER BY id ASC",
        runId,
      ).map(({ id, payload, dedupeKey }) => ({ id, ...(JSON.parse(payload) as RunProgressUpdate), dedupeKey: dedupeKey ?? "" }));
      const nowMs = input.nowMs ?? Date.now();
      const decision = evaluateProgressUpdate(
        existingRows,
        { kind: input.kind, text: input.text, dedupeKey: input.dedupeKey, atMs: nowMs },
        run.state,
        policy,
      );
      if (!decision.accept) return { recorded: false as const, reason: decision.reason };
      const at = new Date(nowMs).toISOString();
      const maxSeq = existingRows.reduce((max, row) => Math.max(max, row.sequence), 0);
      const dropSeq = decision.replaceSequence ?? decision.evictSequence;
      if (dropSeq !== undefined) {
        const victim = existingRows.find((row) => row.sequence === dropSeq);
        if (victim) this.db.cached("DELETE FROM events WHERE id = ?").run(victim.id);
      }
      const sequence = decision.replaceSequence ?? (maxSeq + 1);
      const update: RunProgressUpdate = { sequence, kind: input.kind, text: decision.text, at };
      this.db.cached("INSERT INTO events (run_id, state, at, kind, reference_id, payload) VALUES (?, '', ?, 'run.progress_updated', ?, ?)")
        .run(runId, at, decision.dedupeKey, JSON.stringify(update));
      this.runEventChanged(runId, run.conversationId);
      return { recorded: true as const, update };
    });
  }

  activeProgressCandidates(): {
    id: string;
    input: string;
    state: RunState;
    startedAt: string;
    lastVisibleAt: string | null;
    activeTool: string | null;
    activeChildren: number;
    returnedSteps: number;
    throttled: boolean;
    existingCount: number;
    lastMilestone: string | null;
  }[] {
    const rows = this.db.all<{
      id: string;
      input: string;
      state: RunState;
      throttled: number | null;
      startedAt: string | null;
      lastVisibleAt: string | null;
      activeTool: string | null;
      activeChildren: number;
      returnedSteps: number;
    }>(`
      SELECT
        runs.id AS id,
        runs.input AS input,
        ${projectedState} AS state,
        (SELECT MIN(e.at) FROM events e WHERE e.run_id = runs.id AND e.kind = 'run.state_changed' AND e.state = 'running') AS startedAt,
        (SELECT MAX(e.at) FROM events e WHERE e.run_id = runs.id AND (e.kind = 'run.progress_updated' OR (e.kind = 'run.output_changed' AND json_extract(e.payload, '$.delta') IS NOT NULL))) AS lastVisibleAt,
        (SELECT tc.name FROM tool_calls tc WHERE tc.run_id = runs.id AND tc.status IN ('executing', 'ready', 'pending') ORDER BY tc.rowid DESC LIMIT 1) AS activeTool,
        (SELECT COUNT(*) FROM tool_calls tc WHERE tc.run_id = runs.id AND tc.attempt = runs.execution_attempt
          AND tc.status = 'complete' AND tc.name != 'report_progress') AS returnedSteps,
        (SELECT CASE WHEN mc.denied = 0 AND json_valid(mc.usage) THEN
          json_extract(mc.usage, '$.status') = 'unknown' AND json_extract(mc.usage, '$.reason') = 'model_http_429' END
          FROM agent_model_calls mc WHERE mc.run_id = runs.id AND mc.attempt = runs.execution_attempt
          AND mc.purpose = 'agent' ORDER BY mc.rowid DESC LIMIT 1) AS throttled,
        (SELECT COUNT(*) FROM subagent_tasks st JOIN runs cr ON cr.id = st.child_id
          WHERE st.root_id = runs.id AND cr.state IN ('queued', 'running')) AS activeChildren
      FROM runs
      WHERE runs.conversation_id IS NOT NULL
        AND runs.group_id IS NULL
        AND runs.parent_run_id IS NULL
        AND runs.application_id IS NULL
        AND runs.state = 'running'
    `);
    return rows
      .filter((row): row is typeof row & { startedAt: string } =>
        Boolean(row.startedAt) && (row.state === "running" || row.state === "waiting_child" || row.state === "waiting_computer"))
      .map((row) => {
        const updates = this.progressUpdatesFor(row.id);
        const lastMilestone = [...updates].reverse().find((u) => u.kind !== "checkin")?.text ?? null;
        return { ...row, throttled: row.throttled === 1, existingCount: updates.length, lastMilestone };
      });
  }

  private writeRunOutput(runId: string, { groupId, conversationId, attempt }: Pick<Run, "groupId" | "conversationId" | "attempt">,
                         revision: number, preview: string | null, delta: string | null, replace = false): void {
    const change: RunOutputChange = { revision, delta, ...(replace ? { replace: true } : {}) };
    const at = new Date().toISOString();
    this.db.cached("UPDATE runs SET output_preview = ?, output_revision = ? WHERE id = ?").run(preview, revision, runId);
    this.db.cached("INSERT INTO events (run_id, state, at, kind, payload) VALUES (?, '', ?, 'run.output_changed', ?)")
      .run(runId, at, JSON.stringify(change));
    this.runEventChanged(runId, conversationId);
    if (groupId) this.groups.addEvent(groupId, { type: "group.run.output_changed", runId, attempt, change }, at);
  }

  private addEvent(runId: string, state: RunState, keepQueueOrder = false, stage?: RunFailureStage, continuationRound?: number): void {
    const at = new Date().toISOString();
    const route = this.db.get<Pick<Run, "groupId" | "conversationId" | "attempt" | "error"> & { messageId: string; invitationMessageId: string | null }>(`
      SELECT conversation_id AS conversationId, group_id AS groupId, origin_message_id AS messageId, ${invitationColumn},
             execution_attempt AS attempt, error FROM runs WHERE id = ?
    `, runId);
    const attempt = route?.attempt;
    const error = state === "failed" || state === "interrupted" ? route?.error : null;
    const detail = {
      ...(error ? { error, failureStage: failureStage(error, stage) } : {}),
      ...(continuationRound ? { continuationRound } : {}),
    };
    const entry = this.db.cached("INSERT INTO events (run_id, state, at, payload) VALUES (?, ?, ?, ?)")
      .run(runId, state, at, attempt || error || continuationRound ? JSON.stringify({ attempt: attempt || undefined, ...detail }) : null);
    this.recordRunDiagnostic(runId, { event: "run.state_changed", state, at, eventId: Number(entry.lastInsertRowid), ...detail }, attempt);
    if (state === "queued" && !keepQueueOrder) {
      this.db.cached("UPDATE runs SET queue_order = ? WHERE id = ?").run(entry.lastInsertRowid, runId);
    }
    this.runEventChanged(runId, route?.conversationId);
    if (isTerminal(state)) {
      this.resolveSpecialistWait(runId);
      if (route?.conversationId && !route.groupId) this.resolvePeerWait(runId);
      for (const task of this.db.all<{ id: string }>("SELECT child_id AS id FROM subagent_tasks WHERE root_id = ?", runId)) {
        this.stopSpecialist(task.id);
      }
    }
    if (route?.groupId) {
      this.addGroupRunEvent(route.groupId, route.messageId, this.withTeamProgress(this.getRun(runId)!), state, at, route.invitationMessageId);
    } else if (isTerminal(state)) {
      const coordinator = this.groupTeam.task(runId)?.coordinatorId;
      const root = coordinator && this.runRecord(coordinator);
      if (root && root.groupId && root.originMessageId && !isTerminal(root.state)) {
        this.addGroupRunEvent(root.groupId, root.originMessageId, this.withTeamProgress(root), root.state, at);
      }
    }
  }

  private addGroupRunEvent(groupId: string, messageId: string, run: Run, state: RunState, at: string, invitationMessageId?: string | null) {
    const { id, botId, parentRunId, childRunId, attempt, teamProgress } = run;
    this.groups.addEvent(groupId, {
      type: "group.run.state_changed", run: { id, botId, parentRunId, childRunId, state, attempt,
        ...(teamProgress && { teamProgress }) }, sourceMessageId: messageId, ...(invitationMessageId && { invitationMessageId }),
    }, at);
  }

  observeRuns(observer: DiagnosticObserver): void {
    this.diagnosticObserver = observer;
  }

  recordRunDiagnostic(runId: string, activity: DiagnosticActivity, attempt?: number): void {
    if (!this.diagnosticObserver) return;
    this.db.afterCommit(() => {
      try {
        const trace = runTrace(this.db, runId, attempt);
        if (!trace) return;
        if (activity.event === "run.state_changed") {
          if (isTerminal(activity.state)) activity.prefixInvalidations = prefixInvalidations(this.db, runId, trace.attempt);
          const prior = this.db.get<{ at: string }>(`SELECT at FROM events WHERE run_id = ? AND kind = 'run.state_changed'
            AND id < ? ORDER BY id DESC LIMIT 1`, runId, activity.eventId);
          if (prior) activity.elapsedMs = Math.max(0, Date.parse(activity.at) - Date.parse(prior.at));
        }
        this.diagnosticObserver?.({ ...trace, ...activity });
      } catch {
        // Diagnostics cannot change the outcome of an already committed operation.
      }
    });
  }

  private runEventChanged(runId: string, conversationId: string | null | undefined): void {
    this.db.eventChanged(`run:${runId}`);
    this.db.eventChanged("runs");
    if (conversationId) this.db.eventChanged(`conversation:${conversationId}`);
  }

  eventsAfter(runId: string, cursor: number, deliveryPrincipal?: Principal, limit = -1): RunEvent[] {
    return this.readRunEvents("run_id = ?", runId, cursor, !!deliveryPrincipal && this.deliveryOwner(runId, deliveryPrincipal), limit);
  }

  runEventPage(runId: string, cursor: number, deliveryPrincipal?: Principal) {
    const entries = this.eventsAfter(runId, cursor, deliveryPrincipal, eventPageSize + 1);
    return { events: entries.slice(0, eventPageSize), more: entries.length > eventPageSize };
  }

  canReadExecutionEvents(runId: string, principal: Principal): boolean {
    if (!this.deliveryOwner(runId, principal) || !this.canReadRunEvent(runId, principal)) return false;
    // The operator's local session belongs to the application that started it.
    return !this.db.get(`SELECT 1 FROM runs r JOIN bots b ON b.id = r.bot_id
      WHERE r.id = ? AND b.harness_id IS NOT NULL AND r.application_id IS NOT ?`, runId, principal.appId);
  }

  executionEventPage(runId: string, cursor: number, principal: Principal) {
    if (!Number.isSafeInteger(cursor) || cursor < 0) throw new RangeError("Invalid execution event cursor");
    if (!this.canReadExecutionEvents(runId, principal)) return undefined;
    const run = this.getRun(runId);
    if (!run) return undefined;
    const rows = this.db.all<{ id: number; runId: string; attempt: number; at: string; detail: string }>(`
      SELECT id, run_id AS runId, attempt, at, detail FROM run_execution_events
      WHERE run_id = ? AND id > ? ORDER BY id LIMIT ${eventPageSize + 1}
    `, runId, cursor);
    return {
      events: rows.slice(0, eventPageSize).map(({ detail, ...identity }) => ({ ...JSON.parse(detail), ...identity }) as ExecutionEvent),
      more: rows.length > eventPageSize,
      terminal: isTerminal(run.state),
    };
  }

  conversationEventsAfter(conversationId: string, cursor: number): RunEvent[] {
    const latest = this.db.get<{ id: number }>("SELECT COALESCE(MAX(id), 0) AS id FROM events")!.id;
    if (cursor >= latest) return [];
    // For small live deltas, drive from the events PK to avoid scanning all runs in the conversation.
    if (latest - cursor <= 256) {
      return this.db.all<RunEventRow>(`
        SELECT ${eventColumns} FROM events CROSS JOIN runs ON runs.id = events.run_id
        WHERE events.id > ? AND events.id <= ? AND runs.conversation_id = ? AND kind NOT IN ('run.delivery_changed', 'run.continuation_checkpoint')
        ORDER BY events.id LIMIT ?
      `, cursor, latest, conversationId, eventPageSize).map(publicRunEvent);
    }
    return this.readRunEvents("run_id IN (SELECT id FROM runs WHERE conversation_id = ?)", conversationId, cursor, false, eventPageSize);
  }

  private runFeedVisibility(principal: Principal) {
    return [...visibility(principal), Number(this.features.enabled("group-chat")), principal.userId];
  }

  visibleRunEvents(principal: Principal, { runId, conversationId }: RunEventFilter, cursor: number) {
    // Even an empty page can advance past events outside this subscriber's scope.
    const latest = this.db.get<{ id: number }>("SELECT COALESCE(MAX(id), 0) AS id FROM events")!.id;
    if (cursor >= latest) return { events: [], scanned: latest };
    const scope: string[] = [];
    const keys: string[] = [];
    if (runId) {
      scope.push("events.run_id = ?");
      keys.push(runId);
    }
    if (conversationId) {
      scope.push("runs.conversation_id = ?");
      keys.push(conversationId);
    }
    // For small live deltas on a conversation feed, drive from events PK rather than scanning all conversation runs.
    const joinKind = conversationId && !runId && latest - cursor <= 256 ? "CROSS JOIN" : "JOIN";
    const rows = this.db.all<RunEventRow>(`
      SELECT ${eventColumns} FROM events ${joinKind} runs ON runs.id = events.run_id
      WHERE events.id > ? AND events.id <= ? AND ${visibleRunFeed}
      ${scope.length ? "AND " + scope.join(" AND ") : ""}
      ORDER BY events.id LIMIT ${eventPageSize}
    `, cursor, latest, ...this.runFeedVisibility(principal), ...keys);
    return { events: rows.map(publicRunEvent), scanned: rows.length === eventPageSize ? rows.at(-1)!.id : latest };
  }

  canReadRunEvent(runId: string, principal: Principal, delivery = false): boolean {
    return !!this.db.get(`SELECT 1 FROM runs WHERE id = ? AND ${visibleRunFilter}
      AND (? OR group_id IS NULL) AND (? = 0 OR owner_id = ?)`,
      runId, ...visibility(principal), Number(this.features.enabled("group-chat")), Number(delivery), principal.userId);
  }

  private readRunEvents(scope: string, id: string, cursor: number, includeDeliveries: boolean, limit: number): RunEvent[] {
    return this.db.all<RunEventRow>(`
      SELECT ${eventColumns} FROM events
      WHERE ${scope} AND events.id > ? AND kind <> 'run.continuation_checkpoint' AND (? OR kind <> 'run.delivery_changed') ORDER BY events.id LIMIT ?
    `, id, cursor, Number(includeDeliveries), limit).map(publicRunEvent);
  }

  private interruptTools(runId: string): void {
    const expired = this.actions.expire(runId);
    this.tools.interrupt(runId);
    this.db.cached("UPDATE host_tool_waits SET cancelled = 1 WHERE run_id = ? AND resolution_hash IS NULL").run(runId);
    for (const id of expired) this.addDetailEvent(runId, "action.expired", id);
  }

  private addDetailEvent(runId: string, type: ActionInboxEvent["type"] | "artifact.published", referenceId: string): void {
    this.db.cached("INSERT INTO events (run_id, state, at, kind, reference_id) VALUES (?, '', ?, ?, ?)")
      .run(runId, new Date().toISOString(), type, referenceId);
    const run = this.db.get<Pick<Run, "conversationId">>("SELECT conversation_id AS conversationId FROM runs WHERE id = ?", runId);
    this.runEventChanged(runId, run?.conversationId);
    if (type !== "artifact.published") this.db.eventChanged("actions");
  }

  listMemories(botId: string, limit?: number, visibility?: MemoryVisibility) {
    return this.memories.listMemories(botId, limit, visibility);
  }

  /** Local projection for trusted persistent recall plugins. Revision and expiry govern refresh. */
  memoryProjection() {
    const bots = this.db.all<{ id: string }>("SELECT DISTINCT bot_id AS id FROM memories WHERE deleted_at IS NULL");
    return { path: this.db.location(), notes: bots.flatMap(({ id }) => [...this.iterateMemories(id)]) };
  }

  memoryRevision() {
    return this.memories.memoryRevision();
  }

  groupDecisions(groupId: string, query?: string) {
    return this.memories.groupDecisions(groupId, query);
  }

  searchGroupMemories(groupId: string, publishers: readonly string[], query: string) {
    return this.memories.searchGroupMemories(groupId, publishers, query);
  }

  searchMemories(botId: string, query: string, visibility?: MemoryVisibility, groupId?: string | null) {
    return this.memories.searchMemories(botId, query, visibility, groupId);
  }

  exportMemoryPage(botId: string, cursor?: string) {
    return this.memories.exportMemoryPage(botId, cursor);
  }

  hasMemories(botId: string, visibility?: MemoryVisibility, groupId?: string | null) {
    return this.db.hasTable("memories") && this.memories.hasMemories(botId, visibility, groupId);
  }

  iterateMemories(botId: string, visibility?: MemoryVisibility) {
    return this.memories.iterateMemories(botId, visibility);
  }

  recallCandidates(botId: string, input: string, recentLimit: number, visibility?: MemoryVisibility, groupId?: string | null) {
    // Background recall before the first note needs neither FTS nor revision tables.
    if (!this.db.hasTable("memories")) return [];
    return this.memories.recallCandidates(botId, input, recentLimit, visibility, groupId);
  }

  addExpiringMemory(botId: string, text: string, expiresAt: string, source?: MemorySource) {
    return this.memories.addExpiringMemory(botId, text, expiresAt, source);
  }

  importMemories(botId: string, notes: MemoryImportItem[], source: MemorySource): MemoryImportResult {
    return this.memories.importMemories(botId, notes, source);
  }

  addMemory(botId: string, text: string, settings?: MemorySettings, source?: MemorySource) {
    return this.memories.addMemory(botId, text, settings, source);
  }

  captureMemories(botId: string, texts: readonly string[], source: MemorySource & { runId: string }): void {
    this.memories.captureMemories(botId, texts, source);
  }

  reconcileCapturedMemories(botId: string, changes: readonly CapturedMemoryChange[], source: MemorySource & { runId: string }): void {
    this.memories.reconcileCapturedMemories(botId, changes, source);
  }

  updateMemory(botId: string, memoryId: string, edit: MemoryEdit, source?: MemorySource) {
    return this.memories.updateMemory(botId, memoryId, edit, source);
  }

  deleteMemory(botId: string, memoryId: string, source?: MemorySource) {
    return this.memories.deleteMemory(botId, memoryId, source);
  }

  deleteMemoryIfVersion(botId: string, memoryId: string, expectedVersion: number, source?: MemorySource) {
    return this.memories.deleteMemoryIfVersion(botId, memoryId, expectedVersion, source);
  }

  findMemories(botId: string, exactTextOrId: string) {
    return this.memories.findMemories(botId, exactTextOrId);
  }

  memoryHistory(botId: string, memoryId: string) {
    return this.memories.memoryHistory(botId, memoryId);
  }

  close(): void {
    checkpointWalTruncate(this.db);
    this.db.close();
  }
}
