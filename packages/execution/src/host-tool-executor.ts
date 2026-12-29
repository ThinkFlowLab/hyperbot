import { ToolNotDispatched, type ScopedToolProvider, type ToolProvider, type ToolScope } from "@hyperbot/core";
import type { RuntimeStore } from "@hyperbot/persistence";
import type { Principal } from "@hyperbot/persistence/access";
import { ToolRegistry } from "./tools.js";

/**
 * Trusted, in-process adapter for hosts that perform their own authorization
 * and artifact publication. Only register pure reads and artifact builders.
 * The caller owns approval, deduplication and resolution of the original wait.
 * Ordinary Bot grants and model-visible offers are unaffected.
 */
export function createHostToolExecutor(store: RuntimeStore, options: {
  botId: string; userId: string; appId: string | null; dispatcher: string;
  grants: readonly string[]; providers: readonly ToolProvider[]; scoped?: readonly ScopedToolProvider[];
}) {
  const { botId, userId, appId, dispatcher } = options;
  const grants = new Set(options.grants);
  const registry = new ToolRegistry(options.providers, options.scoped);
  const unavailable = () => new ToolNotDispatched("Host tool or invocation is unavailable");
  function offers(scope: ToolScope) {
    return registry.available(scope, grants).filter(({ definition }) =>
      grants.has(definition.name) && ["read", "write"].includes(definition.effect));
  }
  return {
    definitions() {
      return offers({ botId, userId, appId, groupId: null, runId: "", hostToolGrants: grants })
        .map(({ definition }) => structuredClone(definition));
    },
    async execute(principal: Principal, request: {
      contextRevision: string; modelToolCallId: string; name: string; parameters: Record<string, unknown>;
    }, signal: AbortSignal) {
      signal.throwIfAborted();
      const { contextRevision, modelToolCallId, name, parameters } = request;
      if (principal.userId !== userId || principal.appId !== appId || !grants.has(name)
        || !contextRevision || !modelToolCallId) throw unavailable();
      const current = () => store.claimedHostToolScope?.(principal, contextRevision, modelToolCallId, dispatcher, name);
      const claim = current();
      if (!claim || claim.scope.botId !== botId) throw unavailable();
      const context = { ...claim.scope, callId: claim.callId, signal, hostToolGrants: grants };
      const offer = offers(context).find(({ definition }) => definition.name === name);
      if (!offer) throw unavailable();
      const result = await registry.execute(offer, parameters, context);
      signal.throwIfAborted();
      const after = current();
      if (after?.callId !== claim.callId || after.claimant !== claim.claimant) throw unavailable();
      return { content: result.content, artifact: result.artifact };
    },
  };
}
