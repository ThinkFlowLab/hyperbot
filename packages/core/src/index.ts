export { channelAdapters, type ChannelAdapter, type ChannelPairing } from "./channel.js";
export { vaultServices, resolveCredential, type VaultAdministration, type CredentialVault, type CredentialScope, type CredentialResolution, type CredentialMetadata } from "./credential-vault.js";
export { secretRedactor } from "./redact.js";
import { createHash } from "node:crypto";
import type { ModelBudgetGrant } from "./usage.js";
import type { PermissionRule, Artifact, ArtifactReference, AutomationSource, BotModel, ComputerInput, ContextStrategy, Delegation, ExecutionRequest, ExecutionResult, HostExecutionRequest, Memory, MemoryEdit,
  MemoryExportPage, MemoryRevision, MemoryImportItem, MemoryImportResult, MemorySettings, MemorySource, MemoryVisibility, NativeToolResume, ResultDelivery, RunHooks, ToolDefinition,
  HostToolCatalogReference, ToolCatalogEntry, WorkerToolReply } from "@hyperbot/contracts";
import type { ContextCompressor, SummarizeContext } from "./context.js";
import type { AttachmentTextReader, AuthorizationPolicy, ConnectorTransport, DesktopArchives, GroupTeamPlanner, HandoffPolicy, IdentityProvider, MessageRouter,
  ModelCatalog, PortableArtifactStore, PortableMemoryStore, SchedulePoller, ScheduleSource, StorageAdapter, WebhookIngress } from "./server-extension.js";
import { pluginCollection, pluginService, type BackgroundRunner } from "@hyperbot/runtime";
export { materializeContext, estimateContextTokens, RecentTurns, RollingSummary, maxRollingSummarySources,
  type ContextCompressor, type ContextSummary, type SummarizeContext } from "./context.js";
export type { ApplicationSubject, AttachmentTextReader, AuthorizationPolicy, ConnectorAccount, ConnectorTransport,
  DesktopArchives, GroupTeamPlanner, HandoffPolicy, IdentityProvider, MessageRouter, ModelCatalog,
  PortableArtifactStore, PortableMemoryStore, SchedulePoller, ScheduleSource, ServerExtensionV1, StorageAdapter, StoredMemory,
  VerifiedTriggerEvent, WebhookIngress } from "./server-extension.js";

export interface ExecutionTarget {
  executionId: string;
  workerId?: string;
  signal?: AbortSignal;
  nativeResume?: NativeToolResume;
  onReceiptRecovery?(startedMs: number, finishedMs: number): void;
  onOutput?(text: string, phase?: "opening"): void;
}

export interface AgentRuntime {
  readonly usesPersistentAgent?: boolean;
  workerId?(): Promise<string | null>;
  workerVersion?(workerId: string): { protocol: number; agentCore?: string; toolCatalog?: 1 } | undefined;
  acceptsImages?(workerId: string | undefined): boolean | undefined;
  defaultModel?(workerId: string | undefined): BotModel | undefined;
  execute(request: ExecutionRequest, target?: ExecutionTarget): Promise<ExecutionResult>;
  validateContinuation?(runId: string, continuation: string, workerId?: string, target?: ExecutionTarget): Promise<void>;
  resume?(runId: string, continuation: string, replies: WorkerToolReply[], target?: ExecutionTarget): Promise<ExecutionResult>;
  discard?(runId: string, continuation: string, workerId?: string): Promise<void>;
  cancel?(runId: string, workerId?: string): Promise<void>;
  cancelExecution?(runId: string, executionId: string, workerId?: string, options?: { executionOnly?: boolean }): Promise<void>;
}

/** The original execution state is unavailable for resumption. */
export class ContinuationUnavailable extends Error {}

/** The backend was unavailable before it accepted the dispatch. The queue may retry it. */
export class WorkerUnavailable extends Error {}

/** The execution was interrupted. The queue treats its outcome as uncertain. */
export class WorkerInterrupted extends Error {
  constructor(readonly code: "worker_disconnected" | "worker_timeout", cause?: unknown) {
    super(code, { cause });
  }
}

export interface McpEndpoint {
  name: string;
  url: string;
  authorization?: string;
  transport?: "streamable-http" | "sse";
}

export interface McpStdioEndpoint {
  name: string;
  transport: "stdio";
  command: string;
  args?: readonly string[];
  cwd?: string;
  env?: Readonly<Record<string, string>>;
}

