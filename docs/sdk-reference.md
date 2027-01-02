# TypeScript SDK method reference

These public signatures are generated from the built SDK declarations and preserve overloads, optional arguments and return types. Call static methods on the class. See the [SDK guide](sdk-guide.md) for authentication and usage, and the [contracts](../packages/contracts/src/index.ts) for returned objects and event fields.

## Client construction

```ts
constructor(baseUrl: string, token: string, options?: { origin?: string; fetch?: typeof fetch; requestTimeoutMs?: number; });
capabilities(): Promise<{ apiVersion: number; execution: string; features: string[]; botTools?: string[]; localHarnesses?: LocalHarness[]; }>;
checkLocalHarness(id: string, kind: LocalHarnessCheck["kind"], signal?: AbortSignal): Promise<LocalHarnessCheck>;
health(): Promise<HyperbotHealth>;
currentUser(signal?: AbortSignal): Promise<LocalUser>;
```

## Workspace, members and application credentials

```ts
currentWorkspace(): Promise<WorkspaceProfile>;
createWorkspace(name: string): Promise<Workspace>;
listWorkspaces(): Promise<Workspace[]>;
listWorkspaceMembers(): Promise<WorkspaceMember[]>;
listWorkspaceApplications(): Promise<ApplicationRegistration[]>;
inviteWorkspaceMember(name: string, applicationId: string, options?: { role?: WorkspaceRole; workspaceId?: string; }): Promise<IssuedWorkspaceInvitation>;
listWorkspaceInvitations(): Promise<WorkspaceInvitation[]>;
revokeWorkspaceInvitation(id: string): Promise<void>;
removeWorkspaceMember(id: string): Promise<void>;
static acceptWorkspaceInvitation(baseUrl: string, token: string, options?: { origin?: string; }): Promise<AcceptedWorkspaceInvitation>;
createUser(name: string, workspaceId?: string): Promise<LocalUser>;
createServicePrincipal(name: string, operatorId?: string, workspaceId?: string): Promise<ServicePrincipal>;
setServiceOperator(id: string, operatorId: string | null): Promise<ServicePrincipal>;
createApplication(name: string, scopes: AppScope[], options?: { allowedOrigins?: string[]; workspaceId?: string; }): Promise<ApplicationRegistration>;
listApplications(): Promise<ApplicationRegistration[]>;
setApplicationOrigins(appId: string, allowedOrigins: string[]): Promise<ApplicationRegistration>;
listAppCredentials(appId: string): Promise<ApplicationCredential[]>;
createAppCredential(appId: string, userId: string, label?: string): Promise<IssuedApplicationCredential>;
issueAppCredential(appId: string, userId: string): Promise<string>;
revokeAppCredential(appId: string, credentialId: string): Promise<void>;
disableApplication(appId: string): Promise<void>;
```

## Connected accounts, tool grants and triggers

```ts
connectorToolkits({ fresh }?: { fresh?: boolean; }): Promise<ConnectorToolkit[]>;
listConnections(): Promise<AppConnection[]>;
connectionLinkStatus(id: string): Promise<ConnectionLinkStatus>;
cancelConnectionLink(id: string): Promise<void>;
connectToolkit(toolkit: string): Promise<ConnectionLink>;
revokeConnection(id: string): Promise<void>;
listConnectionGrants(id: string): Promise<ConnectionGrant[]>;
listConnectionTools(id: string): Promise<string[]>;
grantConnection(id: string, spec: ConnectionGrantSpec): Promise<ConnectionGrant>;
removeConnectionGrant(id: string, grantId: string): Promise<void>;
listConnectorTriggers(options?: { includeLatest?: boolean; }): Promise<ConnectorTrigger[]>;
connectorTriggerHistory(id: string): Promise<AutomationDelivery[]>;
```

## Automations, webhooks and schedules

