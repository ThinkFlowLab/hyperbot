export type { GroupAudience, ConversationControl, ReplyOptions } from "@hyperbot/contracts";
import type { LocalHarness, LocalHarnessCheck, ChatArchive, McpCalls, LocationInput, SavedLocation } from "@hyperbot/contracts";
import type { VaultInput, VaultMetadata, VaultRevision, OwnerMemory, OwnerMemoryEdit } from "@hyperbot/contracts";
import { isTerminal, parseApplicationOrigin, type Bot, type BotEdit, type Conversation, type HyperbotHealth, type Memory, type MemoryEdit, type MemoryRevision,
  type MemoryCaptureStatus, type MemoryFact, type MemoryExportPage, type MemoryImportItem, type MemoryImportResult, type MemorySettings, type ExecutionEvent, type HostExecution, type HostExecutionRequest, type HostToolInvocation, type HostToolResolution, type HostToolWait,
  type Run, type RunEvent, type RunEventFilter, type RunOptions, type RunPage,
  type ResultDelivery, type RunContext, type RunQuery, type RunSteeringReceipt, type RunSummary, type TrajectoryQuery, type TrajectoryReport, type TrajectoryRun, type UsageQuery, type UsageReport } from "@hyperbot/contracts";
import type { ApprovalSettings, ApprovalRule, ActionInboxEvent, ActionInboxSnapshot, ActionRequest, ActionSubmission, ExpiredApprovalSummary, ApplicationCredential, ApplicationRegistration, AppConnection, AppScope,
  Artifact, ArtifactPreview, ArtifactShare, BotComputer, BotCreateOptions, BotModelCatalog, BotShare, BotPermissions, BotTool,
  ComputerInput, ComputerLease, ComputerTakeoverTarget, ConnectionGrant, ConnectionGrantSpec, ConnectionLink, ConnectionLinkStatus, ConnectorToolkit, ConnectorTrigger, ConnectorTriggerSpec,
  ConversationDetails, ConversationMember, ConversationPage, ConversationRunSnapshot, ConversationSearchHit, Group,
  GroupSettings, GroupSettingsEdit, GroupSettingsEvent, GroupChatPage, GroupDeliveryEvent, GroupDispatch, GroupEvent, GroupMember, GroupRunContext, GroupMembershipEvent, GroupMessage, GroupMessageInput, IssuedApplicationCredential, LocalUser,
  MemberKind, Message, MessageDispatch, MessageEvent, MessageInput, ServicePrincipal } from "@hyperbot/contracts";
import type { AutomationDelivery, AutomationDestinations, AutomationRegistrations, AutomationSource, AutomationSpecs, WebhookCreation, WebhookRegistration, WebhookRotation, WebhookRule, WebhookSpec } from "@hyperbot/contracts";
import type { AcceptedWorkspaceInvitation, IssuedWorkspaceInvitation, Schedule, ScheduleEdit, ScheduleOccurrence, ScheduleSpec,
  Workspace, WorkspaceInvitation, WorkspaceMember, WorkspaceProfile, WorkspaceRole } from "@hyperbot/contracts";

export class HyperbotHttpError extends Error {
  constructor(readonly status: number, readonly code: string, readonly feature?: string) {
    super(`Hyperbot API: ${status} ${code}`);
  }
}

const reconnectDelays = [150, 450, 1_350];

function waitToReconnect(delay: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", abort);
      resolve();
    }, delay);
    function abort() {
      clearTimeout(timer);
      reject(signal?.reason);
    }
    signal?.addEventListener("abort", abort, { once: true });
  });
}

export class HyperbotClient {
  private readonly baseUrl: URL;
  private readonly origin?: string;
  private readonly fetcher?: typeof fetch;
  private readonly requestTimeoutMs?: number;

