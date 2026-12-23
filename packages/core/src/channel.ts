import { pluginCollection } from "@hyperbot/runtime";

/** Operator-provisioned scope. User-owned inboxes have independent receive and impersonation grants. */
export interface ChannelPairing {
  id: string;
  peer: string;
  userId: string;
  botId: string;
  conversationId: string;
  receive: boolean;
  sendAsUser: boolean;
}

export interface ChannelAdapter {
  readonly id: string;
  receive(request: Request): Promise<"accepted" | "duplicate" | "rejected">;
  /** Resume outstanding replies, artifacts and action prompts from durable receipts. */
  flush(): Promise<void>;
  revoke(pairingId: string): void;
}

export const channelAdapters = pluginCollection<ChannelAdapter>("messaging-channels");