```ts
automationDestinations(botId: string): Promise<AutomationDestinations>;
createAutomation(source: "schedule", spec: ScheduleSpec, key?: string): Promise<Schedule>;
createAutomation(source: "webhook", spec: WebhookSpec, key: string): Promise<WebhookCreation>;
createAutomation(source: "composio", spec: ConnectorTriggerSpec, key: string): Promise<ConnectorTrigger>;
createAutomation<Source extends AutomationSource>(source: Source, spec: AutomationSpecs[Source]): Promise<AutomationRegistrations[Source]>;
createConnectorTrigger(spec: ConnectorTriggerSpec, key?: string): Promise<ConnectorTrigger>;
disableConnectorTrigger(id: string): Promise<void>;
createWebhook(spec: WebhookSpec): Promise<WebhookRegistration>;
createWebhook(spec: WebhookSpec, key: string | undefined): Promise<WebhookCreation>;
listWebhooks(options?: { includeLatest?: boolean; }): Promise<WebhookRule[]>;
webhookHistory(id: string): Promise<AutomationDelivery[]>;
disableWebhook(id: string): Promise<void>;
rotateWebhookSecret(id: string, rotation?: WebhookRotation): Promise<string>;
createSchedule(spec: ScheduleSpec, key?: string): Promise<Schedule>;
listSchedules(options?: { includeLatest?: boolean; }): Promise<Schedule[]>;
updateSchedule(id: string, edit: ScheduleEdit, key?: string): Promise<Schedule>;
deleteSchedule(id: string, key?: string): Promise<void>;
setScheduleEnabled(id: string, enabled: boolean): Promise<Schedule>;
testScheduleCheck(id: string, reads: string[]): Promise<{ wake: boolean; summary: string; }>;
setScheduleCheck(id: string, reads: string[] | null, approved: true): Promise<Schedule>;
scheduleHistory(id: string): Promise<ScheduleOccurrence[]>;
runScheduleNow(id: string, key: string): Promise<ScheduleOccurrence>;
```

## Groups, members and handoff

```ts
listGroups(options?: { botId?: string; }): Promise<Group[]>;
createAutomaticTeam(name: string, homeBotId: string, key: string): Promise<Group>;
createGroup(name: string): Promise<Group>;
groupSettings(id: string): Promise<GroupSettings>;
updateGroupSettings(id: string, edit: GroupSettingsEdit): Promise<GroupSettings>;
deleteGroup(id: string): Promise<ChatArchive>;
listGroupMembers(groupId: string): Promise<GroupMember[]>;
addGroupMember(groupId: string, kind: MemberKind, memberId: string): Promise<void>;
removeGroupMember(groupId: string, kind: MemberKind, memberId: string): Promise<void>;
listGroupDecisions(groupId: string): Promise<Memory[]>;
deleteGroupDecision(groupId: string, decisionId: string, expectedVersion: number): Promise<void>;
listGroupMessages(groupId: string, after?: string): Promise<GroupMessage[]>;
groupRunContext(groupId: string, runId: string): Promise<GroupRunContext>;
groupChat(groupId: string, before?: string, options?: { includePendingDeliveries?: boolean; }): Promise<GroupChatPage>;
listBotArtifacts(botId: string): Promise<Artifact[]>;
listGroupArtifacts(groupId: string): Promise<Artifact[]>;
postGroupMessage(groupId: string, message: GroupMessageInput, key: string): Promise<GroupDispatch>;
```

## Bot configuration, models and tools

