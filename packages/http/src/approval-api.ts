import type { FastifyInstance, FastifyRequest } from "fastify";
import type { ApprovalSettings } from "@hyperbot/contracts";
import type { RuntimeStore } from "@hyperbot/persistence";
import { field, issue, value } from "./http.js";

export type ApprovalMatcher = { match(id: string): ApprovalSettings["candidate"] };

export function registerApprovalApi(app: FastifyInstance, store: RuntimeStore, plans?: ApprovalMatcher) {
  type Route = { Params: { id: string } };
  const path = "/v1/bots/:id/approval-rules";
  function owner({ principal, params }: FastifyRequest<Route>) {
    const { userId, appId, scopes } = principal;
    if (appId === null && scopes.includes("bots") && store.access.isHuman(userId)
      && store.ownsBot(params.id, userId) && store.canUseBot(params.id, principal)) {
      return { userId, appId, botId: params.id };
    }
  }
  function candidate(bot: string, id?: string) {
    if (plans && id && store.actions.get(id)?.botId === bot) return plans.match(id);
  }
  app.get<Route>(path, async (request, reply): Promise<ApprovalSettings | typeof reply> => {
    const scope = owner(request);
    if (!scope) return issue(reply, 404, "bot_not_found");
    reply.header("Cache-Control", "no-store");
    const { mode, rules } = store.approvalRules.read(scope);
    return { enabled: !!plans, mode: plans ? mode ?? "auto_review" : "manual", rules,
      candidate: candidate(scope.botId, field(request.query, "actionId", 80)) };
  });
  app.put<Route>(path, async (request, reply) => {
    const scope = owner(request);
    if (!scope) return issue(reply, 404, "bot_not_found");
    const mode = value(request.body, "mode");
    if (mode !== "manual" && mode !== "auto_review") return issue(reply, 400, "invalid_approval_mode");
    if (!plans && mode === "auto_review") return issue(reply, 409, "review_unavailable");
    store.approvalRules.setMode(scope, mode);
    return reply.code(204).send();
  });
  app.post<Route>(path, { bodyLimit: 1024 }, async (request, reply) => {
    const scope = owner(request);
    if (!scope) return issue(reply, 404, "bot_not_found");
    const effect = value(request.body, "effect");
    if ((effect !== "ask_first" && effect !== "never_ask") || Object.keys(request.body as object).length !== 3) {
      return issue(reply, 400, "invalid_approval_rule");
    }
    const plan = candidate(scope.botId, field(request.body, "actionId", 80));
    if (!plan || plan.fingerprint !== value(request.body, "fingerprint")) return issue(reply, 409, "approval_plan_changed");
    try { return store.approvalRules.add(scope, { tool: plan.tool, fingerprint: plan.fingerprint, effect }); }
    catch (error) {
      if (error instanceof Error && error.message === "Approval rule limit") return issue(reply, 409, "approval_rule_limit");
      throw error;
    }
  });
  app.delete<{ Params: { id: string; rule: string } }>(path + "/:rule", async (request, reply) => {
    const scope = owner(request);
    if (!scope) return issue(reply, 404, "bot_not_found");
    if (!store.approvalRules.remove(scope, request.params.rule)) return issue(reply, 404, "approval_rule_not_found");
    return reply.code(204).send();
  });
}