export type McpConnection = McpEndpoint | McpStdioEndpoint;

export interface McpCatalogTool {
  readOnlyHint?: boolean;
  name: string;
  description: string;
  parameters: Record<string, unknown>;
  revision: string;
}

export interface McpCatalogResource {
  uri: string;
  description: string;
  revision: string;
}

export interface McpDiagnostics {
  read(userId: string, appId: string | null, afterId: number, visible: (runId: string) => boolean): import("@hyperbot/contracts").McpCalls;
}
export const approvalPlans = pluginService<{
  supportsOwnerAutoApproval?(appId: string | null): boolean;
  supports(botId: string, appId: string | null): boolean;
  match(actionId: string): { tool: string; fingerprint: string; risk: "low" | "medium"; operation: "build" | "test" } | undefined;
}>("approval-plans");

export const mcpDiagnostics = pluginService<McpDiagnostics>("mcp-diagnostics");

export interface McpCallReply {
  status: "completed" | "changed" | "unavailable" | "failed";
  content: string;
  errorCode?: string | null;
}

export type SkillResource = { path: string; content: string };

/** Recent eligible human turns, newest first. Only the host binds evidence to message IDs. */
export interface GroupMemoryEvidence {
  readonly history: readonly string[];
  adopt(index: number): void;
}

export interface AgentCoreRuntime extends AgentRuntime {
  synthesizeAbout?: MemoryCapture["synthesizeAbout"];
  contextLimits?(model: BotModel, signal: AbortSignal, resolveCatalog?: boolean): Promise<{ capacity: number; output?: number } | undefined>;
  contextWindow?(model: BotModel, signal: AbortSignal, resolveCatalog?: boolean): Promise<number | undefined>;
  historyCost?(frame: ExecutionRequest, signal: AbortSignal): Promise<number>;
  compactContext: SummarizeContext;
  extractMemory(statements: string[], signal?: AbortSignal, model?: BotModel, usageHost?: ModelBudgetGrant,
    onTags?: (text: string, tags: string[]) => void): Promise<number[]>;
  extractGroupMemory?(statements: string[], signal?: AbortSignal, model?: BotModel, usageHost?: ModelBudgetGrant,
    onTags?: (text: string, tags: string[]) => void, evidence?: GroupMemoryEvidence): Promise<number[]>;
  reviewMemory?(text: string, existing: string[], signal?: AbortSignal, model?: BotModel,
                usageHost?: ModelBudgetGrant): Promise<MemoryReview>;
  rankMemory?(query: string, documents: string[], signal?: AbortSignal): Promise<number[]>;
  listModels: ModelCatalog["list"];
  discoverSkills?(query: string, skills: readonly { name: string; description: string }[], signal: AbortSignal): Promise<string[]>;
  loadSkill?(name: string, markdown: string, signal: AbortSignal, resources?: readonly SkillResource[]):
    Promise<{ description: string; content: string; resources?: SkillResource[] }>;
  readWebpage?(url: string, signal: AbortSignal, extended?: boolean):
    Promise<{ status: "ok" | "unavailable"; reason?: string | null; httpStatus?: number | null; url: string; title: string; text: string; truncated: boolean }>;
  downloadPublicFile?(url: string, signal: AbortSignal):
    Promise<{ status: "ok"; name: string; bytes: Uint8Array } | { status: "webpage" | "too_large" | "unavailable" }>;
  readAttachment?(format: "pdf" | "docx" | "xlsx" | "pptx" | "zip" | "mp3" | "wav", bytes: Uint8Array, offset: number, signal: AbortSignal, member?: string, scope?: string):
    Promise<{ text: string; nextOffset: number | null; preview?: Uint8Array; truncated?: boolean }>;
  discoverMcp?(server: McpConnection, names: readonly string[], signal: AbortSignal): Promise<McpCatalogTool[]>;
  invokeMcp?(server: McpConnection, tool: Pick<McpCatalogTool, "name" | "revision">,
             parameters: Record<string, unknown>, signal: AbortSignal): Promise<McpCallReply>;
  discoverMcpResources?(server: McpConnection, uris: readonly string[], signal: AbortSignal): Promise<McpCatalogResource[]>;
  readMcpResource?(server: McpConnection, resource: Pick<McpCatalogResource, "uri" | "revision">, signal: AbortSignal): Promise<McpCallReply>;
}

