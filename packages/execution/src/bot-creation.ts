import { proposeBotTool, type ToolDefinition } from "@hyperbot/contracts";
import type { BoundTool, ScopedToolProvider, ToolContext, ToolResult, ToolScope } from "@hyperbot/core";
import type { RuntimeStore } from "@hyperbot/persistence";

const proposeBotDefinition: ToolDefinition = {
  name: proposeBotTool,
  version: "1",
  effect: "user_input",
  discovery: "eager",
  description: "Propose creating a new Bot for the owner to review, edit and confirm in private chat. Suspend this run until the owner creates the Bot or declines. Use this when the owner asks to create a new Bot instead of outputting a manual copy-paste template.",
  parameters: {
    type: "object",
    properties: {
      name: { type: "string", minLength: 1, maxLength: 100, description: "Display name for the new Bot (1–100 characters)." },
      instructions: { type: "string", maxLength: 4000, description: "Optional system prompt / instructions for the new Bot (up to 4000 characters). Omit or leave blank for default instructions." },
      enabledTools: {
        type: "array",
        items: { type: "string", minLength: 1, maxLength: 100 },
        uniqueItems: true,
        maxItems: 50,
        description: "Optional built-in tool names to enable for the new Bot (for example ask_user, save_text_artifact, get_utc_time). Omit to use the creation form’s default selection. Pass an empty list to propose no tools.",
      },
      personalCapture: {
        type: "boolean",
        description: "Optional setting for whether this Bot may learn personal preferences while private.",
      },
    },
    required: ["name"],
    additionalProperties: false,
  },
};

export function canProposeBot(store: RuntimeStore, scope?: ToolScope): boolean {
  return !!scope
    && store.features.enabled("bot-creation")
    && scope.groupId === null
    && !!scope.conversationId
    && !scope.triggerSource
    && !scope.hostExecution
    && !store.isTeamDraft(scope.runId)
    && !store.specialist(scope.runId)
    && store.access.isHuman(scope.userId)
    && store.ownsBot(scope.botId, scope.userId)
    && store.access.canUse(scope, "bots")
    && !store.hasAmendedPrivateDelivery?.(scope.runId);
}

export class BotCreationTools implements ScopedToolProvider {
  constructor(private readonly store: RuntimeStore) {}

  definitions(scope: ToolScope): readonly BoundTool[] {
    if (!canProposeBot(this.store, scope)) return [];
    return [{ definition: proposeBotDefinition, binding: proposeBotTool }];
  }

  async execute(_tool: BoundTool, _parameters: Record<string, unknown>, context: ToolContext): Promise<ToolResult> {
    context.signal.throwIfAborted();
    throw new Error("This tool has no host-side execution");
  }
}
