import { toolServices, type ScopedToolProvider, type ToolScope } from "@hyperbot/core";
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
      return store.location(scope.userId, scope.appId, scope.botId);
    }
    const provider: ScopedToolProvider = {
      definitions(scope) {
        if (!granted(scope)) return [];
        return [{ binding: "get_user_location", definition: {
          name: "get_user_location", version: "1", effect: "read", discovery: "eager",
          description: "For local questions such as weather without a city, read the owner's saved location. It may be stale. Use only the precision needed. If unavailable, ask for a city.",
          parameters: { type: "object", properties: {}, additionalProperties: false },
        } }];
      },
      async execute(_tool, _args, context) {
        context.signal.throwIfAborted();
        const location = granted(store.toolScope(context.runId));
        return { content: JSON.stringify(location ?? { status: "unavailable" }) };
      },
    };
    host.contribute(toolServices.scoped, provider);
  },
};