  constructor(baseUrl: string, private readonly token: string, options?: {
    origin?: string;
    fetch?: typeof fetch;
    requestTimeoutMs?: number;
  }) {
    this.baseUrl = new URL(baseUrl);
    this.baseUrl.pathname = this.baseUrl.pathname.replace(/\/*$/, "/");
    this.origin = parseApplicationOrigin(options?.origin);
    if (options?.origin !== undefined && !this.origin) throw new Error("Invalid Hyperbot application origin");
    const timeout = options?.requestTimeoutMs;
    if (timeout !== undefined && (!Number.isSafeInteger(timeout) || timeout < 1 || timeout > 2_147_483_647)) {
      throw new RangeError("Invalid Hyperbot request timeout");
    }
    this.fetcher = options?.fetch;
    this.requestTimeoutMs = timeout;
  }

  async capabilities(): Promise<{ apiVersion: number; execution: string; features: string[]; botTools?: string[]; localHarnesses?: LocalHarness[] }> {
    return this.request("/v1/capabilities");
  }

  checkLocalHarness(id: string, kind: LocalHarnessCheck["kind"], signal?: AbortSignal): Promise<LocalHarnessCheck> {
    return this.request("/v1/local-harnesses/check", { id, kind }, undefined, signal);
  }

  health(): Promise<HyperbotHealth> {
    return this.request("/v1/health");
  }

  currentUser(signal?: AbortSignal): Promise<LocalUser> {
    return this.request("/v1/me", undefined, undefined, signal);
  }

  currentWorkspace(): Promise<WorkspaceProfile> {
    return this.request("/v1/workspace");
  }

  createWorkspace(name: string): Promise<Workspace> {
    return this.request("/v1/admin/workspaces", { name });
  }

  listWorkspaces(): Promise<Workspace[]> {
    return this.request("/v1/admin/workspaces");
  }

  listWorkspaceMembers(): Promise<WorkspaceMember[]> {
    return this.request("/v1/workspace/members");
  }

  listWorkspaceApplications(): Promise<ApplicationRegistration[]> {
    return this.request("/v1/workspace/applications");
  }

  inviteWorkspaceMember(name: string, applicationId: string, options?: { role?: WorkspaceRole; workspaceId?: string }): Promise<IssuedWorkspaceInvitation> {
    const path = options?.workspaceId ? `/v1/admin/workspaces/${encodeURIComponent(options.workspaceId)}/invitations` : "/v1/workspace/invitations";
    return this.request(path, { name, applicationId, role: options?.role });
  }

  listWorkspaceInvitations(): Promise<WorkspaceInvitation[]> {
    return this.request("/v1/workspace/invitations");
  }

  async revokeWorkspaceInvitation(id: string): Promise<void> {
    await this.fetch(`/v1/workspace/invitations/${encodeURIComponent(id)}`, { method: "DELETE" });
  }

  async removeWorkspaceMember(id: string): Promise<void> {
    await this.fetch(`/v1/workspace/members/${encodeURIComponent(id)}`, { method: "DELETE" });
  }

  static acceptWorkspaceInvitation(baseUrl: string, token: string, options?: { origin?: string }): Promise<AcceptedWorkspaceInvitation> {
    return new HyperbotClient(baseUrl, "", options).request("/v1/invitations/accept", { token });
  }

  createUser(name: string, workspaceId?: string): Promise<LocalUser> {
    return this.request("/v1/admin/users", { name, workspaceId });
  }

  createServicePrincipal(name: string, operatorId?: string, workspaceId?: string): Promise<ServicePrincipal> {
    return this.request("/v1/admin/service-principals", { name, operatorId, workspaceId });
  }

  async setServiceOperator(id: string, operatorId: string | null): Promise<ServicePrincipal> {
    const response = await this.fetch(`/v1/admin/service-principals/${encodeURIComponent(id)}/operator`, {
      method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ operatorId }),
    });
    return await this.readJson<ServicePrincipal>(response);
  }

  createApplication(name: string, scopes: AppScope[], options?: { allowedOrigins?: string[]; workspaceId?: string }): Promise<ApplicationRegistration> {
    return this.request("/v1/admin/apps", { name, scopes, ...options });
  }

  listApplications(): Promise<ApplicationRegistration[]> {
    return this.request("/v1/admin/apps");
  }

  async setApplicationOrigins(appId: string, allowedOrigins: string[]): Promise<ApplicationRegistration> {
    const response = await this.fetch(`/v1/admin/apps/${encodeURIComponent(appId)}/origins`, {
      method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ allowedOrigins }),
    });
    return await this.readJson<ApplicationRegistration>(response);
  }

  listAppCredentials(appId: string): Promise<ApplicationCredential[]> {
    return this.request(`/v1/admin/apps/${encodeURIComponent(appId)}/credentials`);
  }

  createAppCredential(appId: string, userId: string, label?: string): Promise<IssuedApplicationCredential> {
    return this.request(`/v1/admin/apps/${encodeURIComponent(appId)}/credentials`, { userId, label });
  }

  async issueAppCredential(appId: string, userId: string): Promise<string> {
    return (await this.createAppCredential(appId, userId)).token;
  }

  async revokeAppCredential(appId: string, credentialId: string): Promise<void> {
    await this.fetch(`/v1/admin/apps/${encodeURIComponent(appId)}/credentials/${encodeURIComponent(credentialId)}`, { method: "DELETE" });
  }

  async disableApplication(appId: string): Promise<void> {
    await this.fetch(`/v1/admin/apps/${encodeURIComponent(appId)}`, { method: "DELETE" });
  }

  connectorToolkits({ fresh = false }: { fresh?: boolean } = {}): Promise<ConnectorToolkit[]> {
    return this.request(fresh ? "/v1/connectors?fresh=1" : "/v1/connectors");
  }

  /** Active accounts can advertise readTools for use with readOnly grants. */
  listConnections(): Promise<AppConnection[]> {
    return this.request("/v1/connections");
  }

  connectionLinkStatus(id: string): Promise<ConnectionLinkStatus> {
    return this.request(`/v1/connections/link/${encodeURIComponent(id)}`);
  }

  async cancelConnectionLink(id: string): Promise<void> {
    await this.fetch(`/v1/connections/link/${encodeURIComponent(id)}`, { method: "DELETE" });
  }

  connectToolkit(toolkit: string): Promise<ConnectionLink> {
    return this.request("/v1/connections/link", { toolkit });
  }

  async revokeConnection(id: string): Promise<void> {
    await this.fetch(`/v1/connections/${encodeURIComponent(id)}`, { method: "DELETE" });
  }

  listConnectionGrants(id: string): Promise<ConnectionGrant[]> {
    return this.request(`/v1/connections/${encodeURIComponent(id)}/grants`);
  }

  listConnectionTools(id: string): Promise<string[]> {
    return this.request(`/v1/connections/${encodeURIComponent(id)}/tools`);
  }

  grantConnection(id: string, spec: ConnectionGrantSpec): Promise<ConnectionGrant> {
    return this.request(`/v1/connections/${encodeURIComponent(id)}/grants`, spec);
  }

  async removeConnectionGrant(id: string, grantId: string): Promise<void> {
    await this.fetch(`/v1/connections/${encodeURIComponent(id)}/grants/${encodeURIComponent(grantId)}`, { method: "DELETE" });
  }

  listConnectorTriggers(options?: { includeLatest?: boolean }): Promise<ConnectorTrigger[]> {
    return this.request(options?.includeLatest ? "/v1/connector-triggers?includeLatest=1" : "/v1/connector-triggers");
  }

  connectorTriggerHistory(id: string): Promise<AutomationDelivery[]> {
    return this.request(`/v1/connector-triggers/${encodeURIComponent(id)}/history`);
  }

  automationDestinations(botId: string): Promise<AutomationDestinations> {
    return this.request(`/v1/bots/${encodeURIComponent(botId)}/automation-destinations`);
  }

  createAutomation(source: "schedule", spec: ScheduleSpec, key?: string): Promise<Schedule>;
  createAutomation(source: "webhook", spec: WebhookSpec, key: string): Promise<WebhookCreation>;
  createAutomation(source: "composio", spec: ConnectorTriggerSpec, key: string): Promise<ConnectorTrigger>;
  createAutomation<Source extends AutomationSource>(source: Source, spec: AutomationSpecs[Source]): Promise<AutomationRegistrations[Source]>;
  async createAutomation<Source extends AutomationSource>(source: Source, spec: AutomationSpecs[Source], key?: string): Promise<AutomationRegistrations[Source] | WebhookCreation> {
    if (source === "webhook" && "condition" in spec && spec.condition !== undefined) await this.requireWebhookConditions();
    return this.request("/v1/automations", { source, spec }, key);
  }

  createConnectorTrigger(spec: ConnectorTriggerSpec, key?: string): Promise<ConnectorTrigger> {
    return this.request("/v1/connector-triggers", spec, key);
  }

  async disableConnectorTrigger(id: string): Promise<void> {
    await this.fetch(`/v1/connector-triggers/${encodeURIComponent(id)}`, { method: "DELETE" });
  }

  createWebhook(spec: WebhookSpec): Promise<WebhookRegistration>;
  createWebhook(spec: WebhookSpec, key: string | undefined): Promise<WebhookCreation>;
  async createWebhook(spec: WebhookSpec, key?: string): Promise<WebhookCreation> {
    if (spec.condition !== undefined) await this.requireWebhookConditions();
    return this.request("/v1/webhooks", spec, key);
  }

  private async requireWebhookConditions() {
    if (!(await this.capabilities()).features.includes("webhook-conditions")) throw new Error("Server lacks webhook-conditions");
  }

  listWebhooks(options?: { includeLatest?: boolean }): Promise<WebhookRule[]> {
    return this.request(options?.includeLatest ? "/v1/webhooks?includeLatest=1" : "/v1/webhooks");
  }

  webhookHistory(id: string): Promise<AutomationDelivery[]> {
    return this.request(`/v1/webhooks/${encodeURIComponent(id)}/history`);
  }

  async disableWebhook(id: string): Promise<void> {
    await this.fetch(`/v1/webhooks/${encodeURIComponent(id)}`, { method: "DELETE" });
  }

  async rotateWebhookSecret(id: string, rotation?: WebhookRotation): Promise<string> {
    const path = `/v1/webhooks/${encodeURIComponent(id)}/rotate-secret`;
    if (rotation) {
      const result = await this.request<{ secret: string }>(path, { replacement: rotation.replacement }, rotation.idempotencyKey);
      return result.secret;
    }
    const response = await this.fetch(path, { method: "POST" });
    const result = await this.readJson<{ secret: string }>(response);
    return result.secret;
  }

  createSchedule(spec: ScheduleSpec, key?: string): Promise<Schedule> {
    return this.request("/v1/schedules", spec, key);
  }

  listSchedules(options?: { includeLatest?: boolean }): Promise<Schedule[]> {
    return this.request(options?.includeLatest ? "/v1/schedules?includeLatest=1" : "/v1/schedules");
  }

  async updateSchedule(id: string, edit: ScheduleEdit, key?: string): Promise<Schedule> {
    const headers: Record<string, string> = { "content-type": "application/json" };
    if (key !== undefined) headers["idempotency-key"] = key;
    const response = await this.fetch(`/v1/schedules/${encodeURIComponent(id)}`, {
      method: "PATCH", headers, body: JSON.stringify(edit),
    });
    return await this.readJson<Schedule>(response);
  }

  async deleteSchedule(id: string, key?: string): Promise<void> {
    const headers: Record<string, string> = {};
    if (key !== undefined) headers["idempotency-key"] = key;
    await this.fetch(`/v1/schedules/${encodeURIComponent(id)}`, { method: "DELETE", headers });
  }

  async setScheduleEnabled(id: string, enabled: boolean): Promise<Schedule> {
    const response = await this.fetch(`/v1/schedules/${encodeURIComponent(id)}/state`, {
      method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ enabled }),
    });
    return await this.readJson<Schedule>(response);
  }

