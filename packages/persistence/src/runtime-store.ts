import type { ArtifactStore, AuthorizationPolicy, GroupTeamPlanner, HandoffPolicy, MemoryStore, MessageRouter, ModelUsagePolicy,
  ResultPublisher, HostExecutionProfile } from "@hyperbot/core";
import type { EventTransport } from "@hyperbot/events";
import type { StorageSelection } from "./data-storage.js";
import type { FeatureSwitches } from "./features.js";
import type { Store } from "./store.js";

type StorePorts = Pick<Store, "access" | "workspaces" | "conversations" | "groups" | "webhooks" | "schedules" |
  "tools" | "actions" | "approvalRules" | "connections" | "connectorTriggers" | "features" | "eventUpdates">;
type TeamStorage = Pick<Store, "groupSettings" | "updateGroupSettings" | "createAutomaticTeam" | "automaticTeam" | "privateBotSender" | "activePrivateGrant" | "canCreatePrivatePeer" | "privateBotTargets" | "privateCaptureStatus" | "privateBotReply" | "joinPrivateReply" | "activePrivateAssignments" | "hasAmendedPrivateDelivery" | "amendPrivateAssignment" | "sendPrivateBotMessage">;
type ArchiveStorage = Pick<Store, "canArchiveChat" | "archiveChat" | "canDisbandGroup" | "disbandGroup">;
type ExecutionEventStorage = Pick<Store, "canReadExecutionEvents" | "executionEventPage">;
type HostExecutionStorage = Pick<Store, "canSubmitHostExecution" | "enqueueHostExecution" | "getHostExecution" | "retryHostExecution"
  | "steerHostExecution" | "hostExecutionSteering" | "hostExecutionRequest" | "hostModelConnection" | "hostSubmittedTools" | "parkHostTool" | "claimedHostToolScope" | "claimHostTool" | "resolveHostTool">;

/** Public state operations and transaction semantics shared by runtime storage providers. */
export type RuntimeStore = Omit<Store, "eraseSettledHostExecution" | keyof StorePorts | keyof TeamStorage | "harnessRoom" | "canOmitGroupTools" | "invitationTargets" | "completeInvitation" | "replyOptions" | "authorizedConversationUploads" | "answerChatQuestion" | keyof ArchiveStorage | keyof ExecutionEventStorage | keyof HostExecutionStorage>
  & Partial<Pick<Store, "harnessRoom" | "canOmitGroupTools" | "invitationTargets" | "completeInvitation" | "replyOptions" | "authorizedConversationUploads" | "answerChatQuestion"> & TeamStorage & ArchiveStorage & ExecutionEventStorage & HostExecutionStorage> & {
  readonly [Port in keyof StorePorts]: Pick<StorePorts[Port], keyof StorePorts[Port]>;
};

export interface RuntimeStorePolicies {
  scopedGroupMemory?: boolean;
  /** Exact registered application allowed to consult existing Bots of the same human. */
  privateBotMessagingAppId?: string;
  authorization?: AuthorizationPolicy;
  messageRouter?: MessageRouter;
  teamPlanner?: GroupTeamPlanner;
  handoffPolicy?: HandoffPolicy;
  usagePolicy?: ModelUsagePolicy;
  eventTransport?: EventTransport;
  hostExecutions?: readonly HostExecutionProfile[];
}

export interface RuntimeStorageOptions {
  path: string;
  features: FeatureSwitches;
  publisher?: ResultPublisher;
  policies: RuntimeStorePolicies;
  adapters: StorageSelection;
}

export interface RuntimeStorage {
  store: RuntimeStore;
  artifacts?: ArtifactStore;
  memories?: MemoryStore;
  close(): void | Promise<void>;
}

export type RuntimeStoreFactory = (options: RuntimeStorageOptions) => RuntimeStorage | Promise<RuntimeStorage>;
