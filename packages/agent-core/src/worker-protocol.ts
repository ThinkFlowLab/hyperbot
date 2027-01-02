import type { ModelBudgetGrant, McpConnection, McpCatalogTool, McpCatalogResource, McpCallReply, SkillResource } from "@hyperbot/core";
import type { BotModel, BotModelCatalog, ExecutionRequest, GroupMessage, NativeToolResume, ToolCatalogEntry, ToolDefinition, WorkerToolCall, WorkerToolReply } from "@hyperbot/contracts";
import schema from "@hyperbot/contracts/worker-protocol-v1.json" with { type: "json" };
import { Ajv2020 } from "ajv/dist/2020.js";

const validators = new Ajv2020().addSchema(schema);

type RunEnvelope = Pick<ExecutionRequest, "protocol" | "runId">;
type Continuation = RunEnvelope & { continuation: string; persistent?: NativeToolResume | null };
type Answer = RunEnvelope & { output: string; finalizedAtLimit?: boolean };
type Pause = RunEnvelope & { continuation: string; tools: WorkerToolCall[] };
type WorkerError = { error: string };

export type AgentHostEvent = {
  event_id: string;
  agent_id: string;
  execution_id: string;
  local_seq: number;
  namespace_id: "hyperbot";
  request_id: string;
  session_id: string;
  source_ref: string;
} & (
  | { event_type: "execution.final"; payload: { status: "completed" | "ignored" | "cancelled" | "failed"; output_refs?: string[] } }
  | { event_type: "execution.paused"; payload: { reason: string } }
  | { event_type: "output.proposed"; payload: { output_id: string; target_ref: string; share_mode: string; text?: string | null } }
  | { event_type: "participation.decided" | "execution.started" | "progress.updated" | "reply.delta" | "model.completed"
      | "tool.intent" | "tool.completed" | "window.switched"; payload: Record<string, unknown> }
);

export type AgentHostWindowData = { encoding: "text" | "base64"; data: string };
export type AgentHostWindowRequest =
  | { operation: "get" | "scan" | "delete" | "deletePrefix"; key: string }
  | { operation: "put" | "reserve"; key: string; data: AgentHostWindowData; expiresIn?: number | null };

type HostGroupMessage = Omit<GroupMessage, "authorSubjectKind" | "sourceArtifactIds" | "routing" | "replyTo">
  & { replyToMessageId?: string | null; queuedRequest?: boolean };

export type AgentHostRequest =
  | { operation: "record"; event: AgentHostEvent }
  | { operation: "pause"; event: Extract<AgentHostEvent, { event_type: "execution.paused" }>; tools: WorkerToolCall[] }
  | { operation: "read"; executionId: string }
  | { operation: "admit"; modelCallId: string; auxiliary?: "reply_opening" | "room_routing" | "compaction_fallback" | null }
  | { operation: "report"; modelCallId: string; usage:
      | { status: "known"; prefix?: { system: string; tools: string } | null; input_tokens: number; output_tokens: number; cached_input_tokens?: number | null; reason?: string | null }
      | { status: "unknown"; input_tokens?: null; output_tokens?: null; reason: string } }
  | { operation: "group"; includeDeliveries?: boolean; includeProjectRefs?: boolean; includeMessageContext?: boolean; includeResponsibility?: boolean }
  | { operation: "selectSpeakers"; botIds: string[] }
  | { operation: "quietRoom" }
  | { operation: "toolImage"; digest: string }
  | { operation: "toolSchemas"; names: string[] }
  | { operation: "steeringPull"; afterCount?: number | null }
  | { operation: "steeringOffer"; ids: string[] }
  | { operation: "steeringAck"; ids: string[] }
  | AgentHostWindowRequest;

export const agentHostReplySchemas = {
  record: "HostCommitReply",
  pause: "HostCommitReply",
  read: "HostHistoryReply",
  admit: "HostBooleanReply",
  report: "HostCommitReply",
  group: "HostGroupReply",
  selectSpeakers: "HostBooleanReply",
  quietRoom: "HostBooleanReply",
  toolImage: "HostToolImageReply",
  toolSchemas: "HostToolSchemasReply",
  steeringPull: "HostSteeringReply",
  steeringOffer: "HostCommitReply",
  steeringAck: "HostCommitReply",
  get: "HostWindowReply",
  scan: "HostScanReply",
  delete: "HostDeleteReply",
  deletePrefix: "HostDeleteReply",
  put: "HostBooleanReply",
  reserve: "HostBooleanReply",
} as const satisfies Record<AgentHostRequest["operation"], keyof WorkerMessages>;