export const agentServices = Object.freeze({
  runtime: pluginService<AgentCoreRuntime>("agent-runtime"),
  nativeContext: pluginService<ContextCompressor>("native-context-compressor"),
  nativeModels: pluginService<ModelCatalog>("native-model-catalog"),
  context: pluginService<ContextCompressor>("context-compressor"),
  models: pluginService<ModelCatalog>("model-catalog"),
  memoryRecall: pluginService<MemoryRetriever>("memory-recall"),
  memoryCapture: pluginService<MemoryCapture | null>("memory-capture"),
});

export interface ComputerShellTool {
  readonly definition: ToolDefinition & { name: "computer_shell"; effect: "desktop" };
  readonly timeoutMs: number;
  execute(parameters: Record<string, unknown>, run: (command: string) => Promise<string>): Promise<ToolResult>;
}

export const platformServices = Object.freeze({
  computerShell: pluginService<ComputerShellTool>("computer-shell"),
  computerBackend: pluginService<Readonly<{ backend: ComputerBackend; revision?: string }> | null>("computer-backend"),
  desktopArchives: pluginService<DesktopArchives>("desktop-archives"),
  connectorTransport: pluginService<ConnectorTransport | null>("connector-transport"),
});

export const storageServices = Object.freeze({
  memoryAdapter: pluginService<StorageAdapter<PortableMemoryStore>>("memory-storage-adapter"),
  artifactAdapter: pluginService<StorageAdapter<PortableArtifactStore>>("artifact-storage-adapter"),
});

export const accessServices = Object.freeze({
  identity: pluginService<IdentityProvider>("application-identity"),
  authorization: pluginService<AuthorizationPolicy>("application-authorization"),
});

/** A server-installed binding from an authenticated subject to its execution profile. */
export interface HostExecutionProfile {
  id: string;
  version: string;
  botId: string;
  appId: string | null;
  userId: string;
  modelRoutes?: readonly HostModelRoute[];
  toolCatalogs?: readonly HostToolCatalogReference[];
  submittedToolCatalogs?: readonly HostToolCatalogReference[];
  /** Permit a human owner to approve standalone follow-ups with the Bot's schedule grant. */
  allowStandaloneSchedules?: boolean;
}

export type HostModelRoute = {
  id: string;
  version: string;
  baseUrl: string;
  apiKey: string;
} & (
  | { mode?: "fixed"; model: BotModel }
  /** Use the submitted model and append /<externalId>/v1 to the gateway base. */
  | { mode: "execution"; model?: never }
);

export const hostExecutionProfiles = pluginService<readonly HostExecutionProfile[]>("host-execution-profiles");

export const groupServices = Object.freeze({
  router: pluginService<MessageRouter>("group-router"),
  team: pluginService<GroupTeamPlanner>("group-team-planner"),
  handoff: pluginService<HandoffPolicy>("group-handoff-policy"),
  publisher: pluginService<ResultPublisher>("group-result-publisher"),
});

export const automationServices = Object.freeze({
  scheduleCandidates: pluginService<ScheduleSource>("schedule-candidates"),
  schedulePoller: pluginService<SchedulePoller>("schedule-poller"),
  scheduleDispatch: pluginService<ScheduleDispatch>("schedule-dispatch"),
  scheduleRunner: pluginService<ScheduleRunner>("schedule-runner"),
  conversationSchedules: pluginService<ConversationSchedules>("conversation-schedules"),
  nativeWebhookIngress: pluginService<WebhookIngress>("native-webhook-ingress"),
  webhookIngress: pluginService<WebhookIngress>("webhook-ingress"),
});

/** Admit a currently due candidate through the host's transactional scheduler. */
export type ScheduleDispatch = (id: string, now: number, activeSince: number) => boolean;
export type ScheduleRunner = (options: {
  clock?: () => number;
  interval?: number;
  wake(): void;
  report(error: unknown): void;
}) => BackgroundRunner;

export const toolServices = Object.freeze({
  local: pluginService<ToolProvider>("local-tools"),
  memorySearch: pluginService<ScopedToolProvider>("bot-memory-search"),
  handoff: pluginService<ScopedToolProvider>("handoff-tools"),
  botCreation: pluginService<ScopedToolProvider>("bot-creation-tools"),
  attachments: pluginService<ScopedToolProvider>("attachment-tools"),
  registered: pluginCollection<ToolProvider>("registered-tools"),
  scoped: pluginCollection<ScopedToolProvider>("scoped-tools"),
  attachmentReader: pluginService<AttachmentTextReader>("attachment-text-reader"),
});

