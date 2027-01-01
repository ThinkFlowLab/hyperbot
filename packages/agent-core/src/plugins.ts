import { pluginService, type HyperbotPlugin } from "@hyperbot/runtime";
import { NativeHistory } from "./history-window.js";
import { agentServices, type AgentCoreRuntime } from "@hyperbot/core";
import { AgentCoreMemoryCapture } from "./memory-capture.js";
import { AgentCoreMemoryRecall } from "./memory-recall.js";

export function agentPlugins(createRuntime: () => AgentCoreRuntime): readonly HyperbotPlugin[] {
  const { runtime, context, models, nativeContext, nativeModels, memoryRecall, memoryCapture } = agentServices;
  return [
    { id: "agent-core", version: "1", provides: [runtime], activate(host) { host.provide(runtime, createRuntime()); } },
    { id: "agent-native-services", version: "1", provides: [nativeContext, nativeModels], requires: [runtime], activate(host) {
      const agent = host.require(runtime);
      host.provide(nativeContext, new NativeHistory(agent));
      host.provide(nativeModels, { list: agent.listModels.bind(agent) });
    } },
    { id: "agent-context", version: "1", provides: [context], requires: [nativeContext], activate(host) {
      host.provide(context, host.require(nativeContext));
    } },
    { id: "agent-models", version: "1", provides: [models], requires: [nativeModels], activate(host) {
      host.provide(models, host.require(nativeModels));
    } },
    { id: "bot-memory-recall", version: "2", provides: [memoryRecall], requires: [runtime], activate(host) {
      host.provide(memoryRecall, new AgentCoreMemoryRecall(host.require(runtime)));
    } },
    { id: "bot-memory-capture", version: "1", provides: [memoryCapture], requires: [runtime], activate(host) {
      host.provide(memoryCapture, new AgentCoreMemoryCapture(host.require(runtime)));
    } },
  ];
}

/** Configure recent exchanges and optionally choose a dedicated summary route. */
export function nativeHistoryPlugin(summaryModelId?: string, { minimumRecentTurns = 2 } = {}): HyperbotPlugin {
  if (summaryModelId !== undefined && !/^[a-zA-Z0-9][a-zA-Z0-9._:/@+-]{0,127}$/.test(summaryModelId)) throw new Error("Invalid summary model ID");
  const { runtime, context } = agentServices;
  return {
    id: "agent-context", version: "1", provides: [context], requires: [runtime],
    activate(host) { host.provide(context, new NativeHistory(host.require(runtime), summaryModelId, minimumRecentTurns)); },
  };
}

export const replyPacing = pluginService<"adaptive-v1" | "off">("agent-core-reply-pacing");

export const nativeReplyPacingPlugin: HyperbotPlugin = {
  id: replyPacing.id, version: "1", provides: [replyPacing],
  activate(host) { host.provide(replyPacing, "adaptive-v1"); },
};

export const nativeWindowTokens = pluginService<number | "auto" | "off">("agent-core-window-tokens");

export function nativeWindowPlugin(contextWindowTokens: number | "auto" | "off"): HyperbotPlugin {
  if (contextWindowTokens !== "auto" && contextWindowTokens !== "off"
      && (!Number.isSafeInteger(contextWindowTokens) || contextWindowTokens <= 0)) {
    throw new Error("Agent Core context window must be a positive safe integer");
  }
  return {
    id: nativeWindowTokens.id, version: "1", provides: [nativeWindowTokens],
    activate(host) { host.provide(nativeWindowTokens, contextWindowTokens); },
  };
}

export const nativeFinalization = pluginService<"final_answer">("agent-core-evidence-finalization");

export const nativeFinalizationPlugin: HyperbotPlugin = {
  id: nativeFinalization.id, version: "1", provides: [nativeFinalization],
  activate(host) { host.provide(nativeFinalization, "final_answer"); },
};

export const nativeToolIterations = pluginService<number | "unlimited">("agent-core-tool-iterations");

export function nativeToolIterationsPlugin(iterations: number | "unlimited"): HyperbotPlugin {
  if (iterations !== "unlimited" && (!Number.isSafeInteger(iterations) || iterations < 1)) {
    throw new Error("Agent Core tool iterations must be a positive safe integer");
  }
  return {
    id: nativeToolIterations.id, version: "1", provides: [nativeToolIterations],
    activate(host) { host.provide(nativeToolIterations, iterations); },
  };
}

export const nativeContinuationRounds = pluginService<number>("agent-core-continuation-rounds");

export function nativeContinuationRoundsPlugin(maxRounds: number): HyperbotPlugin {
  if (!Number.isSafeInteger(maxRounds) || maxRounds < 0 || maxRounds > 16) {
    throw new Error("Agent Core continuation rounds must be an integer between 0 and 16");
  }
  return {
    id: nativeContinuationRounds.id, version: "1", provides: [nativeContinuationRounds],
    activate(host) { host.provide(nativeContinuationRounds, maxRounds); },
  };
}