  testScheduleCheck(id: string, reads: string[]): Promise<{ wake: boolean; summary: string }> {
    return this.request(`/v1/schedules/${encodeURIComponent(id)}/check/test`, { reads });
  }

  async setScheduleCheck(id: string, reads: string[] | null, approved: true): Promise<Schedule> {
    return this.readJson<Schedule>(await this.fetch(`/v1/schedules/${encodeURIComponent(id)}/check`, {
      method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ reads, approved }),
    }));
  }

  scheduleHistory(id: string): Promise<ScheduleOccurrence[]> {
    return this.request(`/v1/schedules/${encodeURIComponent(id)}/history`);
  }

  async runScheduleNow(id: string, key: string): Promise<ScheduleOccurrence> {
    const response = await this.fetch(`/v1/schedules/${encodeURIComponent(id)}/run`, {
      method: "POST", headers: { "idempotency-key": key },
    });
    return await this.readJson<ScheduleOccurrence>(response);
  }

  listGroups(options: { botId?: string } = {}): Promise<Group[]> {
    const filter = options.botId === undefined ? "" : "?botId=" + encodeURIComponent(options.botId);
    return this.request("/v1/groups" + filter);
  }

  /** Open an owner-only group with on-demand native delegation. Replay the key to resume the same group. */
  createAutomaticTeam(name: string, homeBotId: string, key: string): Promise<Group> {
    return this.request("/v1/groups/automatic", { name, homeBotId }, key);
  }

  createGroup(name: string): Promise<Group> {
    return this.request("/v1/groups", { name });
  }

  /** Read the current group name and available learning setting as a member. */
  groupSettings(id: string): Promise<GroupSettings> {
    return this.request(`/v1/groups/${encodeURIComponent(id)}/settings`);
  }

  /** Update group name, learning, mentions-only replies or a public Bot role as the owner. */
  async updateGroupSettings(id: string, edit: GroupSettingsEdit): Promise<GroupSettings> {
    return this.readJson(await this.fetch(`/v1/groups/${encodeURIComponent(id)}/settings`, {
      method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify(edit),
    }));
  }

  async deleteGroup(id: string): Promise<ChatArchive> {
    return this.readJson(await this.fetch(`/v1/groups/${encodeURIComponent(id)}`, { method: "DELETE" }));
  }

  listGroupMembers(groupId: string): Promise<GroupMember[]> {
    return this.request(`/v1/groups/${encodeURIComponent(groupId)}/members`);
  }

  async addGroupMember(groupId: string, kind: MemberKind, memberId: string): Promise<void> {
    await this.fetch(`/v1/groups/${encodeURIComponent(groupId)}/members/${kind}/${encodeURIComponent(memberId)}`, { method: "PUT" });
  }

  async removeGroupMember(groupId: string, kind: MemberKind, memberId: string): Promise<void> {
    await this.fetch(`/v1/groups/${encodeURIComponent(groupId)}/members/${kind}/${encodeURIComponent(memberId)}`, { method: "DELETE" });
  }

  /** List adopted decisions as the group owner, including after a recorder leaves. */
  listGroupDecisions(groupId: string): Promise<Memory[]> {
    return this.request(`/v1/groups/${encodeURIComponent(groupId)}/decisions`);
  }

  /** Revoke a group decision only if it still has the reviewed version. */
  async deleteGroupDecision(groupId: string, decisionId: string, expectedVersion: number): Promise<void> {
    await this.fetch(`/v1/groups/${encodeURIComponent(groupId)}/decisions/${encodeURIComponent(decisionId)}`
      + `?expectedVersion=${encodeURIComponent(expectedVersion)}`, { method: "DELETE" });
  }

  listGroupMessages(groupId: string, after?: string): Promise<GroupMessage[]> {
    const cursor = after ? `?after=${encodeURIComponent(after)}` : "";
    return this.request(`/v1/groups/${encodeURIComponent(groupId)}/messages${cursor}`);
  }

  groupRunContext(groupId: string, runId: string): Promise<GroupRunContext> {
    return this.request(`/v1/groups/${encodeURIComponent(groupId)}/runs/${encodeURIComponent(runId)}/context`);
  }

  /** Invited runs may include an invitationMessageId alongside the original sourceMessageId. */
  groupChat(groupId: string, before?: string, options?: { includePendingDeliveries?: boolean }): Promise<GroupChatPage> {
    const query = new URLSearchParams();
    if (before) query.set("before", before);
    if (options?.includePendingDeliveries) query.set("pendingDeliveries", "1");
    return this.request(`/v1/groups/${encodeURIComponent(groupId)}/chat${query.size ? `?${query}` : ""}`);
  }

  listBotArtifacts(botId: string): Promise<Artifact[]> {
    return this.request(`/v1/bots/${encodeURIComponent(botId)}/artifacts`);
  }

  listGroupArtifacts(groupId: string): Promise<Artifact[]> {
    return this.request(`/v1/groups/${encodeURIComponent(groupId)}/artifacts`);
  }

  postGroupMessage(groupId: string, message: GroupMessageInput,
                   key: string): Promise<GroupDispatch> {
    return this.request(`/v1/groups/${encodeURIComponent(groupId)}/messages`, message, key);
  }

  listBots(): Promise<Bot[]> {
    return this.request("/v1/bots");
  }

  async deleteBot(id: string): Promise<ChatArchive> {
    return this.readJson(await this.fetch(`/v1/bots/${encodeURIComponent(id)}`, { method: "DELETE" }));
  }

  /** Omit `instructions` (or pass an empty string) to start the Bot with the server's default instructions. */
  createBot(name: string, instructions?: string, { idempotencyKey, ...options }: BotCreateOptions = {}): Promise<Bot> {
    return this.request("/v1/bots", { name, ...(instructions === undefined ? {} : { instructions }), ...options }, idempotencyKey);
  }

  getBot(botId: string): Promise<Bot> {
    return this.request(`/v1/bots/${encodeURIComponent(botId)}`);
  }

  listVaultEntries(): Promise<VaultMetadata[]> {
    return this.request("/v1/vault/entries");
  }

  createVaultEntry(entry: VaultInput): Promise<VaultRevision> {
    return this.request("/v1/vault/entries", entry);
  }

  rotateVaultEntry({ id, revision }: VaultRevision, value: string): Promise<VaultRevision> {
    return this.request("/v1/vault/entries/" + encodeURIComponent(id) + "/rotate", { revision, value });
  }

  bindVaultEntry({ id, revision }: VaultRevision, botId: string): Promise<VaultRevision> {
    return this.request("/v1/vault/entries/" + encodeURIComponent(id) + "/bind", { revision, botId });
  }

  async deleteVaultEntry({ id, revision }: VaultRevision): Promise<void> {
    await this.fetch("/v1/vault/entries/" + encodeURIComponent(id), { method: "DELETE", headers: { "x-vault-revision": revision } });
  }

  listModels(): Promise<BotModelCatalog> {
    return this.request("/v1/models");
  }

  shareBot(id: string, applicationId: string, userId: string): Promise<BotShare> {
    return this.request(`/v1/bots/${encodeURIComponent(id)}/shares`, { applicationId, userId });
  }

  listBotShares(id: string): Promise<BotShare[]> {
    return this.request(`/v1/bots/${encodeURIComponent(id)}/shares`);
  }

  async revokeBotShare(id: string, shareId: string): Promise<void> {
    await this.fetch(`/v1/bots/${encodeURIComponent(id)}/shares/${encodeURIComponent(shareId)}`, { method: "DELETE" });
  }

  async aboutHistory(botId: string) {
    const response = await this.fetch(`/v1/bots/${encodeURIComponent(botId)}/about-history`, { method: "GET" });
    return this.readJson<{ version: number; instructions: string; learnedAbout: string | null }[]>(response);
  }

  async updateBot(botId: string, edit: BotEdit): Promise<Bot> {
    const response = await this.fetch(`/v1/bots/${encodeURIComponent(botId)}`, {
      method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify(edit),
    });
    return await this.readJson<Bot>(response);
  }

  botAvatar(botId: string, groupId?: string): Promise<Response> {
    const bot = encodeURIComponent(botId);
    const path = groupId === undefined ? `/v1/bots/${bot}/avatar` : `/v1/groups/${encodeURIComponent(groupId)}/bots/${bot}/avatar`;
    return this.fetch(path, { method: "GET" });
  }

  async botTimeZone(botId: string): Promise<string | null> {
    return (await this.request<{ timeZone: string | null }>(`/v1/bots/${encodeURIComponent(botId)}/time-zone`)).timeZone;
  }

  async setBotTimeZone(botId: string, timeZone: string | null): Promise<void> {
    await this.fetch(`/v1/bots/${encodeURIComponent(botId)}/time-zone`, timeZone === null ? { method: "DELETE" }
      : { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ timeZone }) });
  }

  async botLocation(botId: string): Promise<SavedLocation | null> {
    return (await this.request<{ location: SavedLocation | null }>(`/v1/bots/${encodeURIComponent(botId)}/location`)).location;
  }

  async setBotLocation(botId: string, location: LocationInput | null): Promise<void> {
    await this.fetch(`/v1/bots/${encodeURIComponent(botId)}/location`, location
      ? { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify(location) }
      : { method: "DELETE" });
  }

  /** Inspect standing grants for owned Bots. Dispatch checks still apply to every call. */
  permissions(): Promise<BotPermissions[]> {
    return this.request("/v1/permissions");
  }

  listBotSkills(botId: string, target: { conversationId: string } | { groupId: string }, signal?: AbortSignal):
    Promise<{ name: string; description: string; revision: string }[]> {
    const query = new URLSearchParams(target);
    return this.request(`/v1/bots/${encodeURIComponent(botId)}/skills?${query}`, undefined, undefined, signal);
  }

  listBotTools(botId: string, signal?: AbortSignal, options?: { includeWorkspace?: boolean }): Promise<BotTool[]> {
    const query = options?.includeWorkspace ? "?includeWorkspace=true" : "";
    return this.request(`/v1/bots/${encodeURIComponent(botId)}/tools${query}`, undefined, undefined, signal);
  }

  async setBotTool(botId: string, name: string, enabled: boolean): Promise<void> {
    await this.fetch(`/v1/bots/${encodeURIComponent(botId)}/tools/${encodeURIComponent(name)}`, {
      method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ enabled }),
    });
  }

  botComputer(botId: string, runId?: string): Promise<BotComputer> {
    return this.request(this.computerPath(botId) + (runId ? `?runId=${encodeURIComponent(runId)}` : ""));
  }

  wakeComputer(botId: string): Promise<BotComputer> {
    return this.request(`${this.computerPath(botId)}/wake`, {});
  }

  updateComputer(botId: string, options: { defer?: boolean } = {}): Promise<BotComputer> {
    return this.request(`${this.computerPath(botId)}/update`, options);
  }

  /** Replace the desktop's additional root CA on next wake. Pass null to remove it. */
  async setComputerTrust(botId: string, pem: string | null): Promise<BotComputer> {
    return this.readJson<BotComputer>(await this.fetch(`${this.computerPath(botId)}/trust`, {
      method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ pem }),
    }));
  }

  eraseComputer(botId: string, computerId: string): Promise<BotComputer> {
    return this.request(`${this.computerPath(botId)}/erase`, { confirm: computerId });
  }

  sleepComputer(botId: string): Promise<BotComputer> {
    return this.request(`${this.computerPath(botId)}/sleep`, {});
  }

  computerFrame(botId: string, signal?: AbortSignal, runId?: string, leaseToken?: string): Promise<Response> {
    return this.fetch(`${this.computerPath(botId)}/frame` + (runId ? `?runId=${encodeURIComponent(runId)}` : ""), {
      signal, headers: leaseToken ? { "x-hyperbot-computer-lease": leaseToken } : undefined,
    });
  }

  computerStream(botId: string, signal?: AbortSignal, runId?: string, leaseToken?: string): Promise<Response> {
    return this.fetch(this.computerPath(botId) + "/stream" + (runId ? "?runId=" + encodeURIComponent(runId) : ""), {
      signal, headers: leaseToken ? { "x-hyperbot-computer-lease": leaseToken } : undefined,
    });
  }

  takeOverComputer(botId: string, target: ComputerTakeoverTarget = {}): Promise<ComputerLease> {
    return this.request(`${this.computerPath(botId)}/lease`, target);
  }

  async sendComputerInput(botId: string, leaseToken: string, input: ComputerInput, signal?: AbortSignal): Promise<void> {
    await this.fetch(`${this.computerPath(botId)}/input`, { method: "POST", signal,
      headers: { "content-type": "application/json", "x-hyperbot-computer-lease": leaseToken }, body: JSON.stringify(input) });
  }

  async returnComputer(botId: string, leaseToken: string): Promise<void> {
    await this.fetch(`${this.computerPath(botId)}/lease`, { method: "DELETE", headers: { "x-hyperbot-computer-lease": leaseToken } });
  }

  private computerPath(botId: string): string {
    return `/v1/bots/${encodeURIComponent(botId)}/computer`;
  }

  listActions(runId?: string, signal?: AbortSignal): Promise<ActionRequest[]> {
    return this.request(`/v1/actions${runId ? `?runId=${encodeURIComponent(runId)}` : ""}`, undefined, undefined, signal);
  }

  private approvalPath(botId: string) {
    return `/v1/bots/${encodeURIComponent(botId)}/approval-rules`;
  }

  approvalSettings(botId: string, actionId?: string): Promise<ApprovalSettings> {
    return this.request(this.approvalPath(botId) + (actionId ? "?actionId=" + encodeURIComponent(actionId) : ""));
  }

  async setOwnerAutoApproval(botId: string, enabled: boolean): Promise<void> {
    await this.fetch(`/v1/bots/${encodeURIComponent(botId)}/owner-auto-approval`, {
      method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ enabled }),
    });
  }

  async setApprovalMode(botId: string, mode: ApprovalSettings["mode"]): Promise<void> {
    await this.fetch(this.approvalPath(botId), {
      method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ mode }),
    });
  }

  saveApprovalRule(botId: string, actionId: string, fingerprint: string, effect: ApprovalRule["effect"]): Promise<ApprovalRule> {
    return this.request(this.approvalPath(botId), { actionId, fingerprint, effect });
  }

  async removeApprovalRule(botId: string, id: string): Promise<void> {
    await this.fetch(this.approvalPath(botId) + "/" + encodeURIComponent(id), { method: "DELETE" });
  }

  actionInbox(): Promise<ActionInboxSnapshot> {
    return this.request("/v1/actions/inbox");
  }

  actionEvents(cursor = 0, signal?: AbortSignal): AsyncGenerator<ActionInboxEvent> {
    return this.stream("/v1/actions/events", cursor, signal);
  }

  resolveAction(id: string, resolution: ActionSubmission, signal?: AbortSignal): Promise<ActionRequest> {
    return this.request(`/v1/actions/${encodeURIComponent(id)}/resolve`, resolution, undefined, signal);
  }

  listArtifacts(runId: string, signal?: AbortSignal): Promise<Artifact[]> {
    return this.request(`/v1/runs/${encodeURIComponent(runId)}/artifacts`, undefined, undefined, signal);
  }

  listInputArtifacts(runId: string): Promise<Artifact[]> {
    return this.request(`/v1/runs/${encodeURIComponent(runId)}/input-artifacts`);
  }

  listResultDeliveries(runId: string): Promise<ResultDelivery[]> {
    return this.request(`/v1/runs/${encodeURIComponent(runId)}/deliveries`);
  }

  retryResultDelivery(runId: string, deliveryId: string): Promise<ResultDelivery> {
    return this.request(`/v1/runs/${encodeURIComponent(runId)}/deliveries/${encodeURIComponent(deliveryId)}/retry`, {});
  }

  async publishArtifact(id: string): Promise<Artifact> {
    const response = await this.fetch(`/v1/artifacts/${encodeURIComponent(id)}/publish`, { method: "POST" });
    return await this.readJson<Artifact>(response);
  }

  downloadArtifact(id: string, signal?: AbortSignal): Promise<Response> {
    return this.fetch(`/v1/artifacts/${encodeURIComponent(id)}/download`, { signal });
  }

  async uploadArtifact(name: string, body: Blob | ArrayBuffer, key: string, groupId?: string): Promise<Artifact> {
    const query = groupId === undefined ? "" : `?groupId=${encodeURIComponent(groupId)}`;
    const response = await this.fetch(`/v1/artifacts/uploads${query}`, { method: "POST", body, headers: {
      "content-type": "application/octet-stream", "idempotency-key": key, "x-hyperbot-file-name": encodeURIComponent(name),
    } });
    return await this.readJson<Artifact>(response);
  }

  /** Fetch a raster image or sandboxed SVG for use as an image source. */
  artifactImage(id: string): Promise<Response> {
    return this.fetch(`/v1/artifacts/${encodeURIComponent(id)}/image`, {});
  }

  previewArtifact(id: string): Promise<ArtifactPreview> {
    return this.request(`/v1/artifacts/${encodeURIComponent(id)}/preview`);
  }

  listSharedArtifacts(): Promise<Artifact[]> {
    return this.request("/v1/artifacts/shared");
  }

  shareArtifact(id: string, applicationId: string, userId: string): Promise<ArtifactShare> {
    return this.request(`/v1/artifacts/${encodeURIComponent(id)}/shares`, { applicationId, userId });
  }

  listArtifactShares(id: string): Promise<ArtifactShare[]> {
    return this.request(`/v1/artifacts/${encodeURIComponent(id)}/shares`);
  }

  async revokeArtifactShare(id: string, shareId: string): Promise<void> {
    await this.fetch(`/v1/artifacts/${encodeURIComponent(id)}/shares/${encodeURIComponent(shareId)}`, { method: "DELETE" });
  }

  async deleteConversation(id: string): Promise<ChatArchive> {
    return this.readJson(await this.fetch(`/v1/conversations/${encodeURIComponent(id)}`, { method: "DELETE" }));
  }

  createConversation(botId: string, key?: string, options: { reuseExisting?: boolean } = {}): Promise<Conversation> {
    return this.request("/v1/conversations", { botId, reuseExisting: options.reuseExisting }, key);
  }

  listConversations(botId: string, options?: { includePreview?: boolean }): Promise<Conversation[]> {
    return this.request(`/v1/conversations?botId=${encodeURIComponent(botId)}${options?.includePreview ? "&includePreview=1" : ""}`);
  }

  createRun(botId: string, input: string, key: string, destination?: string | RunOptions, signal?: AbortSignal): Promise<Run> {
    const options = typeof destination === "string" ? { conversationId: destination } : destination;
    return this.request("/v1/runs", { botId, input, conversationId: options?.conversationId, artifactIds: options?.artifactIds }, key, signal);
  }

  sendMessage(conversationId: string, input: string, key: string): Promise<Run> {
    return this.request(`/v1/conversations/${encodeURIComponent(conversationId)}/messages`, { input }, key);
  }

  conversation(conversationId: string): Promise<ConversationDetails> {
    return this.request(`/v1/conversations/${encodeURIComponent(conversationId)}`);
  }

  searchConversations(query: string, limit = 20): Promise<ConversationSearchHit[]> {
    return this.request(`/v1/conversations/search?q=${encodeURIComponent(query)}&limit=${limit}`);
  }

  conversationMembers(conversationId: string): Promise<ConversationMember[]> {
    return this.request(`/v1/conversations/${encodeURIComponent(conversationId)}/members`);
  }

  conversationChat(conversationId: string, before?: string): Promise<ConversationPage> {
    const query = before ? `?before=${encodeURIComponent(before)}` : "";
    return this.request(`/v1/conversations/${encodeURIComponent(conversationId)}/chat${query}`);
  }

  conversationMessages(conversationId: string, after?: string): Promise<Message[]> {
    const query = after ? `?after=${encodeURIComponent(after)}` : "";
    return this.request(`/v1/conversations/${encodeURIComponent(conversationId)}/messages${query}`);
  }

  controlConversation(conversationId: string, control: "status" | "cancel", key: string, signal?: AbortSignal): Promise<MessageDispatch> {
    return this.postMessage(conversationId, { input: "", control }, key, signal);
  }

  postMessage(conversationId: string, message: MessageInput, key: string, signal?: AbortSignal): Promise<MessageDispatch> {
    return this.request(`/v1/conversations/${encodeURIComponent(conversationId)}/messages?format=dispatch`, message, key, signal);
  }

  messageEvents(conversationId: string, cursor = 0, signal?: AbortSignal): AsyncGenerator<MessageEvent> {
    return this.stream(`/v1/conversations/${encodeURIComponent(conversationId)}/messages/events`, cursor, signal);
  }

  listRuns(conversationId: string): Promise<Run[]> {
    return this.request(`/v1/conversations/${encodeURIComponent(conversationId)}/runs`);
  }

  conversationRunSnapshot(conversationId: string): Promise<ConversationRunSnapshot> {
    return this.request(`/v1/conversations/${encodeURIComponent(conversationId)}/runs?includeEventCursor=1`);
  }

  /** List private specialists for this run. Use their IDs with getRun, events, steerRun and cancelRun. */
  async listSubagents(runId: string) {
    return (await this.runSummary(runId)).subagents ?? [];
  }

  getRun(id: string, signal?: AbortSignal): Promise<Run> {
    return this.request(`/v1/runs/${encodeURIComponent(id)}`, undefined, undefined, signal);
  }

  runs({ before, limit, state, includeEventCursor }: RunQuery = {}): Promise<RunPage> {
    const query = new URLSearchParams();
    if (before !== undefined) query.set("before", before);
    if (limit !== undefined) query.set("limit", String(limit));
    if (state !== undefined) query.set("state", state);
    if (includeEventCursor) query.set("includeEventCursor", "1");
    const suffix = query.size ? `?${query}` : "";
    return this.request(`/v1/runs${suffix}`);
  }

  runSummary(id: string): Promise<RunSummary> {
    return this.request(`/v1/runs/${encodeURIComponent(id)}/summary`);
  }

  runContext(id: string, attempt?: number): Promise<RunContext> {
    const suffix = attempt === undefined ? "" : `?attempt=${encodeURIComponent(String(attempt))}`;
    return this.request(`/v1/runs/${encodeURIComponent(id)}/context${suffix}`);
  }

  usage({ from, to, botId, groupBy, conversationId, series }: UsageQuery = {}): Promise<UsageReport> {
    const query = new URLSearchParams();
    if (from !== undefined) query.set("from", from);
    if (to !== undefined) query.set("to", to);
    if (botId !== undefined) query.set("botId", botId);
    if (conversationId !== undefined) query.set("conversationId", conversationId);
    if (groupBy !== undefined) query.set("groupBy", groupBy);
    if (series !== undefined) query.set("series", series);
    return this.request(`/v1/usage${query.size ? `?${query}` : ""}`);
  }

  runUsage(id: string, attempt?: number): Promise<UsageReport> {
    const query = attempt === undefined ? "" : `?attempt=${encodeURIComponent(String(attempt))}`;
    return this.request(`/v1/runs/${encodeURIComponent(id)}/usage${query}`);
  }

  mcpCalls(afterId = 0): Promise<McpCalls> {
    return this.request(`/v1/mcp/calls?afterId=${encodeURIComponent(String(afterId))}`);
  }

  trajectory({ conversationId, groupId, botId, limit }: TrajectoryQuery = {}): Promise<TrajectoryReport> {
    const query = new URLSearchParams();
    if (conversationId !== undefined) query.set("conversationId", conversationId);
    if (groupId !== undefined) query.set("groupId", groupId);
    if (botId !== undefined) query.set("botId", botId);
    if (limit !== undefined) query.set("limit", String(limit));
    return this.request(`/v1/trajectory${query.size ? `?${query}` : ""}`);
  }

  runTrajectory(id: string, attempt?: number): Promise<TrajectoryRun> {
    const query = attempt === undefined ? "" : `?attempt=${encodeURIComponent(String(attempt))}`;
    return this.request(`/v1/runs/${encodeURIComponent(id)}/trajectory${query}`);
  }

  steerRun(runId: string, text: string, key: string, expectedAttempt?: number, options?: { onlyIfQueued?: boolean }): Promise<RunSteeringReceipt> {
    return this.request(`/v1/runs/${encodeURIComponent(runId)}/steering`, { text, expectedAttempt, onlyIfQueued: options?.onlyIfQueued }, key);
  }

  runSteering(runId: string, attempt?: number): Promise<RunSteeringReceipt[]> {
    const query = attempt === undefined ? "" : `?attempt=${encodeURIComponent(String(attempt))}`;
    return this.request(`/v1/runs/${encodeURIComponent(runId)}/steering${query}`);
  }

  async cancelRun(id: string, expectedAttempt?: number, options?: { onlyIfQueued?: boolean }): Promise<Run> {
    const path = `/v1/runs/${encodeURIComponent(id)}/cancel`;
    if (expectedAttempt !== undefined || options?.onlyIfQueued) return this.request(path, { expectedAttempt, onlyIfQueued: options?.onlyIfQueued });
    const response = await this.fetch(path, { method: "POST" });
    return await this.readJson<Run>(response);
  }

  retryHandoff(runId: string, idempotencyKey: string, expectedAttempt?: number): Promise<Run> {
    return this.request(`/v1/runs/${encodeURIComponent(runId)}/retry-handoff`, { expectedAttempt }, idempotencyKey);
  }

  retryAutomation(runId: string, idempotencyKey: string, expectedAttempt?: number): Promise<Run> {
    return this.request(`/v1/runs/${encodeURIComponent(runId)}/retry-automation`, { expectedAttempt }, idempotencyKey);
  }

  expiredApproval(runId: string): Promise<ExpiredApprovalSummary> {
    return this.request(`/v1/runs/${encodeURIComponent(runId)}/expired-approval`);
  }

  async requestApprovalAgain(runId: string): Promise<Run> {
    const response = await this.fetch(`/v1/runs/${encodeURIComponent(runId)}/request-approval`, { method: "POST" });
    return await this.readJson<Run>(response);
  }

  ownerMemory(): Promise<OwnerMemory> {
    return this.request("/v1/me/memory");
  }

  async updateOwnerMemory(edit: OwnerMemoryEdit): Promise<OwnerMemory> {
    return this.readJson(await this.fetch("/v1/me/memory", {
      method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify(edit),
    }));
  }

  memoryUse(botId: string): Promise<{ enabled: boolean }> {
    return this.request(`/v1/bots/${encodeURIComponent(botId)}/memory-use`);
  }

  async setMemoryUse(botId: string, enabled: boolean): Promise<{ enabled: boolean }> {
    const response = await this.fetch(`/v1/bots/${encodeURIComponent(botId)}/memory-use`, {
      method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ enabled }),
    });
    return await this.readJson<{ enabled: boolean }>(response);
  }

  memoryCapture(botId: string): Promise<MemoryCaptureStatus> {
    return this.request(`/v1/bots/${encodeURIComponent(botId)}/memory-capture`);
  }

  async setMemoryCapture(botId: string, enabled: boolean): Promise<MemoryCaptureStatus> {
    const response = await this.fetch(`/v1/bots/${encodeURIComponent(botId)}/memory-capture`, {
      method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ enabled }),
    });
    return await this.readJson<MemoryCaptureStatus>(response);
  }

  listMemories(botId: string): Promise<Memory[]> {
    return this.request(`/v1/bots/${encodeURIComponent(botId)}/memories`);
  }

  async exportMemories(botId: string): Promise<Memory[]> {
    const notes: Memory[] = [];
    const seen = new Set<string>();
    let cursor: string | null = null;
    do {
      const query: string = cursor ? `?cursor=${encodeURIComponent(cursor)}` : "";
      const page: MemoryExportPage = await this.request(`/v1/bots/${encodeURIComponent(botId)}/memories/export${query}`);
      if (page.next !== null && (!page.next || typeof page.next !== "string" || seen.has(page.next))) {
        throw new HyperbotHttpError(502, "invalid_memory_cursor");
      }
      if (page.next) seen.add(page.next);
      notes.push(...page.notes);
      cursor = page.next;
    } while (cursor);
    return notes;
  }

  importMemories(botId: string, notes: readonly MemoryImportItem[]): Promise<MemoryImportResult> {
    // Transfer only portable fields from ordinary exports. Let the server reject
    // scoped, time-limited or structured notes instead of widening their audience.
    const rows = Array.isArray(notes) ? notes.map((row: MemoryImportItem | Memory) => {
      if (!row || typeof row !== "object" || !("createdFrom" in row)
        || !row.createdFrom || !row.updatedFrom || "expiresAt" in row || "groupId" in row || "fact" in row
        || row.createdFrom.groupId !== undefined || row.createdFrom.fact || row.updatedFrom.fact) return row;
      const { text, tags, pinned, visibility } = row;
      return { text, tags, pinned, visibility };
    }) : notes;
    return this.request(`/v1/bots/${encodeURIComponent(botId)}/memories/import`, { notes: rows });
  }

  addMemory(botId: string, text: string, settings?: MemorySettings & { sourceRunId?: string; groupId?: string; fact?: MemoryFact }): Promise<Memory> {
    return this.request(`/v1/bots/${encodeURIComponent(botId)}/memories`, { ...settings, text });
  }

  addExpiringMemory(botId: string, text: string, expiresAt: string): Promise<Memory> {
    return this.request(`/v1/bots/${encodeURIComponent(botId)}/memories/expiring`, { text, expiresAt });
  }

  async updateMemory(botId: string, memoryId: string, edit: MemoryEdit & { sourceRunId?: string; fact?: MemoryFact }): Promise<Memory> {
    const response = await this.fetch(`/v1/bots/${encodeURIComponent(botId)}/memories/${encodeURIComponent(memoryId)}`, {
      method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify(edit),
    });
    return await this.readJson<Memory>(response);
  }

  memoryHistory(botId: string, memoryId: string): Promise<MemoryRevision[]> {
    return this.request(`/v1/bots/${encodeURIComponent(botId)}/memories/${encodeURIComponent(memoryId)}/history`);
  }

  async deleteMemory(botId: string, memoryId: string, expectedVersion?: number): Promise<void> {
    const query = expectedVersion === undefined ? "" : `?expectedVersion=${encodeURIComponent(expectedVersion)}`;
    await this.fetch(`/v1/bots/${encodeURIComponent(botId)}/memories/${encodeURIComponent(memoryId)}${query}`, { method: "DELETE" });
  }

  runEvents(filter: RunEventFilter = {}, cursor = 0, signal?: AbortSignal): AsyncGenerator<RunEvent> {
    const query = new URLSearchParams();
    if (filter.runId !== undefined) query.set("runId", filter.runId);
    if (filter.conversationId !== undefined) query.set("conversationId", filter.conversationId);
    return this.stream(`/v1/events${query.size ? "?" + query : ""}`, cursor, signal);
  }

  async *events(runId: string, cursor = 0, signal?: AbortSignal, options: { follow?: boolean } = {}): AsyncGenerator<RunEvent> {
    const path = `/v1/runs/${encodeURIComponent(runId)}/events${options.follow ? "?follow=1" : ""}`;
    for await (const event of this.stream<RunEvent>(path, cursor, signal)) {
      if (event.runId !== runId || event.id <= 0) throw new HyperbotHttpError(502, "invalid_response");
      yield event;
    }
  }

  executionEvents(runId: string, cursor = 0, signal?: AbortSignal): AsyncGenerator<ExecutionEvent> {
    return this.stream(`/v1/runs/${encodeURIComponent(runId)}/execution-events`, cursor, signal);
  }

  submitHostExecution(request: HostExecutionRequest, signal?: AbortSignal): Promise<HostExecution> {
    return this.request("/v1/host-executions", request, undefined, signal);
  }

  queueHostExecution(request: HostExecutionRequest, queueId: string, signal?: AbortSignal): Promise<HostExecution> {
    return this.submitHostExecution({ ...request, queueId }, signal);
  }

  withdrawHostExecution(externalId: string, expectedAttempt: number, signal?: AbortSignal): Promise<HostExecution> {
    return this.request(`/v1/host-executions/${encodeURIComponent(externalId)}/withdraw`, { expectedAttempt }, undefined, signal);
  }

  steerHostExecution(externalId: string, text: string, key: string, expectedAttempt?: number, signal?: AbortSignal): Promise<RunSteeringReceipt> {
    return this.request(`/v1/host-executions/${encodeURIComponent(externalId)}/steering`, { text, expectedAttempt }, key, signal);
  }

  hostExecutionSteering(externalId: string, attempt?: number, signal?: AbortSignal): Promise<RunSteeringReceipt[]> {
    const suffix = attempt === undefined ? "" : "?attempt=" + attempt;
    return this.request(`/v1/host-executions/${encodeURIComponent(externalId)}/steering${suffix}`, undefined, undefined, signal);
  }

  getHostExecution(externalId: string, signal?: AbortSignal): Promise<HostExecution> {
    return this.request(`/v1/host-executions/${encodeURIComponent(externalId)}`, undefined, undefined, signal);
  }

  cancelHostExecution(externalId: string, expectedAttempt?: number, signal?: AbortSignal): Promise<HostExecution> {
    return this.request(`/v1/host-executions/${encodeURIComponent(externalId)}/cancel`, { expectedAttempt }, undefined, signal);
  }

  retryHostExecution(externalId: string, expectedAttempt: number, signal?: AbortSignal): Promise<HostExecution> {
    return this.request(`/v1/host-executions/${encodeURIComponent(externalId)}/retry`, { expectedAttempt }, undefined, signal);
  }

  resolveHostTool(externalId: string, callId: string, result: HostToolResolution, signal?: AbortSignal): Promise<HostToolWait> {
    return this.request(`/v1/host-executions/${encodeURIComponent(externalId)}/tools/${encodeURIComponent(callId)}/resolve`, result, undefined, signal);
  }

  claimHostTool(externalId: string, callId: string, claimant: string, signal?: AbortSignal): Promise<HostToolInvocation> {
    return this.request(`/v1/host-executions/${encodeURIComponent(externalId)}/tools/${encodeURIComponent(callId)}/claim`, { claimant }, undefined, signal);
  }

  hostExecutionEvents(externalId: string, cursor = 0, signal?: AbortSignal): AsyncGenerator<ExecutionEvent> {
    return this.stream(`/v1/host-executions/${encodeURIComponent(externalId)}/events`, cursor, signal, 64 * 1024);
  }

  groupEvents(groupId: string, cursor?: number, signal?: AbortSignal): AsyncGenerator<GroupEvent>;
  groupEvents(groupId: string, cursor: number, signal: AbortSignal | undefined, includeMembers: true):
    AsyncGenerator<GroupEvent | GroupMembershipEvent>;
  groupEvents(groupId: string, cursor: number, signal: AbortSignal | undefined, options: { includeMembers?: boolean; includeDeliveries: true }):
    AsyncGenerator<GroupEvent | GroupMembershipEvent | GroupDeliveryEvent>;
  groupEvents(groupId: string, cursor: number, signal: AbortSignal | undefined, options: { includeMembers?: boolean; includeDeliveries?: boolean; includeSettings: true }):
    AsyncGenerator<GroupEvent | GroupMembershipEvent | GroupDeliveryEvent | GroupSettingsEvent>;
  groupEvents(groupId: string, cursor = 0, signal?: AbortSignal,
              options: true | { includeMembers?: boolean; includeDeliveries?: boolean; includeSettings?: boolean } | undefined = undefined):
    AsyncGenerator<GroupEvent | GroupMembershipEvent | GroupDeliveryEvent | GroupSettingsEvent> {
    const query = new URLSearchParams();
    if (options === true || options?.includeMembers) query.set("include", "members");
    if (options !== true && options?.includeSettings) query.set("settings", "1");
    if (options !== true && options?.includeDeliveries) query.set("deliveries", "1");
    return this.stream(`/v1/groups/${encodeURIComponent(groupId)}/events${query.size ? "?" + query : ""}`, cursor, signal);
  }

  conversationEvents(conversationId: string, cursor = 0, signal?: AbortSignal): AsyncGenerator<RunEvent> {
    return this.stream(`/v1/conversations/${encodeURIComponent(conversationId)}/events`, cursor, signal);
  }

  private async *stream<T extends { id: number }>(path: string, cursor: number, signal?: AbortSignal, maxPendingLength?: number): AsyncGenerator<T> {
    const response = await this.fetch(path, {
      headers: { accept: "text/event-stream", "Last-Event-ID": String(cursor) }, signal,
    }, true);
    if (!response.body || response.headers.get("content-type")?.split(";", 1)[0].trim().toLowerCase() !== "text/event-stream") {
      await response.body?.cancel().catch(() => {});
      throw new HyperbotHttpError(502, "invalid_response");
    }
    const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
    let buffer = "";
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) {
          // A proxy may finish a 200 response in the middle of the last event.
          if (buffer.split(/\r?\n/).some(line => line && !line.startsWith(":"))) {
            throw new HyperbotHttpError(502, "incomplete_event");
          }
          return;
        }
        buffer += value;
        for (let boundary = /\r?\n\r?\n/.exec(buffer); boundary; boundary = /\r?\n\r?\n/.exec(buffer)) {
          const data = buffer.slice(0, boundary.index).split(/\r?\n/)
            .filter(line => line.startsWith("data:")).map(line => line.slice(5).replace(/^ /, "")).join("\n");
          buffer = buffer.slice(boundary.index + boundary[0].length);
          if (data) {
            let event: T;
            try { event = JSON.parse(data) as T; }
            catch { throw new HyperbotHttpError(502, "invalid_response"); }
            if (!Number.isSafeInteger(event?.id)) throw new HyperbotHttpError(502, "invalid_response");
            yield event;
          }
        }
        if (maxPendingLength !== undefined && buffer.length > maxPendingLength) throw new HyperbotHttpError(502, "invalid_response");
      }
    } finally {
      await reader.cancel().catch(() => {});
      reader.releaseLock();
    }
  }

  async waitForRun(runId: string, onEvent?: (event: RunEvent) => void, signal?: AbortSignal, cursor = 0): Promise<Run> {
    if (!Number.isSafeInteger(cursor) || cursor < 0) throw new RangeError("Invalid run event cursor");
    let retries = 0;
    let terminal: Run | undefined;
    while (true) {
      signal?.throwIfAborted();
      let deliveringEvent = false;
      try {
        for await (const event of this.events(runId, cursor, signal)) {
          if (event.id <= cursor) continue;
          cursor = event.id;
          retries = 0;
          deliveringEvent = true;
          onEvent?.(event);
          deliveringEvent = false;
        }
        if (terminal) return terminal;
        const run = await this.request<Run>(`/v1/runs/${encodeURIComponent(runId)}`, undefined, undefined, signal);
        if (run.id !== runId) throw new HyperbotHttpError(502, "invalid_response");
        // Drain the stream again in case the terminal commit followed the first stream's close.
        if (isTerminal(run.state)) terminal = run;
        retries = 0;
      } catch (error) {
        if (deliveringEvent) throw error;
        signal?.throwIfAborted();
        const retryable = error instanceof TypeError || (error instanceof HyperbotHttpError
          && [502, 503, 504].includes(error.status)
          && error.code !== "capability_unavailable" && error.code !== "invalid_response");
        if (!retryable || retries >= reconnectDelays.length) throw error;
        await waitToReconnect(reconnectDelays[retries++], signal);
      }
    }
  }

  private async request<T>(path: string, data?: object, key?: string, signal?: AbortSignal): Promise<T> {
    const headers = new Headers();
    if (data) headers.set("content-type", "application/json");
    if (key !== undefined) headers.set("idempotency-key", key);
    const response = await this.fetch(path, {
      method: data ? "POST" : "GET", headers, body: data ? JSON.stringify(data) : undefined, signal,
    });
    return this.readJson<T>(response, signal);
  }

  private async readJson<T>(response: Response, signal?: AbortSignal): Promise<T> {
    let result: unknown;
    try { result = await response.json(); }
    catch (error) {
      signal?.throwIfAborted();
      if (!(error instanceof SyntaxError)) throw error;
    }
    if (!result || typeof result !== "object") throw new HyperbotHttpError(502, "invalid_response");
    return result as T;
  }

  private async fetch(path: string, init: RequestInit, stream = false): Promise<Response> {
    const headers = new Headers(init.headers);
    if (this.token) headers.set("authorization", `Bearer ${this.token}`);
    if (this.origin) headers.set("origin", this.origin);
    const timeout = this.requestTimeoutMs;
    const connection = stream && timeout !== undefined ? new AbortController() : undefined;
    const timer = connection && setTimeout(() => connection.abort(new DOMException("Hyperbot connection timed out", "TimeoutError")), timeout);
    timer?.unref?.();
    const deadline = connection?.signal ?? (timeout !== undefined ? AbortSignal.timeout(timeout) : undefined);
    const signal = deadline && init.signal ? AbortSignal.any([deadline, init.signal]) : deadline ?? init.signal;
    try {
      const response = await (this.fetcher ?? fetch)(new URL(path.replace(/^\//, ""), this.baseUrl), { ...init, headers, signal, redirect: "error" });
      if (!response.ok) {
        const body = await response.json().catch(() => null) as { error?: unknown; feature?: unknown } | null;
        signal?.throwIfAborted();
        const code = typeof body?.error === "string" && /^[a-z][a-z0-9_]{0,95}$/.test(body.error) ? body.error : "request_failed";
        const feature = typeof body?.feature === "string" && /^[a-z][a-z0-9-]{0,95}$/.test(body.feature) ? body.feature : undefined;
        throw new HyperbotHttpError(response.status, code, feature);
      }
      return response;
    } finally {
      clearTimeout(timer);
    }
  }
}