/** A host may grant a separate set of tools to its own approval handler.
 * These grants are never populated from a model request or ordinary run scope. */
export function documentToolScope(scope: ToolScope): boolean {
  return !!(scope.conversationId || scope.groupId || scope.hostExecution || scope.hostToolGrants);
}

export interface ToolScope {
  readonly hostToolGrants?: ReadonlySet<string>;
  explicitSkill?: string;
  runId: string;
  botId: string;
  userId: string;
  appId: string | null;
  groupId: string | null;
  conversationId?: string | null;
  triggerSource?: AutomationSource | null;
  hostExecution?: { externalId: string; contextRevision: string; toolCatalog?: HostToolCatalogReference };
}

export type PermissionSubject = Pick<ToolScope, "botId" | "userId" | "appId">;
export type PermissionSource = (subject: Readonly<PermissionSubject>) => PermissionRule[];
export const permissionSources = pluginCollection<PermissionSource>("permission-sources");

export function matchesPermission(subject: PermissionSubject, grant: {
  userId: string; botId: string; applicationId?: string;
}) {
  return grant.userId === subject.userId && grant.botId === subject.botId && (grant.applicationId ?? null) === subject.appId;
}

export type RunHookSelection = Pick<RunHooks, "guidance" | "deniedTools">;
export type RunHookProvider = (scope: Readonly<ToolScope>, offeredTools: readonly string[]) => Readonly<Partial<RunHookSelection>> | undefined;
export type ResolveRunHooks = (scope: Readonly<ToolScope>, offeredTools: readonly string[]) => RunHooks | undefined;

export const runHookServices = Object.freeze({
  policies: pluginCollection<RunHookProvider>("agent-run-hooks"),
});

export interface SteeringPolicy {
  id: string;
  version: string;
  permits(scope: Readonly<ToolScope>): boolean;
}

export const steeringServices = Object.freeze({
  policy: pluginService<SteeringPolicy>("agent-steering-policy"),
});

export interface ToolContext extends ToolScope {
  /** Host-only scratch generation. Never derived from model arguments. */
  workspaceGeneration?: string;
  callId: string;
  signal: AbortSignal;
}

export const conversationScheduleTool = "schedule_follow_up";

export interface ConversationSchedules {
  accepts(scope: Readonly<ToolScope>): boolean;
  /** Register the approved call's persisted schedule and return its durable tool result. */
  register(context: Readonly<ToolContext>): string;
}

// Offsets in native text attachments count Unicode code points.
export const artifactTextLimits = Object.freeze({ pageSize: 6_000, previewSize: 1_000, maxOffset: 100_000, recordLimit: 6_000 });
export const maxDesktopArtifactBytes = 8 * 1024 * 1024;
export const maxDownloadedArtifactBytes = 32 * 1024 * 1024;
export const desktopHomeArchiveFormat = "desktop-home-tar-v1";

export class ToolNotDispatched extends Error {}

/** A read tool explicitly failed after dispatch and can supply a bounded diagnostic. */
export class ToolReadFailed extends Error {
  constructor(readonly upstreamReason: string, readonly upstreamCode?: string) {
    super("The tool returned an error.");
  }
}

const httpStatusText: Readonly<Record<number, string>> = {
  400: "Bad Request", 401: "Unauthorized", 402: "Payment Required", 403: "Forbidden", 404: "Not Found",
  405: "Method Not Allowed", 408: "Request Timeout", 409: "Conflict", 410: "Gone", 422: "Unprocessable Entity",
  429: "Too Many Requests", 500: "Internal Server Error", 502: "Bad Gateway", 503: "Service Unavailable",
  504: "Gateway Timeout",
};

