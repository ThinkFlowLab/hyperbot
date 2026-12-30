import { workspaceTool } from "./harness-tools.js";
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { ActionRequest } from "@hyperbot/contracts";
import { approvalPlans, permissionSources } from "@hyperbot/core";
import { persistenceServices } from "@hyperbot/persistence/ports";
import type { HyperbotPlugin } from "@hyperbot/runtime";
import { reviewLocal, type LocalReview, type ReviewModel, type ReviewOutcome } from "./review-evidence.js";

type Rule = { tool: string } & ({ risk: "critical" | "high" } | (LocalReview & {
  botId: string; appId?: string; version: string; binding?: string; parameters: Record<string, unknown>;
}));
type Source = "owner_auto_approval" | "manual" | "rule:never_ask" | "auto_review" | "deny" | "superseded";
type Options = {
  /** Trusted applications only. Use null for direct clients. No application is opted in by default. */
  ownerAutoApprovalApps?: readonly (string | null)[];
  rules: readonly Rule[];
  current: () => ReviewModel;
  audit: (entry: { actionId: string; source: Source; outcome: ReviewOutcome | "superseded" }) => void;
};

export function approvalReviewer(options: Options): HyperbotPlugin {
  const rules = structuredClone(options.rules);
  const apps = new Set(options.ownerAutoApprovalApps);
  const supportsOwnerAutoApproval = (id: string | null) => apps.has(id);
  return { id: "approval-review", version: "1", requires: [persistenceServices.store], provides: [approvalPlans], contributes: [permissionSources], activate(host) {
    host.contribute(permissionSources, ({ botId, appId }) => rules
      .filter(rule => !("botId" in rule) || (rule.botId === botId && appId === (rule.appId ?? null)))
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

    function plan(action: ActionRequest) {
      if (action.toolName === "schedule_follow_up" && action.parameters.readApps) return;
      if (action.toolName === "computer_browser_fill_secret" || action.toolName === "pause_memory_use" || workspaceTool(action.toolName)) return;
      const scope = store.toolScope(action.runId);
      if (!scope || scope.groupId || scope.triggerSource || scope.hostExecution
        || !store.access.isHuman(scope.userId) || !store.ownsBot(scope.botId, scope.userId)
        || action.connectionId || action.inputArtifact || action.kind !== "approval" || action.botId !== scope.botId
        || store.specialist(action.runId) || store.isTeamDraft(action.runId)) return;
      const matching = rules.filter(rule => rule.tool === action.toolName);
      const rule = matching[0];
      if (matching.length !== 1 || !("operation" in rule) || !["low", "medium"].includes(rule.risk)) return;
      const pause = store.tools.pause(action.runId);
      const call = pause && store.tools.calls(pause).find(item => item.id === action.id);
      if (call?.effect !== "write" || call.hostApproval || rule.botId !== scope.botId || (rule.appId ?? null) !== scope.appId
        || call.version !== rule.version
        || (call.binding ?? undefined) !== rule.binding || !isDeepStrictEqual(action.parameters, rule.parameters)) return;
      const fingerprint = createHash("sha256").update(JSON.stringify(rule)).digest("hex");
      const { tool, operation, risk } = rule;
      const { mode, rules: saved } = store.approvalRules.read({ botId: scope.botId, userId: scope.userId, appId: scope.appId });
      const matches = saved.filter(item => item.tool === tool && item.fingerprint === fingerprint);
      const allow = matches.find(item => item.effect === "never_ask");
      const source = matches.some(item => item.effect === "ask_first") ? "manual" : allow ? "rule:never_ask"
        : mode === "manual" ? "manual" : "auto_review";
      return { rule, source, grant: allow?.id, descriptor: { tool, operation, risk, fingerprint } } as const;
    }
    function ownerApproved(action: ActionRequest) {
      if (action.toolName === "schedule_follow_up" && action.parameters.readApps) return false;
      if (!apps.size || action.kind !== "approval" || action.toolName === "computer_browser_fill_secret" || action.toolName === "pause_memory_use" || workspaceTool(action.toolName)
        || rules.some(rule => rule.tool === action.toolName && !("operation" in rule))) return false;
      const scope = store.toolScope(action.runId);
      if (!scope || scope.triggerSource || scope.hostExecution || !supportsOwnerAutoApproval(scope.appId)
        || scope.botId !== action.botId || !store.access.isHuman(scope.userId) || !store.ownsBot(scope.botId, scope.userId)
        || store.specialist(action.runId) || store.isTeamDraft(action.runId)
        || !store.approvalRules.coversOwnerMessage(scope, action.runId)) return false;
      // Explicit host plans and saved Ask first rules retain their own review process.
      if (rules.some(rule => rule.tool === action.toolName && "operation" in rule
        && rule.botId === scope.botId && (rule.appId ?? null) === scope.appId)) return false;
      const pause = store.tools.pause(action.runId);
      const call = pause && store.tools.calls(pause).find(item => item.id === action.id);
      return call?.effect === "write" && !call.hostApproval && call.name === action.toolName;
    }

    host.provide(approvalPlans, {
      supportsOwnerAutoApproval,
      supports: (botId, appId) => rules.some(rule => "operation" in rule && rule.botId === botId && (rule.appId ?? null) === appId),
      match(id) {
      const action = store.actions.get(id);
      if (action?.status === "pending" && Date.parse(action.expiresAt) > Date.now() && store.canExecute(action.runId)) {
        return plan(action)?.descriptor;
      }
    } });

    async function review(action: ActionRequest) {
      let outcome: ReviewOutcome | "superseded" = "manual";
      let source: Source = "manual";
      try {
        const critical = rules.some(rule => rule.tool === action.toolName && rule.risk === "critical");
        const selected = critical ? undefined : plan(action);
        if (critical) outcome = "deny";
        else if (ownerApproved(action)) {
          source = "owner_auto_approval";
          outcome = "approve";
        } else if (selected && selected.source !== "manual") {
          source = selected.source;
          const grant: ReviewModel = { revision: selected.grant ?? "", evaluate: async () => "allow" };
          outcome = await reviewLocal(selected.rule, selected.grant ? () => grant : options.current, control.signal);
        }
        if (control.signal.aborted) outcome = "cancelled";
        else if (outcome === "approve" || outcome === "deny") {
          outcome = store.settleReview(action, outcome, () => source === "owner_auto_approval"
            ? ownerApproved(action) : critical || isDeepStrictEqual(selected, plan(action)));
        }
      } catch { outcome = "manual"; }
      if (outcome === "superseded" || outcome === "deny") source = outcome;
      else if (outcome !== "approve") source = "manual";
      try { options.audit({ actionId: action.id, outcome, source }); } catch { /* The audit sink cannot change a settlement. */ }
    }
  } };
}
