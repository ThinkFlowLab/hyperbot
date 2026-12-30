import { automationServices, conversationScheduleTool, toolServices, ToolNotDispatched,
  type BoundTool, type ToolProvider, type ToolScope } from "@hyperbot/core";
import { persistenceServices } from "@hyperbot/persistence/ports";
import type { HyperbotPlugin } from "@hyperbot/runtime";

const offer: BoundTool = {
  binding: "conversation-schedule-v1",
  definition: {
    name: conversationScheduleTool,
    version: "1",
    description: "Request user approval to schedule explicitly requested future work or a reminder in this conversation. "
      + "Use the user's local time and IANA time zone. Ask the user when the time or zone is unclear. "
      + "Make the future instruction self-contained. Confirm scheduling only after the tool reports success.",
    effect: "write",
    parameters: {
      type: "object", additionalProperties: false,
      properties: {
        name: { type: "string", minLength: 1, maxLength: 100 },
        instruction: { type: "string", minLength: 1, maxLength: 8000 },
        startAtLocal: { type: "string", pattern: "^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}$", description: "Local date and time without an offset, YYYY-MM-DDTHH:mm." },
        timeZone: { type: "string", minLength: 1, maxLength: 64, description: "IANA time zone, for example Asia/Shanghai or UTC." },
        cadence: { enum: ["once", "daily", "weekly", "weekdays"] },
      },
      required: ["name", "instruction", "startAtLocal", "timeZone", "cadence"],
    },
  },
};

/**
 * Offer approved conversation follow-up schedules.
 *
 * With `botIds`, the listed Bots may propose follow-ups (an extension opts specific Bots in).
 * Without `botIds`, every Bot that has `schedule_follow_up` enabled in its tool grants may propose one.
 * The default profiles load this plugin without `botIds`.
 */
export function conversationSchedulesPlugin({ botIds }: { botIds?: readonly string[] } = {}): HyperbotPlugin {
  const { conversationSchedules, scheduleRunner } = automationServices;
  const granted = botIds === undefined;
  return {
    id: "conversation-schedules", version: "1",
    requires: granted ? [conversationSchedules, scheduleRunner, persistenceServices.store]
      : [conversationSchedules, scheduleRunner],
    contributes: granted ? [toolServices.scoped, toolServices.registered] : [toolServices.scoped],
    activate(host) {
      if (!granted && (!Array.isArray(botIds) || !botIds.length || botIds.some((id) => typeof id !== "string" || !/^[\w-]{1,64}$/.test(id)))) {
        throw new Error("Conversation schedules require one or more Bot IDs");
      }
      const allowedBots = granted ? undefined : new Set(botIds);
      const schedules = host.require(conversationSchedules);
      const store = granted ? host.require(persistenceServices.store) : undefined;
      const permits = (scope: ToolScope) => (allowedBots ? allowedBots.has(scope.botId)
        : !!store?.tools.enabled(scope.botId).has(conversationScheduleTool)) && schedules.accepts(scope);
      if (granted) {
        // Catalog entry only: it lists schedule_follow_up in capabilities and Bot tool grants.
        // The scoped provider below offers and executes the tool, gated by the same grant.
        const catalog: ToolProvider = {
          definitions: () => [offer.definition],
          available: () => false,
          async execute() { throw new ToolNotDispatched("The schedule is no longer authorized."); },
        };
        host.contribute(toolServices.registered, catalog);
      }
      host.contribute(toolServices.scoped, {
        definitions: (scope) => {
          if (!permits(scope)) return [];
          if (scope.hostExecution) return [{ ...offer, definition: { ...offer.definition,
            description: offer.definition.description.replace("in this conversation", "as a standalone Bot run in schedule history"),
          } }];
          if (!scope.conversationId || scope.groupId) return [offer];
          return [{ ...offer, definition: { ...offer.definition,
            description: offer.definition.description + " Omit timeZone only to use a saved private time zone. "
              + "For recurring or one-time work that needs connected apps, include only the required app slugs in readApps for owner approval. Writes still need separate approval.",
            parameters: { ...offer.definition.parameters, properties: { ...offer.definition.parameters.properties as object,
              readApps: { type: "array", uniqueItems: true, maxItems: 16, items: { type: "string", pattern: "^[a-z0-9][a-z0-9_-]{0,52}$" } },
            }, required: ["name", "instruction", "startAtLocal", "cadence"] },
          } }];
        },
        async execute(tool, _parameters, context) {
          if (tool.binding !== offer.binding || !permits(context)) throw new ToolNotDispatched("The schedule is no longer authorized.");
          return { content: schedules.register(context) };
        },
      });
    },
  };
}
