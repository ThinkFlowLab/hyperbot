import { isDeepStrictEqual } from "node:util";
import type { ActionRequest } from "@hyperbot/contracts";
import { permissionSources } from "@hyperbot/core";
import { persistenceServices } from "@hyperbot/persistence/ports";
import type { HyperbotPlugin } from "@hyperbot/runtime";
import { reviewLocal, type LocalReview, type ReviewModel, type ReviewOutcome } from "./review-evidence.js";

type Rule = { tool: string } & ({ risk: "critical" | "high" } | (LocalReview & {
  botId: string; version: string; binding?: string; parameters: Record<string, unknown>;
}));
type Options = {
  rules: readonly Rule[];
  current: () => ReviewModel;
  audit: (entry: { actionId: string; outcome: ReviewOutcome | "superseded" }) => void;
};

export function approvalReviewer(options: Options): HyperbotPlugin {
  const rules = structuredClone(options.rules);
  return { id: "approval-review", version: "1", requires: [persistenceServices.store], contributes: [permissionSources], activate(host) {
    host.contribute(permissionSources, ({ botId, appId }) => rules
      .filter(rule => !("botId" in rule) || (rule.botId === botId && appId === null))
      .map(({ tool, risk }) => ({ provider: "review", tool, risk,
        decision: risk === "critical" ? "deny" : risk === "high" ? "manual" : "review" })));
    const store = host.require(persistenceServices.store);
    const control = new AbortController();
    const tasks = new Set<Promise<void>>();
    if (!store.actions.onApproval) throw new Error("Approval review is unavailable for this store");
    const unsubscribe = store.actions.onApproval(action => {
      const task = review(action);
      tasks.add(task);
      void task.then(() => tasks.delete(task));
    });
    host.onDispose(async () => { unsubscribe(); control.abort(); await Promise.all(tasks); });

    async function review(action: ActionRequest) {
      let outcome: ReviewOutcome | "superseded" = "manual";
      try {
        const eligible = () => {
          const scope = store.toolScope(action.runId);
          return scope && !scope.groupId && !scope.triggerSource && !scope.hostExecution && !scope.appId
            && store.access.isHuman(scope.userId) && store.ownsBot(scope.botId, scope.userId)
            && !action.connectionId && !store.specialist(action.runId) && !store.isTeamDraft(action.runId);
        };
        const matching = rules.filter(rule => rule.tool === action.toolName);
        if (matching.some(rule => rule.risk === "critical")) outcome = "deny";
        else if (matching.length === 1 && eligible()) {
          const rule = matching[0];
          const pause = store.tools.pause(action.runId);
          const call = pause && store.tools.calls(pause).find(item => item.id === action.id);
          if ("operation" in rule && call?.effect === "write" && !call.hostApproval && rule.botId === action.botId && call?.version === rule.version
            && (call.binding ?? undefined) === rule.binding && isDeepStrictEqual(action.parameters, rule.parameters)) {
            outcome = await reviewLocal(rule, options.current, control.signal);
          }
        }
        const current = store.actions.get(action.id);
        if (control.signal.aborted || !current || current.status === "expired") outcome = "cancelled";
        else if (current.status !== "pending") outcome = "superseded";
        else if (Date.parse(current.expiresAt) <= Date.now() || !store.canExecute(action.runId)) outcome = "cancelled";
        else if (outcome === "approve" && !eligible()) outcome = "stale-context";
        else if (outcome === "approve" || outcome === "deny") {
          const result = store.resolveAction(current, { decision: outcome });
          if (result.resolvedBy || result.resolution?.decision !== outcome) outcome = "superseded";
        }
      } catch { outcome = "manual"; }
      try { options.audit({ actionId: action.id, outcome }); } catch { /* The audit sink cannot change a settlement. */ }
    }
  } };
}