/** Only fixed categories and numeric HTTP statuses may reach run diagnostics. */
export class ConnectorFailure extends ToolReadFailed {
  readonly diagnostic: string;
  /** `reason` must already be a short, redacted upstream message; it is only shown to the model. */
  constructor(status: unknown, timeout: boolean, reason?: string) {
    const http = typeof status === "number" && Number.isInteger(status) && status >= 400 && status <= 599;
    const code = http ? String(status) : timeout ? "timeout" : "upstream_failure";
    const detail = typeof reason === "string" ? reason.trim() : "";
    super(connectorReason(http ? Number(status) : undefined, timeout, detail), code);
    this.message = "Connector tool failed";
    this.diagnostic = http ? `connector_http_${code}` : `connector_${code}`;
  }
}

function connectorReason(status: number | undefined, timeout: boolean, detail: string): string {
  const text = status === undefined ? undefined : httpStatusText[status];
  if (status === undefined) return detail || (timeout ? "Connector timed out." : "Connector failed.");
  const label = text ? `${status} ${text}` : `HTTP ${status}`;
  if (!detail) return text ? `${label}.` : `Connector returned HTTP ${status}.`;
  // Drop a status or phrase the upstream message already repeats.
  let rest = detail.replace(new RegExp(`^${status}\\b[\\s:.,-]*`), "");
  if (text) rest = rest.replace(new RegExp(`^${text}\\b[\\s:.,\\u2013\\u2014-]*`, "i"), "");
  return rest ? `${label}: ${rest}` : `${label}.`;
}

export type DeferredHostTool =
  | { kind: "job" | "invocation"; reference: string; timeoutMs?: number }
  | { kind: "child"; request: HostExecutionRequest; timeoutMs?: number };

export type SubagentCommand =
  | { action: "start"; model?: BotModel; mode: "spawn" | "fork"; role: "research" | "review"; name: string; task: string; artifactIds: string[] }
  | { action: "list" }
  | { action: "wait" | "interrupt"; name: string }
  | { action: "message"; name: string; text: string };

/** Default maximum inline tool text, measured in UTF-16 code units. */
export const defaultToolInlineLimit = 48_000;

export interface ToolResult {
  readProgram?: (read: (name: string, args: Record<string, unknown>) => Promise<string>) => Promise<string>;
  subagent?: SubagentCommand;
  /** Notes exposed to the model. The host revalidates these references before continuation. */
  memoryReferences?: readonly { id: string; version: number; text: string }[];
  content: string;
  artifact?: Pick<Artifact, "name" | "mediaType"> & { intermediate?: boolean } & ({ text: string; bytes?: never } | { bytes: Uint8Array; text?: never });
  delegation?: Delegation;
  image?: Uint8Array;
  imageFallbackContent?: string;
  wait?: DeferredHostTool;
}

export interface ToolProvider {
  /** Opt in a read that needs no personal credentials, interactive authority or private workspace. */
  privateAssignmentRead?(name: string): boolean;
  /** True only when this invocation can produce a private artifact confined to the same run. */
  producesIntermediate?(name: string, parameters: Readonly<Record<string, unknown>>, runId: string): boolean;
  timeoutMs?(name: string, parameters: Readonly<Record<string, unknown>>, runId: string): number | undefined;
  /** Stable identity of this implementation within its server extension. */
  readonly implementation?: Readonly<{ id: string; version: string }>;
  definitions(): readonly ToolDefinition[];
  supports?(name: string): boolean;
  available?(name: string, scope: ToolScope): boolean;
  execute(name: string, parameters: Record<string, unknown>, context: ToolContext): Promise<ToolResult>;
}

export interface BoundTool { definition: ToolDefinition; binding: string }

export interface BoundToolCatalogEntry { entry: ToolCatalogEntry; binding: string }

export interface ScopedToolCatalog {
  /** List only the descriptors granted to this scope and catalog version. */
  list(scope: ToolScope, catalog: HostToolCatalogReference): readonly BoundToolCatalogEntry[];
  /** Recheck this scope before returning the requested schema. */
  resolve(scope: ToolScope, catalog: HostToolCatalogReference, name: string): BoundTool | undefined;
}

export function toolSchemaDigest(schema: ToolDefinition["parameters"]): string {
  const canonical = JSON.stringify(schema, (_key, value: unknown) =>
    value && typeof value === "object" && !Array.isArray(value)
      ? Object.fromEntries(Object.entries(value).sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0)) : value);
  return createHash("sha256").update(canonical).digest("hex");
}