```ts
listBots(): Promise<Bot[]>;
deleteBot(id: string): Promise<ChatArchive>;
createBot(name: string, instructions?: string, { idempotencyKey, ...options }?: BotCreateOptions): Promise<Bot>;
getBot(botId: string): Promise<Bot>;
listVaultEntries(): Promise<VaultMetadata[]>;
createVaultEntry(entry: VaultInput): Promise<VaultRevision>;
rotateVaultEntry({ id, revision }: VaultRevision, value: string): Promise<VaultRevision>;
bindVaultEntry({ id, revision }: VaultRevision, botId: string): Promise<VaultRevision>;
deleteVaultEntry({ id, revision }: VaultRevision): Promise<void>;
listModels(): Promise<BotModelCatalog>;
shareBot(id: string, applicationId: string, userId: string): Promise<BotShare>;
listBotShares(id: string): Promise<BotShare[]>;
revokeBotShare(id: string, shareId: string): Promise<void>;
aboutHistory(botId: string): Promise<{ version: number; instructions: string; learnedAbout: string | null; }[]>;
updateBot(botId: string, edit: BotEdit): Promise<Bot>;
botAvatar(botId: string, groupId?: string): Promise<Response>;
botTimeZone(botId: string): Promise<string | null>;
setBotTimeZone(botId: string, timeZone: string | null): Promise<void>;
botLocation(botId: string): Promise<SavedLocation | null>;
setBotLocation(botId: string, location: LocationInput | null): Promise<void>;
permissions(): Promise<BotPermissions[]>;
listBotSkills(botId: string, target: { conversationId: string; } | { groupId: string; }, signal?: AbortSignal): Promise<{ name: string; description: string; revision: string; }[]>;
listBotTools(botId: string, signal?: AbortSignal, options?: { includeWorkspace?: boolean; }): Promise<BotTool[]>;
setBotTool(botId: string, name: string, enabled: boolean): Promise<void>;
```

## Bot computers and takeover

```ts
botComputer(botId: string, runId?: string): Promise<BotComputer>;
wakeComputer(botId: string): Promise<BotComputer>;
updateComputer(botId: string, options?: { defer?: boolean; }): Promise<BotComputer>;
setComputerTrust(botId: string, pem: string | null): Promise<BotComputer>;
eraseComputer(botId: string, computerId: string): Promise<BotComputer>;
sleepComputer(botId: string): Promise<BotComputer>;
computerFrame(botId: string, signal?: AbortSignal, runId?: string, leaseToken?: string): Promise<Response>;
computerStream(botId: string, signal?: AbortSignal, runId?: string, leaseToken?: string): Promise<Response>;
takeOverComputer(botId: string, target?: ComputerTakeoverTarget): Promise<ComputerLease>;
sendComputerInput(botId: string, leaseToken: string, input: ComputerInput, signal?: AbortSignal): Promise<void>;
returnComputer(botId: string, leaseToken: string): Promise<void>;
```

## Approvals and clarifications

```ts
listActions(runId?: string, signal?: AbortSignal): Promise<ActionRequest[]>;
approvalSettings(botId: string, actionId?: string): Promise<ApprovalSettings>;
setOwnerAutoApproval(botId: string, enabled: boolean): Promise<void>;
setApprovalMode(botId: string, mode: ApprovalSettings["mode"]): Promise<void>;
saveApprovalRule(botId: string, actionId: string, fingerprint: string, effect: ApprovalRule["effect"]): Promise<ApprovalRule>;
removeApprovalRule(botId: string, id: string): Promise<void>;
actionInbox(): Promise<ActionInboxSnapshot>;
actionEvents(cursor?: number, signal?: AbortSignal): AsyncGenerator<ActionInboxEvent>;
resolveAction(id: string, resolution: ActionSubmission, signal?: AbortSignal): Promise<ActionRequest>;
```

## Attachments, artifacts and delivery

```ts
listArtifacts(runId: string, signal?: AbortSignal): Promise<Artifact[]>;
listInputArtifacts(runId: string): Promise<Artifact[]>;
listResultDeliveries(runId: string): Promise<ResultDelivery[]>;
retryResultDelivery(runId: string, deliveryId: string): Promise<ResultDelivery>;
publishArtifact(id: string): Promise<Artifact>;
downloadArtifact(id: string, signal?: AbortSignal): Promise<Response>;
uploadArtifact(name: string, body: Blob | ArrayBuffer, key: string, groupId?: string): Promise<Artifact>;
artifactImage(id: string): Promise<Response>;
previewArtifact(id: string): Promise<ArtifactPreview>;
listSharedArtifacts(): Promise<Artifact[]>;
shareArtifact(id: string, applicationId: string, userId: string): Promise<ArtifactShare>;
listArtifactShares(id: string): Promise<ArtifactShare[]>;
revokeArtifactShare(id: string, shareId: string): Promise<void>;
deleteConversation(id: string): Promise<ChatArchive>;
```

