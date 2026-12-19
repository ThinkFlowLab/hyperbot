import type { TrajectoryQuery } from "@hyperbot/contracts";
import type { RuntimeStore } from "@hyperbot/persistence";
import type { FastifyInstance } from "fastify";
import { issue, validExpectedAttempt } from "./http.js";

const validId = (value: unknown): value is string => typeof value === "string" && /^[\w-]{1,64}$/.test(value);

export function registerTrajectoryApi(app: FastifyInstance, store: RuntimeStore): void {
  app.get<{ Querystring: { conversationId?: string; groupId?: string; botId?: string; limit?: string } }>(
    "/v1/trajectory",
    async ({ principal, query }, reply) => {
      if (!principal.scopes.includes("bots") && !principal.scopes.includes("groups")) {
        return issue(reply, 403, "scope_required");
      }
      const { conversationId, groupId, botId } = query;
      const limit = query.limit === undefined ? undefined : /^\d+$/.test(query.limit) ? Number(query.limit) : NaN;
      if ((conversationId !== undefined && !validId(conversationId))
        || (groupId !== undefined && !validId(groupId))
        || (botId !== undefined && !validId(botId))
        || (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 1 || limit > 100))) {
        return issue(reply, 400, "invalid_trajectory_query");
      }
      const parsed: TrajectoryQuery = {
        ...(conversationId !== undefined ? { conversationId } : {}),
        ...(groupId !== undefined ? { groupId } : {}),
        ...(botId !== undefined ? { botId } : {}),
        ...(limit !== undefined ? { limit } : {}),
      };
      return store.trajectoryForOwner(principal, parsed);
    },
  );

  app.get<{ Params: { id: string }; Querystring: { attempt?: string } }>(
    "/v1/runs/:id/trajectory",
    async ({ params, principal, query }, reply) => {
      const attempt = query.attempt === undefined ? undefined : /^\d+$/.test(query.attempt) ? Number(query.attempt) : NaN;
      if (!validExpectedAttempt(attempt)) return issue(reply, 400, "invalid_run_attempt");
      return store.trajectoryForRun(params.id, principal, attempt) ?? issue(reply, 404, "run_not_found");
    },
  );
}