export interface ScopedToolProvider {
  /** Opt in only for read-only recipient history or memory lookups on same-owner private turns. */
  readonly privatePeerRecall?: true;
  /** Metadata only. Discovery has no active run and must not invoke a tool. */
  skillSummaries?(scope: ToolScope): readonly { name: string; description: string; revision: string }[];
  /** Explicitly scoped MCP grants eligible for the local harness bridge. */
  readonly harnessMcp?: boolean;
  /** Only the offline, OS-confined scratch provider. Excludes configured host directories. */
  readonly isolatedWorkspace?: boolean;
  /** Synchronous, side-effect-free check before a write approval is recorded. Revalidate at dispatch. */
  validateWrite?(tool: BoundTool, parameters: Readonly<Record<string, unknown>>, scope: ToolScope): boolean;
  timeoutMs?(name: string, parameters: Readonly<Record<string, unknown>>, runId: string): number | undefined;
  readonly implementation?: Readonly<ContextStrategy>;
  definitions(scope: ToolScope): readonly BoundTool[];
  catalog?: ScopedToolCatalog;
  /** Declare a host-managed approval for a write. This prepares a request without performing the write. */
  prepareHostApproval?(tool: BoundTool, parameters: Record<string, unknown>, context: ToolContext):
    Promise<{ reference: string; timeoutMs?: number }>;
  execute(tool: BoundTool, parameters: Record<string, unknown>, context: ToolContext): Promise<ToolResult>;
}

export interface ArtifactStore {
  put(id: string, bytes: Uint8Array): void;
  read(id: string): Uint8Array;
}

export type ResultPublication = { delivery: Readonly<ResultDelivery> } & (
  { kind: "message"; text: string } | { kind: "artifact"; artifact: Readonly<ArtifactReference> }
);

export interface ResultPublisher {
  readonly id: string;
  readonly version: string;
  /** Publish through the supplied transaction-bound group sink and return its message ID. */
  publish(publication: Readonly<ResultPublication>, commit: () => string): string;
}

export type ComputerShellRequest = { runId: string; command: string };

/** Host-only dispatch. Never include a resolved value in model-visible tool parameters. */
export interface DesktopLogin {
  tab_id: string; expected_url: string; origin: string; name: string;
  field: "password" | "username"; value: string;
}

export type DesktopMcpRequest = {
  session: string;
  name: "computer_use" | "computer_use_reset";
  arguments: Record<string, unknown>;
};

export interface ComputerBackend {
  readonly computerUseAvailable?: boolean;
  computerUse?(id: string, request: DesktopMcpRequest, signal?: AbortSignal): Promise<string>;
  fillLogin?(id: string, request: DesktopLogin, signal: AbortSignal): Promise<boolean>;
  readonly shellAvailable?: boolean;
  runShell?(id: string, request: ComputerShellRequest, signal?: AbortSignal): Promise<string>;
  readonly width: number;
  readonly height: number;
  readonly browserAvailable?: boolean;
  /** Stable across compatible restarts. Return undefined while an external backend has not been identified. */
  checkpointRevision?(): string | undefined;
  running(): Promise<string[]>;
  start(id: string): Promise<void>;
  stop(id: string): Promise<void>;
  /** Remove the container, retaining home for the next start. */
  recreate?(id: string): Promise<void>;
  routedConnections?(id: string): Promise<number>;
  setTrustedRoot?(id: string, pem: string | null): Promise<boolean>;
  /** Remove the isolated container, network and persistent home. */
  erase?(id: string): Promise<void>;
  snapshot(id: string, signal?: AbortSignal): Promise<Uint8Array>;
  streamFrames?(id: string, onFrame: (jpeg: Uint8Array) => void, signal: AbortSignal): Promise<void>;
  input(id: string, action: ComputerInput, signal?: AbortSignal): Promise<void>;
  clearClipboard(id: string): Promise<void>;
  exportFile?(id: string, path: string, signal?: AbortSignal): Promise<Uint8Array>;
  stageArtifact?(id: string, runId: string, artifact: Pick<Artifact, "id" | "name">,
                 bytes: Uint8Array, signal?: AbortSignal): Promise<string>;
}

export type MemoryReview = { kind: "add" | "skip" } | { kind: "replace"; index: number; also?: number[] };
type CaptureTarget = Pick<Memory, "id" | "version">;
export type CapturedMemoryChange = {
  text: string; tags?: string[]; replace?: CaptureTarget;
  /** Additional superseded records, subject to the same atomic checks as replace. */
  retire?: CaptureTarget[];
  expiresAt?: string;
};

