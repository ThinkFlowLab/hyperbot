import { createHash } from "node:crypto";
import type { ToolDefinition } from "@hyperbot/contracts";
import type { ToolScope } from "@hyperbot/core";
import type { ToolOffer, ToolRegistry } from "./tools.js";

// This switch opts the local CLI into the existing account/group policy.
// It is never a callable tool and never grants a connection by itself.
export const connections: ToolDefinition = {
  name: "harness_connectors", version: "1", effect: "read",
  description: "Use connected apps and granted MCP tools. Groups only receive explicitly shared reads. Writes require approval.",
  parameters: { type: "object", properties: {}, additionalProperties: false },
};
// Keep general-purpose tools in the CLI. Chat can additionally suspend the
// turn for an answer from the authenticated user.
function clarification(tool: ToolDefinition) {
  return tool.name === "ask_user" && tool.effect === "user_input";
}

export function supportsTools(id: string) {
  return ["codex", "claude", "pi"].includes(id);
}

export function harnessDefinitions(id: string, registry: ToolRegistry) {
  return supportsTools(id) ? [connections, ...registry.definitions().filter(clarification)] : [];
}

export function harnessOffers(registry: ToolRegistry, scope: ToolScope, enabled: Set<string>) {
  if (!enabled.size) return [];
  const offers: ToolOffer[] = [], pages: ToolOffer[] = [];
  for (const offer of registry.available(scope, enabled)) {
    const { name, effect } = offer.definition;
    if (offer.kind === "local") {
      if (clarification(offer.definition)) offers.push(offer);
    } else if (offer.provider === registry.connector || offer.provider.harnessMcp) {
      if (enabled.has(connections.name) && (effect === "read" || (effect === "write" && !scope.groupId))) offers.push(offer);
    } else if (name === "read_tool_result") pages.push(offer);
  }
  return offers.some(t => t.kind === "scoped") ? offers.concat(pages) : offers;
}

export function toolRevision(offers: ToolOffer[]) {
  return createHash("sha256").update(JSON.stringify(offers.map(({ definition, binding }) => [definition, binding]))).digest("hex");
}

export interface HarnessTools {
  definitions: ToolDefinition[];
  call(name: string, args: Record<string, unknown>, signal: AbortSignal): Promise<{ ok: boolean; content: string }>;
}
