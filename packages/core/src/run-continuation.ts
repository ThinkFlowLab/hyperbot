import type { ContinuationCheckpoint, RunState } from "@hyperbot/contracts";
import { detectProgressLocale, redactProgressText } from "./run-progress.js";

export const defaultMaxContinuationRounds = 3;
export const defaultCycleWarnThreshold = 3;
export const defaultCycleStopThreshold = 5;

export interface ContinuationPolicy {
  maxRounds?: number;
  cycleWarnThreshold?: number;
  cycleStopThreshold?: number;
}

export interface ContinuationEligibilityInput {
  finalizedAtLimit: boolean;
  round: number;
  maxRounds: number;
  state: RunState;
  cancelled: boolean;
  deniedAction: boolean;
  stalledLoop: boolean;
  budgetDenied: boolean;
  isPersonalPrivateRoot: boolean;
}

export type ContinuationDecision =
  | { continue: true; nextRound: number }
  | {
      continue: false;
      reason:
        | "ineligible_scope"
        | "not_at_limit"
        | "cancelled"
        | "denied_approval"
        | "budget_exceeded"
        | "stalled_loop"
        | "round_cap_reached";
    };

export function canContinueRun(input: ContinuationEligibilityInput): ContinuationDecision {
  if (!input.isPersonalPrivateRoot) return { continue: false, reason: "ineligible_scope" };
  if (!input.finalizedAtLimit) return { continue: false, reason: "not_at_limit" };
  if (input.cancelled || input.state === "cancelled") return { continue: false, reason: "cancelled" };
  if (input.deniedAction) return { continue: false, reason: "denied_approval" };
  if (input.budgetDenied) return { continue: false, reason: "budget_exceeded" };
  if (input.stalledLoop) return { continue: false, reason: "stalled_loop" };
  if (input.maxRounds <= 0 || input.round >= input.maxRounds) {
    return { continue: false, reason: "round_cap_reached" };
  }
  return { continue: true, nextRound: input.round + 1 };
}

export interface ToolCallFingerprint {
  read?: boolean;
  name: string;
  argsHash: string;
  resultHash: string;
  ok: boolean;
}

export type ToolCycleDecision =
  | { status: "ok" }
  | { status: "warn"; tool: string; repeats: number }
  | { status: "stop"; tool: string; repeats: number };

/**
 * Detect repeated identical tool calls producing unchanged results.
 * Legitimate polling where results change resets the streak and is allowed.
 */
export function detectToolCycle(
  calls: readonly ToolCallFingerprint[],
  policy: Pick<ContinuationPolicy, "cycleWarnThreshold" | "cycleStopThreshold"> = {},
): ToolCycleDecision {
  const warnAt = policy.cycleWarnThreshold ?? defaultCycleWarnThreshold;
  const stopAt = policy.cycleStopThreshold ?? defaultCycleStopThreshold;
  if (calls.length < warnAt) return { status: "ok" };
  // Compare whole suffixes, including arguments and results. A changed
  // observation anywhere in a polling cycle breaks the streak.
  const same = (a: ToolCallFingerprint, b: ToolCallFingerprint) =>
    a.name === b.name && a.argsHash === b.argsHash && a.resultHash === b.resultHash && a.ok === b.ok;
  for (let period = 1; period <= 3 && calls.length >= period * warnAt; period++) {
    let length = period;
    while (length < calls.length && same(calls[calls.length - length - 1]!, calls[calls.length - length - 1 + period]!)) length++;
    const repeats = Math.floor(length / period);
    if (repeats < warnAt) continue;
    const tool = calls.slice(-period).map(call => call.name).join(" → ");
    if (repeats >= stopAt) return { status: "stop", tool, repeats };
    if (length === warnAt * period) return { status: "warn", tool, repeats };
    break;
  }
  return { status: "ok" };
}

export function formatContinuationNotice(checkpoint: ContinuationCheckpoint, userPrompt?: string | null): string {
  const totalRounds = checkpoint.maxRounds + 1;
  if (detectProgressLocale(userPrompt) === "zh") {
    return redactProgressText(
      `继续执行任务（第 ${checkpoint.round + 1}/${totalRounds} 轮），从已保存进度接着推进。`,
    );
  }
  return redactProgressText(
    `Continuing task (round ${checkpoint.round + 1}/${totalRounds}) from saved checkpoint.`,
  );
}

export function formatCycleBlockerText(tool: string, repeats: number, userPrompt?: string | null): string {
  if (detectProgressLocale(userPrompt) === "zh") {
    return redactProgressText(
      `任务已暂停：重复调用 ${tool} 连续 ${repeats} 次未获得新结果，请确认或调整要求后重试。`,
    );
  }
  return redactProgressText(
    `Stopped repeated tool loop: ${tool} returned unchanged results ${repeats} times in a row. Please review or adjust the request.`,
  );
}