export interface WorkerMessages {
  RunRequest: RunEnvelope;
  WebpageReadRequest: RunEnvelope & { url: string; extended?: boolean };
  WebpageReadReply: RunEnvelope & { status: "ok" | "unavailable"; reason?: string | null; httpStatus?: number | null; url: string; title: string; text: string; truncated: boolean };
  ExecutionRequest: ExecutionRequest;
  ToolDefinition: ToolDefinition;
  ToolCatalogEntry: ToolCatalogEntry;
  Continuation: Continuation;
  ResumeRequest: Continuation & { replies: WorkerToolReply[] };
  HealthReply: { protocol: 1; workerId: string };
  ModelSelection: BotModel;
  ModelCatalogReply: BotModelCatalog;
  HistoryCostReply: RunEnvelope & { tokens: number };
  CompactContextRequest: RunEnvelope & { layout?: ExecutionRequest; model?: BotModel; usageHost?: ModelBudgetGrant; budget: number; messages: { role: "user" | "assistant"; text: string }[] };
  MemoryExtractionRequest: RunEnvelope & { model?: BotModel; usageHost?: ModelBudgetGrant; group?: boolean; history?: string[]; statements: string[] };
  MemoryExtractionReply: RunEnvelope & { indices: number[]; aliases?: string[][]; adoptFrom?: number | null };
  AboutRequest: RunEnvelope & { model?: BotModel; usageHost: ModelBudgetGrant; name: string; base: string; current: string; message: string };
  AboutReply: RunEnvelope & { changed: boolean; text: string };
  MemoryReviewRequest: RunEnvelope & { model?: BotModel; usageHost?: ModelBudgetGrant; text: string; existing: string[] };
  MemoryReviewReply: RunEnvelope & { kind: "add" | "skip" | "replace"; index?: number; also?: number[] };
  MemoryRecallRequest: RunEnvelope & { query: string; documents: string[] };
  MemoryRecallReply: RunEnvelope & { indices: number[] };
  McpDiscoverRequest: RunEnvelope & { server: McpConnection; names: readonly string[] };
  McpDiscoverReply: RunEnvelope & { tools: McpCatalogTool[] };
  McpCallRequest: RunEnvelope & { server: McpConnection; name: string; revision: string; arguments: Record<string, unknown> };
  McpCallReply: RunEnvelope & McpCallReply;
  McpResourceDiscoverRequest: RunEnvelope & { server: McpConnection; uris: readonly string[] };
  McpResourceDiscoverReply: RunEnvelope & { resources: McpCatalogResource[] };
  McpResourceReadRequest: RunEnvelope & { server: McpConnection; uri: string; revision: string };
  SkillDiscoveryRequest: RunEnvelope & { query: string; skills: readonly { name: string; description: string }[] };
  SkillDiscoveryReply: RunEnvelope & { names: string[] };
  SkillLoadRequest: RunEnvelope & { name: string; markdown: string; resources?: readonly SkillResource[] };
  SkillLoadReply: RunEnvelope & { description: string; content: string; resources?: SkillResource[] };
  AttachmentReadRequest: RunEnvelope & { format: "pdf" | "docx" | "xlsx" | "pptx" | "zip" | "mp3" | "wav"; data: string; offset: number; member?: string };
  AttachmentReadReply: RunEnvelope & { text: string; nextOffset: number | null; preview?: string | null; truncated?: boolean };
  CompactContextReply: Answer & { processor: "FullCompactProcessor" };
  WorkerAnswer: Answer;
  WorkerRouted: RunEnvelope & { routed: true };
  RoutedFrame: RunEnvelope & { type: "result"; routed: true };
  WorkerPause: Pause;
  WorkerError: WorkerError;
  AnswerFrame: Answer & { type: "result" };
  PauseFrame: Pause & { type: "result" };
  OutputFrame: { type: "output"; text: string; opening?: true | null };
  ErrorFrame: WorkerError & { type: "error"; status: 409 | 410 | 502 | 503 | 504 };
  HostRequest: AgentHostRequest;
  HostToolImageReply: { value: string | null };
  HostToolSchemasReply: { value: ToolDefinition[] };
  HostCommitReply: { value: null };
  HostSteeringReply: { value: { id: string; text: string; received: boolean }[] };
  HostBooleanReply: { value: boolean };
  HostDeleteReply: { value: number };
  HostWindowReply: { value: AgentHostWindowData | null };
  HostScanReply: { value: Record<string, AgentHostWindowData> };
  HostHistoryReply: { value: AgentHostEvent[] };
  HostGroupReply: { value: { groupId: string; name: string; source: HostGroupMessage; messages: HostGroupMessage[];
    deliveredMessageIds?: string[]; deliveryProjects?: Record<string, string>;
    projectRefs?: {botId: string; name: string; messageId: string; project: string}[];
    responsibility?: string | null;
    openFloor?: { members: string[]; botIds: string[]; roles?: Record<string, string>; text: string; collaborate?: boolean } | null;
    roundReplyIds?: string[]; speakerNames?: string[]; publicDraft?: string | null } };
  HostError: { error: "not_found" | "invalid_execution_grant" | "invalid_agent_state" | "agent_state_conflict" };
}

export function isWorkerMessage<Name extends keyof WorkerMessages>(name: Name, value: unknown): value is WorkerMessages[Name] {
  const validate = validators.getSchema(`${schema.$id}#/$defs/${name}`);
  if (!validate) throw new Error(`Missing Worker protocol schema for ${name}`);
  return validate(value) === true;
}
