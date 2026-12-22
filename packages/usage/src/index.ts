import { usageServices, type ModelUsageLimit, type ModelUsageScope } from "@hyperbot/core";
import type { HyperbotPlugin } from "@hyperbot/runtime";

type Limits = Omit<ModelUsageLimit, "scope"> & { automatedOnly?: boolean };
export interface ModelCaps {
  server?: readonly Limits[];
  models?: Readonly<Record<string, readonly Limits[]>>;
  users?: Readonly<Record<string, readonly Limits[]>>;
  bots?: Readonly<Record<string, readonly Limits[]>>;
}

export function modelCapsPlugin(caps: ModelCaps): HyperbotPlugin {
  return {
    id: "agent-model-caps",
    version: "1",
    provides: [usageServices.policy],
    activate(host) {
      const server = normalize(caps.server, "server");
      const users = new Map(Object.entries(caps.users ?? {}).map(([id, settings]) => [id, normalize(settings, "user")]));
      const bots = new Map(Object.entries(caps.bots ?? {}).map(([id, settings]) => [id, normalize(settings, "bot")]));
      const models = new Map(Object.entries(caps.models ?? {}).map(([id, settings]) => [id, normalize(settings, "model")]));
      host.provide(usageServices.policy, {
        id: "agent-model-caps",
        version: "1",
        describe({ userId, botId }) {
          return [...server, ...(users.get(userId) ?? []), ...(botId ? bots.get(botId) ?? [] : []),
            ...Array.from(models, ([modelId, limits]) => limits.map(limit => ({ ...limit, modelId }))).flat()];
        },
        limits({ botId, userId, modelId, automated }: Readonly<ModelUsageScope>) {
          const selected = modelId === null ? [] : models.get(modelId) ?? [];
          return [...server, ...(users.get(userId) ?? []), ...(bots.get(botId) ?? []), ...selected]
            .filter((limit) => !limit.automatedOnly || automated);
        },
      });
    },
  };
}

function normalize(limits: readonly Limits[] = [], scope: ModelUsageLimit["scope"]) {
  if (!Array.isArray(limits) || limits.length > 8 || limits.some(({ period, calls, tokens, automatedOnly }) =>
    !["attempt", "task", "day", "week", "month"].includes(period) || (calls === undefined && tokens === undefined)
    || [calls, tokens].some((limit) => limit !== undefined && (!Number.isSafeInteger(limit) || limit < 0))
    || (automatedOnly !== undefined && typeof automatedOnly !== "boolean"))) {
    throw new Error("Model caps require a period and non-negative call or token limits");
  }
  return limits.map((limit) => ({ ...limit, scope }));
}