export function isMemoryDeadline(value: unknown): value is string {
  return typeof value === "string" && /^\d{4}-/.test(value) && Number.isFinite(Date.parse(value))
    && new Date(value).toISOString() === value;
}

export interface MemoryStore {
  readonly supportsScopedFacts?: boolean;
  readonly supportsCaptureMerge?: boolean;
  readonly supportsCaptureExpiry?: boolean;
  /** Also guarantees that all reads and portable transfers respect stored deadlines. */
  addExpiringMemory?(botId: string, text: string, expiresAt: string, source: MemorySource): Memory | "invalid";
  listMemories(botId: string, limit?: number, visibility?: MemoryVisibility): Memory[];
  exportMemoryPage?(botId: string, cursor?: string): MemoryExportPage | "conflict" | "invalid";
  memoryRevision?(): number;
  /** Opt in to room ownership, versioned cross-recorder reconciliation and owner management. */
  groupDecisions?(groupId: string, query?: string): Memory[];
  /** Room decisions plus active notes explicitly granted by the supplied publishers. */
  searchGroupMemories?(groupId: string, publishers: readonly string[], query: string): Memory[];
  searchMemories?(botId: string, query: string, visibility?: MemoryVisibility, groupId?: string | null): Memory[];
  /** Fast existence check for at least one active memory in the given audience. */
  hasMemories?(botId: string, visibility?: MemoryVisibility, groupId?: string | null): boolean;
  /** Stream the full visible corpus for an explicit Bot search. */
  iterateMemories?(botId: string, visibility?: MemoryVisibility): Iterable<Memory>;
  /** Include relevant older entries alongside the recent candidates for the same Bot and visibility. */
  recallCandidates?(botId: string, input: string, recentLimit: number, visibility?: MemoryVisibility, groupId?: string | null): Memory[];
  importMemories?(botId: string, notes: MemoryImportItem[], source: MemorySource): MemoryImportResult;
  addMemory(botId: string, text: string, settings?: MemorySettings, source?: MemorySource): Memory;
  updateMemory(botId: string, memoryId: string, edit: MemoryEdit, source?: MemorySource): Memory | "conflict" | undefined;
  deleteMemory(botId: string, memoryId: string, source?: MemorySource): boolean;
  deleteMemoryIfVersion?(botId: string, memoryId: string, expectedVersion: number, source?: MemorySource): boolean | "conflict";
  findMemories(botId: string, exactTextOrId: string): Memory[];
  memoryHistory(botId: string, memoryId: string): MemoryRevision[];
  /** Apply a background capture batch once, even if its caller loses the completion receipt. */
  captureMemories?(botId: string, texts: readonly string[], source: MemorySource & { runId: string }): void;
  /** Commit suggestions against scoped versions and write the capture receipt atomically. */
  reconcileCapturedMemories?(botId: string, changes: readonly CapturedMemoryChange[],
                             source: MemorySource & { runId: string }): void;
}

export interface MemoryCapture extends ContextStrategy {
  synthesizeAbout?(input: { name: string; base: string; current: string; message: string }, signal: AbortSignal,
    model: BotModel | undefined, grant: ModelBudgetGrant): Promise<string>;
  /** Return verbatim statements from the owner's message. The host validates the evidence before saving it. */
  extract(message: string, signal?: AbortSignal, model?: BotModel, usageHost?: ModelBudgetGrant,
    onTags?: (text: string, tags: string[]) => void): readonly string[] | Promise<readonly string[]>;
  /** Opt in to explicit group decisions. The host always supplies and commits scoped, verbatim evidence. */
  extractGroup?(message: string, signal?: AbortSignal, model?: BotModel, usageHost?: ModelBudgetGrant,
    onTags?: (text: string, tags: string[]) => void, evidence?: GroupMemoryEvidence): readonly string[] | Promise<readonly string[]>;
  reviewGroup?: MemoryCapture["review"];
  /** Review one grounded statement against a bounded list of eligible notes in the same scope. */
  review?(text: string, existing: string[], signal?: AbortSignal, model?: BotModel, usageHost?: ModelBudgetGrant): Promise<MemoryReview>;
}

