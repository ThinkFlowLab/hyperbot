// Exclusive Bot settings, never callable tools.
export const workspaceModes = ["workspace_chat", "workspace_ask", "workspace_auto"] as const;
export type WorkspaceMode = typeof workspaceModes[number];
export function workspaceMode(enabled: Set<string>, local: boolean): WorkspaceMode {
  return workspaceModes.find(name => enabled.has(name)) ?? (local ? "workspace_chat" : "workspace_auto");
}

export interface LocalHarness { id: string; name: string; available: boolean; tools?: string[] }

export type LocalHarnessCheck =
  | { kind: "login"; status: "signed_in" | "signed_out" | "configured" | "no_credentials" | "unknown" | "timeout" | "missing" }
  | { kind: "reply"; status: "ready" | "unexpected" | "failed" | "timeout" | "missing"; elapsedMs: number };

export interface Bot {
  harnessId?: string;
  id: string;
  name: string;
  instructions: string;
  profileVersion?: number;
  hasAvatar?: boolean;
  shared?: true;
  modelId?: string;
}
/** Stored for a Bot created without instructions, so it can be shaped later in conversation or settings. */
export const defaultBotInstructions = "Help the user with their requests. Ask a short question when an important detail is missing.";
export interface BotModel { id: string; acceptsImages: boolean }
export interface BotModelCatalog { defaultModelId: string; models: BotModel[] }
export interface BotShare {
  id: string; botId: string; applicationId: string; userId: string; grantedAt: string;
}
export interface BotCreateOptions {
  harnessId?: string;
  personalCapture?: boolean;
  avatar?: string | null;
  enabledTools?: readonly string[];
  idempotencyKey?: string;
}
export interface BotEdit {
  name?: string;
  instructions?: string;
  avatar?: string | null;
  expectedVersion?: number;
  modelId?: string | null;
}
export interface ChatArchive { id: string; kind: "bot" | "conversation" | "group"; archivedAt: string }
export interface Conversation { id: string; botId: string; preview?: string | null }
export type ConversationDetails =
  | (Conversation & { kind: "private"; ownerId: string; workspaceId: string })
  | (Group & { kind: "group"; workspaceId: string });
export type MemoryVisibility = "private" | "shared";
export interface OwnerMemory { preferenceBotIds?: string[]; capture: boolean | null; preference: string }
export interface OwnerMemoryEdit { preferenceBotIds?: string[] | null; capture?: boolean; preference?: string }
export interface MemoryCaptureStatus { enabled: boolean; groupEnabled?: boolean }
export interface MemorySettings { tags?: string[]; visibility?: MemoryVisibility; pinned?: boolean }
export interface MemoryImportItem extends MemorySettings { text: string }
export interface MemoryImportResult { imported: Memory[]; duplicates: number[] }
export interface MemoryEdit extends MemorySettings { text?: string; expectedVersion?: number }
export interface MemoryFact {
  key: string;
  state: "current" | "planned" | "ended";
  effectiveAt: string;
}
export interface MemorySource {
  /** For adopted decisions the room owns the record. botId identifies the original recorder. */
  ownership?: "group";
  /** Chronological message evidence for a confirmed proposal. */
  evidenceIds?: string[];
  /** Immutable audience on the creation revision. */
  groupId?: string;
  fact?: MemoryFact;
  kind: "legacy" | "manual" | "conversation" | "agent";
  userId: string | null;
  runId: string | null;
  actionId: string | null;
}
export interface MemoryRevision {
  version: number;
  operation: "created" | "updated" | "deleted";
  at: string | null;
  source: MemorySource;
}
export interface MemoryExportPage { notes: Memory[]; next: string | null }
export interface Memory {
  id: string;
  botId: string;
  text: string;
  tags: string[];
  visibility: MemoryVisibility;
  pinned: boolean;
  version: number;
  createdAt: string | null;
  updatedAt: string | null;
  expiresAt?: string;
  createdFrom: MemorySource;
  updatedFrom: MemorySource;
}
export interface LocalUser { id: string; name: string; kind?: "service"; operatorId?: string | null }
export interface ServicePrincipal extends LocalUser { kind: "service"; operatorId: string | null }
export type AppScope = "bots" | "groups" | "connections" | "computers" | "workspace";
export interface Workspace { id: string; name: string }
export type WorkspaceRole = "admin" | "member";
export interface WorkspaceProfile extends Workspace { role: WorkspaceRole }
export interface WorkspaceMember {
  id: string; name: string; kind: "user" | "service"; role: WorkspaceRole; removedAt: string | null;
}
export interface WorkspaceInvitation {
  id: string; workspaceId: string; applicationId: string; name: string; role: WorkspaceRole;
  expiresAt: string; status: "pending" | "expired" | "accepted" | "revoked";
}
export interface IssuedWorkspaceInvitation { invitation: WorkspaceInvitation; token: string }
export interface AcceptedWorkspaceInvitation extends IssuedApplicationCredential { user: LocalUser; workspace: WorkspaceProfile }
export interface Application { id: string; name: string; scopes: AppScope[]; workspaceId?: string }
export interface ApplicationRegistration extends Application { allowedOrigins: string[]; enabled: boolean }
export interface ApplicationCredential {
  id: string;
  applicationId: string;
  userId: string;
  label: string | null;
  createdAt: string | null;
  revokedAt: string | null;
}
export interface IssuedApplicationCredential { credential: ApplicationCredential; token: string }