## Conversations and messages

```ts
createConversation(botId: string, key?: string, options?: { reuseExisting?: boolean; }): Promise<Conversation>;
listConversations(botId: string, options?: { includePreview?: boolean; }): Promise<Conversation[]>;
createRun(botId: string, input: string, key: string, destination?: string | RunOptions, signal?: AbortSignal): Promise<Run>;
sendMessage(conversationId: string, input: string, key: string): Promise<Run>;
conversation(conversationId: string): Promise<ConversationDetails>;
searchConversations(query: string, limit?: number): Promise<ConversationSearchHit[]>;
conversationMembers(conversationId: string): Promise<ConversationMember[]>;
conversationChat(conversationId: string, before?: string): Promise<ConversationPage>;
conversationMessages(conversationId: string, after?: string): Promise<Message[]>;
controlConversation(conversationId: string, control: "status" | "cancel", key: string, signal?: AbortSignal): Promise<MessageDispatch>;
postMessage(conversationId: string, message: MessageInput, key: string, signal?: AbortSignal): Promise<MessageDispatch>;
messageEvents(conversationId: string, cursor?: number, signal?: AbortSignal): AsyncGenerator<MessageEvent>;
listRuns(conversationId: string): Promise<Run[]>;
conversationRunSnapshot(conversationId: string): Promise<ConversationRunSnapshot>;
listSubagents(runId: string): Promise<import("@hyperbot/contracts").Subagent[]>;
```

## Run state, context, usage and steering

```ts
getRun(id: string, signal?: AbortSignal): Promise<Run>;
runs({ before, limit, state, includeEventCursor }?: RunQuery): Promise<RunPage>;
runSummary(id: string): Promise<RunSummary>;
runContext(id: string, attempt?: number): Promise<RunContext>;
usage({ from, to, botId, groupBy, conversationId, series }?: UsageQuery): Promise<UsageReport>;
runUsage(id: string, attempt?: number): Promise<UsageReport>;
mcpCalls(afterId?: number): Promise<McpCalls>;
trajectory({ conversationId, groupId, botId, limit }?: TrajectoryQuery): Promise<TrajectoryReport>;
runTrajectory(id: string, attempt?: number): Promise<TrajectoryRun>;
steerRun(runId: string, text: string, key: string, expectedAttempt?: number, options?: { onlyIfQueued?: boolean; }): Promise<RunSteeringReceipt>;
runSteering(runId: string, attempt?: number): Promise<RunSteeringReceipt[]>;
cancelRun(id: string, expectedAttempt?: number, options?: { onlyIfQueued?: boolean; }): Promise<Run>;
retryHandoff(runId: string, idempotencyKey: string, expectedAttempt?: number): Promise<Run>;
retryAutomation(runId: string, idempotencyKey: string, expectedAttempt?: number): Promise<Run>;
expiredApproval(runId: string): Promise<ExpiredApprovalSummary>;
requestApprovalAgain(runId: string): Promise<Run>;
```

## Bot memory

