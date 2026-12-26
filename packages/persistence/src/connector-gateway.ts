import type { ConnectorToolkit, ToolDefinition } from "@hyperbot/contracts";
import type { ConnectorTransport, ScopedToolProvider, ToolScope } from "@hyperbot/core";
import { pluginService } from "@hyperbot/runtime";
import type { AccountRecord } from "./connections.js";

export interface ConnectorToolkitPolicy extends Pick<ConnectorToolkit, "authMode" | "keyUrl" | "authStatus"> {
  authConfigId?: string;
  tools: Record<string, "read" | "write">;
  triggers: string[];
}
export type ConnectorPolicy = ReadonlyMap<string, ConnectorToolkitPolicy>;
export function isLocalConnectorAuth(id: string) {
  return id === publicConnectorAuthConfigId || /^local:github:[a-f0-9]{64}$/.test(id);
}
export const publicConnectorAuthConfigId = "hyperbot-public-toolkit";

/** Account linking and scoped tools exposed by a profile's connector gateway. */
export interface ConnectorGateway extends ScopedToolProvider {
  configuredFor?(userId: string): boolean;
  transportFor?(userId: string): ConnectorTransport;
  readonly configured?: boolean;
  localAccountLabel?(toolkit: string, userId: string): string | undefined;
  readonly deviceLogin?: {
    authConfigId: string;
    begin(userId: string, remoteId: string, signal: AbortSignal, identify?: (login: string) => void): Promise<{
      deviceCode: string; url: string; result: Promise<string>;
    }>;
  };
  readonly transport: ConnectorTransport;
  readonly policy: ConnectorPolicy;
  readonly publicUrl: URL;
  readonly webhookSecret?: string;
  readonly triggerUpsertBinding: string | null;
  toolkits(options?: { fresh?: boolean; userId?: string }): ConnectorToolkit[] | Promise<ConnectorToolkit[]>;
  automaticAccount?(toolkit: string, active: { toolkit: string; id: string }[]): string | undefined;
  readTools?(toolkit: string, userId?: string): string[];
  toolkitTools?(account: AccountRecord): Promise<string[]>;
  resolveToolkitAuth?(toolkit: string, userId?: string): Promise<string | undefined>;
  acceptsToolkitAuth?(toolkit: string, authConfigId: string, userId?: string): boolean;
  canRequestConnector?(scope: ToolScope): boolean;
  canSearchGmail?(scope: ToolScope): boolean;
  searchGmail?(account: AccountRecord, query: string, signal: AbortSignal,
               stillAuthorized: () => boolean): Promise<string>;
  toolDefinition(account: AccountRecord, slug: string, fixed: Record<string, string>): Promise<ToolDefinition | undefined>;
}

export const connectorServices = Object.freeze({ gateway: pluginService<ConnectorGateway | null>("connector-gateway") });