export function parseApplicationOrigin(value: unknown): string | undefined {
  if (typeof value !== "string" || value.length > 2048 || !/^https?:\/\/[^/\s?#\\@]+\/?$/i.test(value)) return undefined;
  try { return new URL(value).origin; } catch { return undefined; }
}

/** Optional catalog metadata. Categories holds display labels; providers may omit either field. */
export interface ConnectorToolkit {
  authMode?: "none" | "oauth" | "key" | "custom";
  keyUrl?: string;
  authStatus?: "needs-client";
  slug: string; name?: string; tools: string[]; triggers: string[];
  description?: string; categories?: string[];
}
export interface ConnectorUse {
  source: "hyperbot" | "hyperbot_mcp";
  toolkit?: string;
  /** Display only. Omitted for shared calls. */
  accountLabel?: string;
  revoked?: boolean;
}
export interface AppConnection {
  accountLabel?: string;
  id: string; toolkit: string; status: "active" | "revoked"; connectedAt: string;
  automaticTools?: boolean;
  /** Policy reads. Intersect with listConnectionTools for this account. */
  readTools?: string[];
  remoteRevocation?: "pending" | "confirmed";
}
export interface ConnectionLink { id: string; url: string; expiresAt: string; deviceCode?: string }
export type ConnectionLinkStatus = { status: "pending" | "expired" } | { status: "active" | "revoked"; connectionId: string };
export interface McpCallEntry {
  id: number;
  botId: string;
  runId: string;
  server: string;
  tool: string;
  startedAt: number;
  durationMs: number;
  status: "ok" | "tool-error" | "failed";
  errorCode?: string;
  argKeys: string[];
  argBytes: number;
  resultBytes: number;
}
export interface McpCalls { entries: McpCallEntry[]; oldestAt: number | null; newestAt: number | null }

export interface ConnectionGrantSpec {
  /** Reject this grant if the current tool definition is not read-only. */
  readOnly?: boolean;
  botId: string;
  groupId?: string;
  tool: string;
  fixedArguments?: Record<string, string>;
}
export interface ConnectionGrant {
  id: string;
  connectionId: string;
  botId: string;
  groupId: string | null;
  tool: string;
  effect: "read" | "write";
  fixedArguments: Record<string, string>;
}
export interface AutomationDestination {
  conversationId?: string;
  groupId?: string;
  handoffBotId?: string;
}
interface SavedAutomationDestination {
  conversationId: string | null;
  conversationPreview?: string | null;
  groupId: string | null;
  handoffBotId: string | null;
}
export interface AutomationDestinations {
  conversations: Conversation[];
  groups: (Group & { handoffBots: GroupMember[] })[];
}
export type AutomationSource = "schedule" | "webhook" | "composio";
export interface AutomationSpecs {
  schedule: ScheduleSpec;
  webhook: WebhookSpec;
  composio: ConnectorTriggerSpec;
}
export interface AutomationRegistrations {
  schedule: Schedule;
  webhook: WebhookRegistration;
  composio: ConnectorTrigger;
}
export type AutomationLatestResult =
  | { at: string; runId: string; runState: RunState; replyDeliveryStatus?: ResultDelivery["status"] }
  | { at: string; occurrenceStatus: Exclude<ScheduleOccurrence["status"], "enqueued"> };
export interface ConnectorTriggerSpec extends AutomationDestination {
  connectionId: string;
  trigger: string;
  triggerConfig: Record<string, unknown>;
  name: string;
  botId: string;
  instruction: string;
  payloadFields?: string[];
}
export interface ConnectorTrigger extends SavedAutomationDestination {
  id: string;
  connectionId: string;
  trigger: string;
  name: string;
  botId: string;
  instruction: string;
  payloadFields: string[];
  enabled: boolean;
  remoteDisable?: "pending" | "confirmed";
  latestResult?: AutomationLatestResult | null;
}
export type WebhookAuthentication = "hmac-sha256" | "bearer";
export interface WebhookSpec extends AutomationDestination {
  name: string;
  botId: string;
  instruction: string;
  payloadFields?: string[];
  authentication?: WebhookAuthentication;
  condition?: { field: string; equals: string };
}
export interface WebhookRule extends SavedAutomationDestination {
  id: string;
  name: string;
  botId: string;
  instruction: string;
  payloadFields: string[];
  enabled: boolean;
  authentication?: WebhookAuthentication;
  condition?: { field: string; equals: string };
  latestResult?: AutomationLatestResult | null;
}
export interface WebhookRegistration { rule: WebhookRule; secret: string }
export type WebhookCreation = WebhookRegistration | { rule: WebhookRule; replayed: true };
export interface WebhookRotation { idempotencyKey: string; replacement: string }
export interface WebhookReceipt { runId: string; duplicate: boolean }
export interface AutomationDelivery {
  eventId: string;
  acceptedAt: string;
  runId: string;
  runState: RunState;
  runAttempt?: number;
  runError: string | null;
  replyDeliveryStatus?: ResultDelivery["status"];
  failureStage?: RunFailureStage;
  canRetry?: true;
}
export type ScheduleCadence = "once" | "daily" | "weekly" | "weekdays";
export interface ScheduleSpec extends AutomationDestination {
  /** Connected app slugs approved for verified reads in this private conversation. */
  readApps?: string[];
  name: string;
  botId: string;
  instruction: string;
  startAtLocal: string;
  timeZone: string;
  cadence: ScheduleCadence;
}
export interface ScheduleEdit {
  /** Connected app slugs approved for verified reads in this private conversation. */
  readApps?: string[];
  name?: string;
  instruction?: string;
  startAtLocal?: string;
  timeZone?: string;
  cadence?: ScheduleCadence;
  conversationId?: string | null;
  groupId?: string | null;
  handoffBotId?: string | null;
}
export interface ScheduleCheck {
  available: string[];
  configured?: { reads: string[]; checks: number; wakes: number; errors: number; summary: string };
}
export interface Schedule extends Omit<ScheduleSpec, keyof AutomationDestination>, SavedAutomationDestination {
  check?: ScheduleCheck;
  id: string;
  enabled: boolean;
  nextRunAt: string | null;
  latestResult?: AutomationLatestResult | null;
}
export interface ScheduleOccurrence {
  id: string;
  scheduledAt: string;
  mode: "automatic" | "manual";
  status: "enqueued" | "missed" | "busy" | "authorization_revoked" | "capability_unavailable";
  runId: string | null;
  runState?: RunState;
  runAttempt?: number;
  runError?: string | null;
  replyDeliveryStatus?: ResultDelivery["status"];
  failureStage?: RunFailureStage;
  canRetry?: true;
}
export interface Group { id: string; name: string; ownerId: string }
export type MemberKind = "user" | "bot";
const roomWords = new Intl.Segmenter("und", { granularity: "word" });
const roomSentences = new Intl.Segmenter("und", { granularity: "sentence" });
const roomBroadcasts = ["everyone", "all", "所有人", "全体成员", "全员"];
const addressMark = (c: string) => c === "@" || c === "＠";
const addressSeparator = (c: string) => !c.trim() || ",，、:：!?！？。.;；".includes(c);

// Word segmentation can split a single handle at punctuation. Keep joined
// components together while allowing sentence punctuation and @A/@B lists.
function continuesAddress(suffix: string, words: Intl.Segments, offset: number) {
  if (suffix.startsWith("/") && addressMark(suffix.charAt(1))) return false;
  let end = 0;
  while (end < suffix.length && ".．-_+/@＠／－＿＋".includes(suffix.charAt(end))) end++;
  return end > 0 && !!words.containing(offset + end)?.isWordLike;
}

// Prefer a unique exact spelling. A case-insensitive fallback is safe only
// when it identifies a single member. Never break ties by roster position.
export function roomMember<T extends { name: string }>(members: readonly T[], name: string) {
  const exact = members.filter(m => m.name.trim() === name);
  if (exact.length) return exact.length === 1 ? exact[0] : undefined;
  const folded = members.filter(m => m.name.trim().toLowerCase() === name.toLowerCase());
  return folded.length === 1 ? folded[0] : undefined;
}

/** Resolve the entire audience before enforcing limits. Bot address highlighting is independent of invitation receipts. */
export function groupAddresses(text: string, members: readonly { id: string; name: string }[], author: "bot" | "user", explicit = false) {
  return groupAddressPlan(text, members, author, explicit).ids;
}

// Resolve addresses by position and roster identity. Never infer the author's
// intent from the words next to a name. A list can start a sentence or line.
export function groupAddressPlan(text: string, members: readonly { id: string; name: string }[], author: "bot" | "user", explicit = false) {
  const ids = new Set<string>(), references = new Set<string>();
  const human = author === "user";
  const names = members.map(({ id, name }) => ({ id, name: name.trim() }))
    .filter(({ name }) => name).sort((a, b) => b.name.length - a.name.length);
  const { addressedText } = roomProse(text);
  let unmatched = false;
  for (const line of addressedText.split("\n")) {
    if (line.trimStart().startsWith(">") || line.startsWith("    ")) continue;
    const input = line.trim();
    if (!human) {
      // Highlight a Bot's exact roster reference without scheduling a turn.
      const marked = addressMark(input.charAt(0));
      if (marked || !explicit) {
        const bare = marked ? input.slice(1) : input;
        const exact = names.find(({ id, name }) => {
          if (bare.slice(0, name.length).toLowerCase() !== name.toLowerCase()) return false;
          const suffix = bare.slice(name.length).trimStart().toLowerCase();
          return ["(" + id.toLowerCase() + ")", "（" + id.toLowerCase() + "）"].some(token =>
            suffix.startsWith(token) && addressSeparator(suffix.charAt(token.length)));
        });
        if (exact) { ids.add(exact.id); continue; }
      }
    }
    if (!input.includes("@") && !input.includes("＠")) continue;
    // A semicolon can start a new address in a Bot's displayed reply.
    const prose = human ? input : input.replaceAll(";", "。").replaceAll("；", "。");
    const words = roomWords.segment(prose);
    for (const { segment, index } of roomSentences.segment(prose)) {
      const sentence = segment.trimStart();
      const start = index + segment.length - sentence.length;
      let end = 0;
      let inList = true;
      for (let i = 0; i < sentence.length; i++) {
        if (!addressMark(sentence.charAt(i))) continue;
        const gap = sentence.slice(end, i).trim();
        if (!human && (end || gap)) continue;
        const bold = human && gap.endsWith("**");
        const between = bold ? gap.slice(0, -2).trim() : gap;
        // Preserve explicit separators supported by the standard router.
        inList = (inList && [...between].every(c => addressSeparator(c) || c === "/"))
          || (human && !!between && ",，、;；".includes(between.at(-1)!));
        // A Unicode sentence can end inside a handle such as @Atlas.研究.
        // Use the sentence for list position and the full line for identity.
        const offset = start + i + 1;
        const tail = prose.slice(offset);
        const broadcast = roomBroadcasts.find(token => tail.slice(0, token.length).toLowerCase() === token
          && addressSeparator(tail.charAt(token.length)) && !continuesAddress(tail.slice(token.length), words, offset + token.length));
        if (broadcast) {
          // A standalone broadcast may follow introductory words. Never expand
          // an existing direct address from a reference in the body.
          const standalone = !ids.size && !unmatched && addressSeparator(sentence.charAt(i - 1));
          if (human) for (const member of members) (inList || standalone ? ids : references).add(member.id);
          end = i + 1 + broadcast.length;
          i = end - 1;
          continue;
        }
        const found = names.find(({ name }) => tail.slice(0, name.length).toLowerCase() === name.toLowerCase());
        const name = found ? tail.slice(0, found.name.length) : "";
        const suffix = tail.slice(name.length);
        const boundary = addressSeparator(suffix.charAt(0)) || (human && (bold && suffix.startsWith("**")
          || suffix.startsWith("/") && addressMark(suffix.charAt(1))
          || words.containing(offset + name.length)?.index === offset + name.length));
        const member = name && boundary && !continuesAddress(suffix, words, offset + name.length) && roomMember(names, name);
        if (!member) {
          const first = words.containing(offset);
          if (human && i === 0 && first?.isWordLike && (found || tail.charAt(first.segment.length) !== "/")) unmatched = true;
          inList = false;
          continue;
        }
        (human && !inList ? references : ids).add(member.id);
        end = i + 1 + member.name.length + (bold && suffix.startsWith("**") ? 2 : 0);
        i = end - 1;
      }
    }
  }
  for (const id of ids) references.delete(id);
  return { ids: [...ids], references, unresolved: unmatched && !ids.size };
}

// Keep quoted speech and code out of the audience decision. The speaker
// still receives the complete message, including any material to discuss.
const closingQuote = new Map([["“", "”"], ["「", "」"], ["『", "』"], ['"', '"'], ["‘", "’"], ["'", "'"], ["`", "`"]]);
export function roomProse(text: string) {
  let addressedText = "", start = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text.charAt(i);
    const fence = text.startsWith("```", i) || text.startsWith("~~~", i);
    const closing = fence ? text.slice(i, i + 3) : closingQuote.get(c);
    if (!closing || (c === "'" && !addressSeparator(text.charAt(i - 1)))) continue;
    const end = text.indexOf(closing, i + (fence ? 3 : 1));
    if (end < 0 && !fence) continue;
    if (!fence && (c === "`" || c === "'") && text.slice(i, end).includes("\n")) continue;
    addressedText += text.slice(start, i) + " ";
    start = end < 0 ? text.length : end + closing.length;
    i = start - 1;
  }
  return { addressedText: addressedText + text.slice(start) };
}

export interface GroupMember {
  kind: MemberKind; id: string; name: string; hasAvatar?: boolean; subjectKind?: "service";
  responsibility?: string;
}

export type ComputerState = "disabled" | "sleeping" | "starting" | "ready" | "agent" | "takeover" | "fault";
export interface BotComputer {
  id: string; botId: string; state: ComputerState; width: number; height: number;
  leaseExpiresAt: string | null;
  runId: string | null;
  requiresLeaseForFrame?: true;
  routedConnections?: number;
  updatePending?: boolean;
  canErase?: true;
}
export interface ComputerLease {
  token: string; computerId: string; expiresAt: string; runAttempt?: number;
}
export interface ComputerTakeoverTarget { runId?: string; actionId?: string; expectedAttempt?: number }
export type ComputerInput =
  | { type: "move"; x: number; y: number }
  | { type: "click"; x: number; y: number; button?: "left" | "middle" | "right"; count?: 1 | 2 }
  | { type: "scroll"; direction: "up" | "down"; amount: number }
  | { type: "key"; keys: string[] }
  | { type: "text"; text: string }
  | { type: "open_url"; url: string };
export type GroupRouteDecision =
  | { kind: "quiet"; botIds: [] }
  | { kind: "respond" | "multiple" | "coordinator"; botIds: string[] };
export interface GroupTeamProgress { total: number; completed: number; unavailable: number }
export interface MessageQuote { messageId: string; authorName: string; text: string }
export interface Message {
  id: string;
  conversationId: string;
  authorKind: MemberKind;
  authorSubjectKind?: "service";
  authorId: string;
  authorName: string;
  source?: "chat" | "webhook" | "schedule" | "composio" | "artifact";
  text: string;
  mentionedBotIds: string[];
  routing?: GroupRouteDecision;
  replyTo?: MessageQuote;
  artifacts?: ArtifactReference[];
  /** IDs of supporting sources within this reply's attachments. */
  sourceArtifactIds?: string[];
  at: string;
  runId: string | null;
}
export interface GroupMessage extends Omit<Message, "conversationId"> { groupId: string }
export interface ConversationMember extends GroupMember { role: "owner" | "member"; joinedAt: string | null }
export interface MessageDispatch { message: Message; runs: Run[]; steering?: RunSteeringReceipt; reply?: Message }
export interface ConversationSearchHit {
  conversationId: string;
  messageId: string;
  botId: string | null;
  kind: "private" | "group";
  at: string;
  authorName: string;
  snippet: string;
}

export interface ConversationPage {
  messages: Message[];
  runs: { sourceMessageId: string; run: Run }[];
  eventCursor: number;
  before: string | null;
}
export interface ConversationRunSnapshot { runs: Run[]; eventCursor: number }
export interface MessageEvent {
  id: number; at: string; conversationId: string; type: "conversation.message.created"; message: Message;
}
export interface GroupDispatch { message: GroupMessage; runs: Run[]; steering?: RunSteeringReceipt }
export type ConversationControl = "status" | "cancel";

/** Optional client-side shortcuts. The message API treats plain input as data. */
export function parseChatCommand(text: string): ConversationControl | undefined {
  switch (text.trim()) {
    case "/status": return "status";
    case "/stop":
    case "/cancel": return "cancel";
    default: return undefined;
  }
}

export interface ReplyOptions {
  reasoningEffort?: "auto" | "off" | "low" | "medium" | "high";
  progress?: { mode?: "off" | "auto" | "detailed"; opening?: boolean; checkinIntervalMs?: number };
  /** For native human room turns only. Does not override a file or automation grant. */
  toolMode?: "text" | "auto";
}

export interface GroupMessageInput {
  replyOptions?: ReplyOptions;
  /** For two to eight explicitly selected Bots. Sequential replies see prior public answers. */
  replyMode?: "parallel" | "sequential";
  input: string;
  mentionedBotIds?: string[];
  handoffBotId?: string;
  artifactIds?: string[];
  replyToMessageId?: string;
  steerIfActive?: boolean;
}
export interface MessageInput extends GroupMessageInput {
  replyOptions?: Omit<ReplyOptions, "toolMode">;
  /** Explicit private task control. Send with an empty input and no attachments. */
  control?: ConversationControl;
  /** Private dispatch only. Bind a free-text answer to this question, or use null to queue explicitly. */
  answerToActionId?: string | null;
}
export interface GroupSettings extends Group {
  mentionsOnly?: boolean;
  /** Whether this group permits eligible Bots to learn new decisions. Omitted without a group extractor. */
  learningEnabled?: boolean;
}
export interface GroupSettingsEdit {
  name?: string; learningEnabled?: boolean; mentionsOnly?: boolean;
  /** A public group-specific label. An empty label clears it. */
  botRole?: { botId: string; label: string };
}
export type GroupSettingsEvent = Pick<GroupEvent, "id" | "groupId" | "at"> & {
  type: "group.settings.changed"; name: string; mentionsOnly?: boolean; learningEnabled?: boolean;
};
export interface GroupChatPage {
  mentionsOnly?: boolean;
  standardAddresses?: boolean;
  groupName?: string;
  messages: GroupMessage[];
  runs: { sourceMessageId: string; invitationMessageId?: string; run: Run }[];
  pendingDeliveries?: ResultDelivery[];
  eventCursor: number;
  before: string | null;
}
export interface GroupRunContext {
  source: GroupMessage;
  reply?: GroupMessage;
  runs: Run[];
}
export type GroupEvent = { id: number; groupId: string; at: string } & (
  | { type: "group.message.created"; message: GroupMessage }
  | { type: "group.run.state_changed"; run: Pick<Run, "id" | "botId" | "parentRunId" | "childRunId" | "state" | "attempt" | "teamProgress">; sourceMessageId: string; invitationMessageId?: string }
  | { type: "group.run.output_changed"; runId: string; attempt?: number; change: RunOutputChange }
  | { type: "group.artifact.published"; artifact: Artifact }
);
export type GroupMembershipEvent = Pick<GroupEvent, "id" | "groupId" | "at"> & { type: "group.members.changed" };
export type GroupDeliveryEvent = Pick<GroupEvent, "id" | "groupId" | "at"> & {
  type: "group.run.delivery_changed";
  runId: string;
  delivery: Pick<ResultDelivery, "id" | "artifactId" | "status">;
};

export type RunState = "queued" | "running" | "waiting_user" | "waiting_computer" | "waiting_child" | "succeeded" | "failed" | "interrupted" | "cancelled";
export type RunFailureStage = "authorization" | "configuration" | "context" | "execution" | "human_input" | "tool" | "handoff" | "worker";
export interface RunQuery { before?: string; limit?: number; state?: RunState; includeEventCursor?: boolean }
export interface RunEventFilter { runId?: string; conversationId?: string }
export interface RunOptions { conversationId?: string; artifactIds?: readonly string[] }
export interface HostToolCatalogReference { id: string; version: string }
export interface HostToolSpec extends Omit<ToolDefinition, "effect" | "version"> {
  discover?: boolean;
  concurrencySafe?: boolean;
}
export const hostExecutionBodyLimit = 2 * 1024 * 1024;
export const hostExecutionProtectedInstructionsLimit = 96_000;
export const hostExecutionInputLimit = 64_000;
export interface HostHistoryMessage { role: "user" | "assistant"; text: string }
export interface HostExecutionRequest {
  version: 1;
  /** Serialize root executions for this application, service principal and queue. */
  queueId?: string;
  externalId: string;
  input: string;
  modelRoute?: string;
  model?: BotModel;
  toolCatalog?: HostToolCatalogReference;
  tools?: readonly HostToolSpec[];
  context: {
    revision: string;
    history: readonly (Turn & { id: string })[];
    /** Ordered history for a native window. Requires empty history and a windowTokens budget. */
    messages?: readonly HostHistoryMessage[];
    protectedInstructions?: string;
    /** Put supplied history and new turns in the same Agent Core context window. */
    windowTokens?: number;
  };
  budget?: { maxModelCalls: number };
  toolResultLimits?: { inlineLimit?: number; hostInlineLimit?: number; skillInlineLimit?: number; pageSize?: number };
}
export interface HostExecution {
  externalId: string;
  contextRevision: string;
  modelRoute?: string;
  model?: BotModel;
  toolCatalog?: HostToolCatalogReference;
  run: Run;
  wait?: HostToolWait;
  waits?: HostToolWait[];
}

export type HostToolWait = {
  callId: string;
  kind: "approval" | "job" | "child";
  reference: string;
  expiresAt: string;
  requiresClaim?: true;
};
export interface HostToolResolution { ok: boolean; content: string; claimant?: string }
export interface HostToolInvocation {
  callId: string;
  modelToolCallId: string;
  name: string;
  parameters: Record<string, unknown>;
}
export interface Run {
  id: string;
  botId: string;
  conversationId: string | null;
  groupId: string | null;
  parentRunId: string | null;
  childRunId: string | null;
  botProfileVersion?: number;
  triggerSource?: AutomationSource | null;
  triggerName?: string | null;
  input: string;
  state: RunState;
  attempt?: number;
  output: string | null;
  outputPreview?: string | null;
  outputRevision?: number;
  teamProgress?: GroupTeamProgress;
  progressUpdates?: RunProgressUpdate[];
  continuationRound?: number;
  error: string | null;
  /** Owner-only diagnostic for the last primary model call in this attempt. */
  lastModelFailure?: "model_http_401" | "model_http_402" | "model_http_403" | "model_http_429"
    | "model_context_overflow" | "output_truncated" | "model_http_5xx" | "model_timeout" | "model_transport";
}
export interface Subagent {
  id: string;
  name: string;
  role: "research" | "review";
  mode: "spawn" | "fork";
  state: RunState;
  output: string | null;
  error: string | null;
}

export interface RunSummary {
  subagents?: Subagent[];
  run: Run;
  botName: string;
  groupName: string | null;
  createdAt: string | null;
  canManage: boolean;
  canSteer?: true;
  failureStage?: RunFailureStage;
  delegated?: true;
  canRetryHandoff?: boolean;
  canRetryAutomation?: true;
}
export interface RunPage { items: RunSummary[]; before: string | null; eventCursor?: number }
export interface HyperbotHealth {
  status: "ready" | "worker_unavailable";
  queue: { active: number; limit: number; queued: number; waitingUser: number; waitingChild: number; waitingComputer?: number };
  unavailableStage?: "worker";
}
export type RunProgressKind = "result" | "decision" | "blocker" | "plan_change" | "checkin";
export interface RunProgressUpdate {
  sequence: number;
  kind: RunProgressKind;
  text: string;
  at: string;
}

export interface RunOutputChange {
  revision: number;
  /** Text to append or replace the preview with, or null to clear it. */
  delta: string | null;
  replace?: true;
}

export type RunEvent = {
  id: number;
  runId: string;
  at: string;
} & ({ type: "run.state_changed"; state: RunState; attempt?: number; error?: string; failureStage?: RunFailureStage; continuationRound?: number }
  | { type: "run.output_changed"; change: RunOutputChange }
  | { type: "run.progress_updated"; update: RunProgressUpdate }
  | { type: "run.delivery_changed"; delivery: Pick<ResultDelivery, "id" | "artifactId" | "status"> }
  | { type: "artifact.published"; artifactId: string }) | ActionInboxEvent;

/** Fixed activity labels only. Never include a CLI payload or a reasoning excerpt. */
export type HarnessPhase = "context" | "starting" | "resuming" | "working" | "thinking" | "planning"
  | "searching" | "command" | "retrying" | "writing" | "files" | "tool";

/** Durable execution metadata. Its cursor is independent of the Bot event stream. */
export type ExecutionEvent = { id: number; runId: string; attempt: number; at: string } & (
  | { type: "run.state_changed"; state: RunState; error?: string; failureStage?: RunFailureStage }
  | { type: "harness.phase"; phase: HarnessPhase }
  | { type: "tool.state_changed"; callId: string; modelToolCallId: string; name: string;
      status: "pending" | "ready" | "executing" | "complete" | "denied" | "failed" | "unknown" | "skipped" }
  | { type: "tool.waiting"; wait: HostToolWait }
  | { type: "tool.wait_resolved"; callId: string; ok: boolean }
  | { type: "model.call_started" | "model.call_denied"; executionId: string; callId: string;
      modelId: string | null; purpose: ModelCallPurpose }
  | { type: "model.usage_reported"; executionId: string; callId: string; purpose: ModelCallPurpose; usage:
      { status: "known"; inputTokens: number; outputTokens: number } | { status: "unknown" } }
);

export interface ToolDefinition {
  discovery?: "auto" | "eager" | "deferred";
  name: string;
  version: string;
  description: string;
  parameters: Record<string, unknown>;
  effect: "read" | "write" | "user_input" | "desktop" | "handoff";
}
export interface ToolCatalogEntry extends Omit<ToolDefinition, "parameters" | "discovery"> {
  schemaDigest: string;
}
export type PermissionRule = {
  tool: string;
  groupId?: string;
  automationSource?: AutomationSource;
} & (
  | { provider: "mcp"; server: string; resource: boolean; readOnlyHint: boolean; effect: "read" | "write" }
  | { provider: "hook"; decision: "deny" }
  | { provider: "review"; decision: "deny" | "manual" | "review"; risk: "low" | "medium" | "high" | "critical" }
);
export interface BotPermissions {
  /** Omitted when the host does not offer owner auto-approval to this application. */
  ownerAutoApproval?: boolean;
  approvalSettings?: ApprovalSettings;
  rules?: PermissionRule[];
  botId: string;
  tools: Array<Pick<ToolDefinition, "name" | "effect"> & { approval: "write" | "question" | "provider" | "none" }>;
  location?: boolean;
  connections?: Array<Pick<ConnectionGrant, "id" | "connectionId" | "groupId" | "tool" | "effect">
    & { toolkit: string; constrained: boolean }>;
}
export interface BotTool extends ToolDefinition { enabled: boolean }

export interface VaultInput {
  label: string;
  kind: "login" | "authorization";
  value: string;
  username?: string;
  origin: string;
  botId: string | null;
  capability: string;
  expiresAt?: string;
}
export interface VaultRevision { id: string; revision: string }
export interface VaultMetadata extends VaultRevision {
  label: string;
  kind: VaultInput["kind"];
  origin: string;
  botId: string | null;
  boundCapabilities: readonly string[];
  updatedAt: string;
  lastUsedAt: string | null;
  expiresAt?: string;
}
export interface ApprovalRule {
  id: string;
  tool: string;
  effect: "ask_first" | "never_ask";
  fingerprint: string;
}
export interface ApprovalSettings {
  enabled: boolean;
  mode: "manual" | "auto_review";
  rules: ApprovalRule[];
  candidate?: { tool: string; operation: "test" | "build"; risk: "low" | "medium"; fingerprint: string };
}

export interface ActionRequest {
  connector?: ConnectorUse;
  approvalPlan?: ApprovalSettings["candidate"];
  id: string;
  runId: string;
  botId: string;
  toolName: string;
  connectionId?: string;
  inputArtifact?: Pick<ArtifactReference, "id" | "name">;
  kind: "approval" | "clarification" | "takeover";
  status: "pending" | "approved" | "denied" | "answered" | "expired";
  parameters: Record<string, unknown>;
  expiresAt: string;
  resolution: ActionResolution | null;
  resolvedBy?: string;
  resolvedAt?: string;
  createdBot?: Bot;
}
export const requestConnectorTool = "request_connector";
export const gmailSearchTool = "request_gmail_search";
export const proposeBotTool = "propose_bot";
export interface ProposedBotInput {
  name: string;
  instructions?: string;
  enabledTools?: string[];
  personalCapture?: boolean;
}
export type ActionSubmission = (
  | ActionResolution
  | { decision: "search_gmail"; connectionId: string }
  | { decision: "create_bot"; bot: ProposedBotInput }
) & { expectedAttempt?: number };
export type ActionResolution = { decision: "approve" | "deny" } | { decision: "answer"; text: string };
export interface ActionInboxSnapshot { items: ActionRequest[]; eventCursor: number }
export interface ExpiredApprovalSummary { runId: string; actions: ActionRequest[]; canRequestApproval: boolean }
type ActionInboxEventKind = "action.required" | "action.resolved" | "action.expired";
export type ActionInboxEvent = {
  [Kind in ActionInboxEventKind]: { type: Kind; id: number; runId: string; actionId: string; at: string };
}[ActionInboxEventKind];

export const svgPreviewPolicy = "sandbox; default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";
// Only raster formats can be forwarded to the model as pixels.
export const artifactImageTypes = ["image/png", "image/jpeg", "image/webp"] as const;
export const maxUploadBytes = 8 * 1024 * 1024;
export type ArtifactMediaType = "text/plain" | "text/markdown" | "application/octet-stream" | "image/svg+xml" | typeof artifactImageTypes[number];
export function isArtifactImage(value: string): value is typeof artifactImageTypes[number] {
  return artifactImageTypes.some((type) => type === value);
}
export interface Artifact {
  id: string;
  runId: string | null;
  name: string;
  mediaType: ArtifactMediaType;
  size: number;
  createdAt: string;
  groupId: string | null;
  published: boolean;
}
export interface ArtifactShare {
  id: string; artifactId: string; applicationId: string; userId: string; grantedAt: string;
}
export type ArtifactReference = Pick<Artifact, "id" | "name" | "mediaType" | "size">;
export interface ArtifactPreview {
  id: string;
  name: string;
  mediaType: "text/plain" | "text/markdown";
  text: string;
  truncated: boolean;
}
export interface ResultDelivery {
  id: string;
  runId: string;
  groupId: string;
  artifactId: string | null;
  status: "pending" | "published";
  attempts: number;
  publisher: { id: string; version: string } | null;
  messageId: string | null;
  createdAt: string;
  publishedAt: string | null;
}
export interface ManagedRole {
  name: string;
  description: string;
  instructions: string;
  capabilities: string[];
  required_tools?: string[];
}

export interface Delegation {
  independent?: boolean;
  resumeFrom?: string;
  /** User's own project reference for a public revision. Empty means implicit. */
  requestProject?: string;
  role?: ManagedRole;
  project?: string;
  botId: string;
  instruction: string;
  summary: string;
  artifactIds: string[];
  publicReply?: string;
}

export interface Turn {
  input: string;
  output: string;
}

export type GroupHistoryMessage = Pick<GroupMessage, "authorKind" | "authorName" | "text">;
export type ContextSource = { id: string } & (
  { kind: "turn"; value: Turn } | { kind: "group_message"; value: GroupHistoryMessage }
);
export type ContextFragment = { kind: "source"; sourceId: string }
  | { kind: "summary"; sourceIds: string[]; text: string };
export interface ContextModelInput {
  history: Turn[];
  groupHistory?: GroupHistoryMessage[];
  historySummaries?: string[];
}
export interface ContextStrategy { id: string; version: string }
export interface MemoryRecall {
  strategy?: ContextStrategy;
  selectedCount: number;
  fallback?: { from?: ContextStrategy };
}
export interface RunContext {
  runId: string;
  attempt: number;
  strategy: ContextStrategy;
  fallbackFrom?: ContextStrategy;
  tokenBudget: number;
  estimatedTokens: number;
  fragments: ContextFragment[];
  createdAt: string;
  modelHistory: ContextModelInput;
  sourceRevision?: string;
  model?: BotModel;
  memoryRecall?: MemoryRecall;
}

export interface AuxiliaryModels {
  replyOpening?: string;
  roomRouting?: string;
  memoryExtraction?: string;
  compactionFallback?: string;
}

export interface AgentHostGrant {
  auxiliaryModels?: AuxiliaryModels;
  url: string;
  token: string;
  executionId: string;
  sessionId?: string;
  principalId: string;
  principalName: string;
  receivedAt: string;
  groupId?: string;
  modelConnection?: { baseUrl: string; apiKey: string; executionScoped?: true };
}

export interface RunSteeringReceipt {
  id: string;
  runId: string;
  attempt: number;
  text: string;
  createdAt: string;
  receivedAt: string | null;
  /** First verified inclusion in a Worker model window, before the provider replies. */
  offeredAt?: string;
  status: "pending" | "received" | "not_received" | "unconfirmed";
}

export interface RunHooks {
  revision: string;
  guidance: string[];
  deniedTools: string[];
}

export interface ContinuationToolReceipt {
  /** Same-attempt handle for revisiting a truncated result through read_tool_result. */
  resultId?: string;
  name: string;
  effect?: ToolDefinition["effect"];
  ok: boolean;
  summary: string;
}

export interface ContinuationCheckpoint {
  round: number;
  maxRounds: number;
  previousSummary: string;
  progressUpdates: string[];
  completedTools: ContinuationToolReceipt[];
  steering: string[];
  artifactNames: string[];
}

export interface ExecutionRequest extends ContextModelInput {
  runHooks?: RunHooks;
  protocol: 1;
  runId: string;
  bot: Pick<Bot, "id" | "name" | "instructions">;
  botProfileVersion?: number;
  model?: BotModel;
  input: string;
  protectedInstructions?: string;
  triggerSource?: AutomationSource;
  memories: string[];
  handoff?: { fromBotId: string; output: string };
  inputArtifacts?: ArtifactReference[];
  forkParentInput?: string;
  conversationArtifacts?: ArtifactReference[];
  quotedMessage?: MessageQuote;
  tools?: ToolDefinition[];
  toolCatalog?: HostToolCatalogReference & { entries: readonly ToolCatalogEntry[] };
  agentHost?: AgentHostGrant;
  steeringRevision?: string;
  replyPacing?: "adaptive-v1";
  reasoningEffort?: ReplyOptions["reasoningEffort"];
  replyOpening?: boolean;
  groupTextOnly?: boolean;
  nativeWindowTokens?: number | "auto";
  hostHistory?: Turn[] | HostHistoryMessage[];
  nativeFinalization?: "final_answer";
  nativeToolIterations?: number;
  teamDrafts?: { author: string; output?: string; status: "available" | "unavailable" }[];
  continuationCheckpoint?: ContinuationCheckpoint;
  continuationRemainingRounds?: number;
}

export interface WorkerToolCall {
  interruptId: string;
  callId: string;
  name: string;
  parameters: Record<string, unknown>;
}

export interface WorkerToolReply {
  interruptId: string;
  ok: boolean;
  content: string;
  imageRef?: string;
}

export interface NativeToolResume {
  request: ExecutionRequest;
  agentHost: AgentHostGrant;
  previousExecutionId: string;
}

export type ExecutionResult = {
  protocol: 1;
  runId: string;
} & ({ output: string; finalizedAtLimit?: boolean } | { routed: true } | { continuation: string; tools: WorkerToolCall[]; durable?: true });

export const isTerminal = (state: RunState): boolean =>
  state === "succeeded" || state === "failed" || state === "interrupted" || state === "cancelled";

export type ModelCallPurpose = "agent" | "context_compaction" | "memory_capture" | "memory_consolidation" | "reply_opening";
export type UsageDimension = "bot" | "model" | "purpose" | "day" | "source" | "routine";
export interface UsageCounts {
  calls: number;
  measuredCalls: number;
  /** Null when any admitted call lacks a provider cache measurement. */
  cachedInputTokens?: number | null;
  unknownCalls: number;
  unreportedCalls: number;
  deniedCalls: number;
  inputTokens: number;
  outputTokens: number;
}

export interface CacheCoverage {
  calls: number;
  measuredCalls: number;
  measuredInputTokens: number;
  cachedInputTokens: number;
  uncachedInputTokens: number;
  hitRatio: number | null;
}

export interface ConversationCache extends CacheCoverage {
  byModelPurpose: (CacheCoverage & { model: string | null; purpose: ModelCallPurpose })[];
  /** Observed changes between requests, not provider miss classifications. */
  changes: { model: number; tools: number; system: number; compactions: number };
}

export interface UsageLimitStatus {
  scope: "server" | "bot" | "model" | "user";
  period: "day" | "week" | "month";
  calls?: number;
  tokens?: number;
  automatedOnly?: boolean;
  botId?: string;
  modelId?: string;
  usedCalls: number;
  usedTokens: number;
  windowStart: string;
  resetsAt: string;
}

export interface UsageReport {
  limits?: UsageLimitStatus[];
  series?: (UsageCounts & { day: string; key: string | null })[];
  /** Populated for a conversation query. Top-level coverage is for main agent calls. */
  cache?: ConversationCache;
  /** Run IDs distinguish the coordinator and private specialists even on the same model. */
  byRun?: (UsageCounts & { runId: string })[];
  /** Host tool records and observed execution intervals, separate from provider token receipts. */
  tools?: { runId: string; name: string; requests: number; started: number; finished: number; elapsedMs: number }[];
  /** Run reports group the same receipts by bound model as well as purpose. */
  byModel?: (UsageCounts & { key: string | null })[];
  totals: UsageCounts;
  buckets: (UsageCounts & { key: string | null })[];
}

export interface UsageQuery {
  conversationId?: string;
  from?: string;
  to?: string;
  botId?: string;
  groupBy?: UsageDimension;
  series?: "day";
}

export type TrajectorySpanKind = "harness" | "model" | "tool" | "steering" | "subagent" | "worker_reconnect";

export interface TrajectoryTokens {
  status: "known" | "unknown" | "unreported";
  inputTokens?: number;
  outputTokens?: number;
  totalTokens?: number;
}

export interface TrajectorySpan {
  connector?: ConnectorUse;
  id: string;
  runId: string;
  kind: TrajectorySpanKind;
  category: string;
  label: string;
  status: string;
  startOffsetMs: number;
  durationMs: number;
  tokens?: TrajectoryTokens;
  effect?: "read" | "write" | "user_input" | "desktop" | "handoff" | null;
  modelId?: string | null;
  childRunId?: string | null;
  summary?: string | null;
}

export interface TrajectoryActiveStep {
  connector?: ConnectorUse;
  kind: TrajectorySpanKind;
  category: string;
  label: string;
  status: string;
  elapsedMs: number;
  toolCount: number;
  modelCalls: number;
  summary?: string | null;
}

export interface TrajectoryRun {
  runId: string;
  botId: string;
  botName?: string;
  conversationId: string | null;
  groupId: string | null;
  parentRunId: string | null;
  state: RunState;
  attempt: number;
  inputPreview: string;
  startedAt: string | null;
  finishedAt: string | null;
  durationMs: number;
  ttftMs: number | null;
  modelCalls: number;
  toolCalls: number;
  compactionCalls: number;
  steeringCount: number;
  subagentCount: number;
  tokens: { inputTokens: number; outputTokens: number; totalTokens: number };
  childRunIds: string[];
  activeStep: TrajectoryActiveStep | null;
  spans: TrajectorySpan[];
}

export interface TrajectoryCategorySummary {
  category: string;
  kind: TrajectorySpanKind;
  count: number;
  durationMs: number;
  share: number;
}

export interface TrajectorySummary {
  runCount: number;
  totalDurationMs: number;
  measuredSpanMs: number;
  avgDurationMs: number;
  avgTtftMs: number | null;
  totalModelCalls: number;
  totalToolCalls: number;
  totalCompactions: number;
  totalSteering: number;
  totalSubagents: number;
  totalTokens: number;
  slowRuns: number;
  loopRuns: number;
  categories: TrajectoryCategorySummary[];
}

export interface TrajectoryReport {
  summary: TrajectorySummary;
  runs: TrajectoryRun[];
}

export interface TrajectoryQuery {
  conversationId?: string;
  groupId?: string;
  botId?: string;
  limit?: number;
}

export type LocationInput = { source: "manual"; place: string }
  | { source: "browser"; latitude: number; longitude: number; accuracyMeters: number };
export type SavedLocation = LocationInput & { updatedAt: string; precision: "place" | "coordinates" };