```ts
ownerMemory(): Promise<OwnerMemory>;
updateOwnerMemory(edit: OwnerMemoryEdit): Promise<OwnerMemory>;
memoryUse(botId: string): Promise<{ enabled: boolean; }>;
setMemoryUse(botId: string, enabled: boolean): Promise<{ enabled: boolean; }>;
memoryCapture(botId: string): Promise<MemoryCaptureStatus>;
setMemoryCapture(botId: string, enabled: boolean): Promise<MemoryCaptureStatus>;
listMemories(botId: string): Promise<Memory[]>;
exportMemories(botId: string): Promise<Memory[]>;
importMemories(botId: string, notes: readonly MemoryImportItem[]): Promise<MemoryImportResult>;
addMemory(botId: string, text: string, settings?: MemorySettings & { sourceRunId?: string; groupId?: string; fact?: MemoryFact; }): Promise<Memory>;
addExpiringMemory(botId: string, text: string, expiresAt: string): Promise<Memory>;
updateMemory(botId: string, memoryId: string, edit: MemoryEdit & { sourceRunId?: string; fact?: MemoryFact; }): Promise<Memory>;
memoryHistory(botId: string, memoryId: string): Promise<MemoryRevision[]>;
deleteMemory(botId: string, memoryId: string, expectedVersion?: number): Promise<void>;
```

## Run events

```ts
runEvents(filter?: RunEventFilter, cursor?: number, signal?: AbortSignal): AsyncGenerator<RunEvent>;
events(runId: string, cursor?: number, signal?: AbortSignal, options?: { follow?: boolean; }): AsyncGenerator<RunEvent>;
executionEvents(runId: string, cursor?: number, signal?: AbortSignal): AsyncGenerator<ExecutionEvent>;
```

## Host-managed execution

```ts
submitHostExecution(request: HostExecutionRequest, signal?: AbortSignal): Promise<HostExecution>;
queueHostExecution(request: HostExecutionRequest, queueId: string, signal?: AbortSignal): Promise<HostExecution>;
withdrawHostExecution(externalId: string, expectedAttempt: number, signal?: AbortSignal): Promise<HostExecution>;
steerHostExecution(externalId: string, text: string, key: string, expectedAttempt?: number, signal?: AbortSignal): Promise<RunSteeringReceipt>;
hostExecutionSteering(externalId: string, attempt?: number, signal?: AbortSignal): Promise<RunSteeringReceipt[]>;
getHostExecution(externalId: string, signal?: AbortSignal): Promise<HostExecution>;
cancelHostExecution(externalId: string, expectedAttempt?: number, signal?: AbortSignal): Promise<HostExecution>;
retryHostExecution(externalId: string, expectedAttempt: number, signal?: AbortSignal): Promise<HostExecution>;
resolveHostTool(externalId: string, callId: string, result: HostToolResolution, signal?: AbortSignal): Promise<HostToolWait>;
claimHostTool(externalId: string, callId: string, claimant: string, signal?: AbortSignal): Promise<HostToolInvocation>;
hostExecutionEvents(externalId: string, cursor?: number, signal?: AbortSignal): AsyncGenerator<ExecutionEvent>;
```

## Group and conversation events and completion

```ts
groupEvents(groupId: string, cursor?: number, signal?: AbortSignal): AsyncGenerator<GroupEvent>;
groupEvents(groupId: string, cursor: number, signal: AbortSignal | undefined, includeMembers: true): AsyncGenerator<GroupEvent | GroupMembershipEvent>;
groupEvents(groupId: string, cursor: number, signal: AbortSignal | undefined, options: { includeMembers?: boolean; includeDeliveries: true; }): AsyncGenerator<GroupEvent | GroupMembershipEvent | GroupDeliveryEvent>;
groupEvents(groupId: string, cursor: number, signal: AbortSignal | undefined, options: { includeMembers?: boolean; includeDeliveries?: boolean; includeSettings: true; }): AsyncGenerator<GroupEvent | GroupMembershipEvent | GroupDeliveryEvent | GroupSettingsEvent>;
conversationEvents(conversationId: string, cursor?: number, signal?: AbortSignal): AsyncGenerator<RunEvent>;
waitForRun(runId: string, onEvent?: (event: RunEvent) => void, signal?: AbortSignal, cursor?: number): Promise<Run>;
```
