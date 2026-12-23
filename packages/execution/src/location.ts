import { toolServices, type BoundTool, type ScopedToolProvider, type ToolScope } from "@hyperbot/core";
import { persistenceServices } from "@hyperbot/persistence/ports";
import type { HyperbotPlugin } from "@hyperbot/runtime";

export const locationPlugin: HyperbotPlugin = {
  id: "user-location", version: "1", requires: [persistenceServices.store], contributes: [toolServices.scoped],
  activate(host) {
    const store = host.require(persistenceServices.store);
    function granted(scope?: ToolScope) {
      if (!scope || scope.groupId || scope.hostExecution || store.isTeamDraft(scope.runId)
        || (scope.triggerSource ? scope.triggerSource !== "schedule" : !scope.conversationId)
        || !store.ownsBot(scope.botId, scope.userId) || !store.access.isHuman(scope.userId)) return;
      return {
        location: store.location(scope.userId, scope.appId, scope.botId),
        timeZone: store.timeZone?.(scope.userId, scope.appId, scope.botId),
      };
    }
    const provider: ScopedToolProvider = {
      definitions(scope) {
        const saved = granted(scope);
        if (!saved) return [];
        const tools: BoundTool[] = [];
        if (saved.timeZone) tools.push({ binding: "get_local_time", definition: {
          name: "get_local_time", version: "1", effect: "read", discovery: "eager",
          description: "Read the owner's current local date, time and time zone with the corresponding UTC time.",
          parameters: { type: "object", properties: {}, additionalProperties: false },
        } });
        if (saved.location) tools.push({ binding: "get_user_location", definition: {
          name: "get_user_location", version: "1", effect: "read", discovery: "eager",
          description: "For local questions such as weather without a city, read the owner's saved location. It may be stale. Use only the precision needed. If unavailable, ask for a city.",
          parameters: { type: "object", properties: {}, additionalProperties: false },
        } });
        return tools;
      },
      async execute(tool, _args, context) {
        context.signal.throwIfAborted();
        const saved = granted(store.toolScope(context.runId));
        const timeZone = saved?.timeZone;
        if (tool.binding === "get_local_time" && timeZone) {
          const now = new Date();
          const local = new Intl.DateTimeFormat("sv-SE", { timeZone, dateStyle: "short", timeStyle: "medium" }).format(now);
          return { content: JSON.stringify({ timeZone, local, utc: now.toISOString() }) };
        }
        const location = tool.binding === "get_user_location" && saved?.location;
        return { content: JSON.stringify(location || { status: "unavailable" }) };
      },
    };
    host.contribute(toolServices.scoped, provider);
  },
};