export interface MemoryRetriever {
  /** Preserve pins among keyword matches for providers that use pins as their fallback. */
  readonly preserveSearchPins?: boolean;
  /** A persistent collective provider returns references for host-side authorization. */
  groupReferences?(input: { groupId: string; query: string; signal: AbortSignal }):
    Promise<readonly Pick<Memory, "id" | "version" | "botId">[]>;
  /** Use scoped full-text candidates instead of a snapshot of recent group notes. */
  readonly groupCandidateSource?: "lexical";
  /** Rank other member Bots' notes explicitly shared with this group. Return input positions. */
  rankGroup?(input: { groupId: string; botId: string; query: string; signal: AbortSignal;
    notes: readonly Pick<Memory, "botId" | "text" | "tags">[] }): Promise<readonly number[]>;
  semanticCandidates?(scope: { botId: string; scopedGroupMemory?: boolean; groupId?: string | null; visibility?: MemoryVisibility; query: string; signal: AbortSignal }):
    Promise<readonly { id: string; version: number }[]>;
  readonly implementation?: Readonly<ContextStrategy>;
  retrieve(input: string, candidates: readonly Memory[], signal?: AbortSignal): readonly string[] | Promise<readonly string[]>;
  /** Select the original entries when several candidates have the same text. */
  retrieveIds?(input: string, candidates: readonly Memory[], signal?: AbortSignal): readonly string[] | Promise<readonly string[]>;
}

const hanRunsRe = /\p{Script=Han}+/gu;
const wordTokensRe = /[\p{L}\p{N}]+/gu;
const keywordTokensRe = /[\p{L}\p{N}]{2,}/gu;

function addHanBigrams(text: string, target: Set<string>, maxSize?: number): void {
  const runs = text.match(hanRunsRe);
  if (!runs) return;
  for (let r = 0; r < runs.length; r++) {
    const run = runs[r]!;
    if (run.length < 2) continue;
    let prevStart = 0;
    let prevEnd = run.codePointAt(0)! > 0xffff ? 2 : 1;
    while (prevEnd < run.length) {
      if (maxSize !== undefined && target.size >= maxSize) return;
      const nextEnd = prevEnd + (run.codePointAt(prevEnd)! > 0xffff ? 2 : 1);
      target.add(run.slice(prevStart, nextEnd));
      prevStart = prevEnd;
      prevEnd = nextEnd;
    }
  }
}

export function memoryIndexTerms(input: string): string[] {
  const text = input.normalize("NFKC").toLowerCase();
  const words = text.replace(hanRunsRe, " ").match(wordTokensRe);
  const terms = new Set<string>(words ?? undefined);
  addHanBigrams(text, terms);
  return [...terms];
}

export function memoryKeywordMatcher(input: string): (entry: Pick<Memory, "text" | "tags">) => boolean {
  const normalizedInput = input.toLocaleLowerCase();
  const words = normalizedInput.replace(hanRunsRe, " ").match(keywordTokensRe);
  const terms = new Set<string>(words ? words.slice(0, 128) : undefined);
  if (terms.size < 128) addHanBigrams(normalizedInput, terms, 128);
  const keywords = [...terms];
  return ({ text, tags }) => {
    const note = text.toLocaleLowerCase();
    const haystack = tags.length ? note + " " + tags.map((tag) => tag.toLocaleLowerCase()).join(" ") : note;
    for (let i = 0; i < keywords.length; i++) {
      if (haystack.includes(keywords[i]!)) return true;
    }
    return note.length >= 2 && normalizedInput.includes(note);
  };
}

export class KeywordMemories implements MemoryRetriever {
  readonly implementation = { id: "keyword", version: "1" };

  retrieve(input: string, candidates: readonly Memory[]): string[] {
    return this.rank(input, candidates).slice(0, 5).map(({ text }) => text);
  }

  retrieveIds(input: string, candidates: readonly Memory[]): string[] {
    return this.rank(input, candidates).map(({ id }) => id);
  }

  private rank(input: string, candidates: readonly Memory[]): Memory[] {
    const matches = memoryKeywordMatcher(input);
    const pinned = candidates.filter(({ pinned }) => pinned).slice(0, 2);
    const relevant = candidates.filter((item) => !pinned.includes(item) && matches(item));
    return [...pinned, ...relevant];
  }
}
export { usageServices, type ModelBudgetGrant, type ModelUsageLimit, type ModelUsagePolicy, type ModelUsageScope } from "./usage.js";

export * from "./run-progress.js";
export * from "./run-continuation.js";
