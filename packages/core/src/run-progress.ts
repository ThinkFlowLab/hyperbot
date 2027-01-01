import type { RunProgressKind, RunState } from "@hyperbot/contracts";

export const defaultProgressCheckinMs = 5 * 60_000;
export const defaultProgressThrottleMs = 15_000;
export const defaultMaxProgressUpdates = 24;
export const maxProgressTextLength = 280;

export interface ProgressPolicy {
  checkinIntervalMs?: number;
  minIntervalMs?: number;
  maxUpdates?: number;
}

export interface StoredProgressEntry {
  sequence: number;
  kind: RunProgressKind;
  text: string;
  dedupeKey: string;
  at: string;
}

export type ProgressRejectReason =
  | "terminal"
  | "waiting_user"
  | "empty"
  | "cap_reached"
  | "duplicate"
  | "throttled";

export type ProgressDecision =
  | { accept: true; text: string; dedupeKey: string }
  | { accept: false; reason: ProgressRejectReason };

const terminalStates = new Set<RunState>(["succeeded", "failed", "interrupted", "cancelled"]);
const checkinStates = new Set<RunState>(["running", "waiting_child", "waiting_computer"]);

const secretPatterns: readonly [RegExp, string][] = [
  [/\b(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}\b/giu, "$1[REDACTED]"],
  [/\b(?:sk-[A-Za-z0-9_-]{12,}|gh[po]_[A-Za-z0-9]{12,}|github_pat_[A-Za-z0-9_]{12,}|xox[baprs]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{20,})\b/gu, "[REDACTED]"],
  [/\b((?:api[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|token|secret|password|passwd|authorization|cookie)\s*[:=]\s*)(?:"[^"]+"|'[^']+'|[^\s,;]{6,})/giu, "$1[REDACTED]"],
  [/(https?:\/\/)[^/\s:@]+:[^/\s@]+@/giu, "$1[REDACTED]@"],
];

export function redactProgressText(input: string): string {
  let text = input.replace(/[\u0000-\u001f\u007f]+/gu, " ").replace(/\s+/gu, " ").trim();
  for (const [pattern, replacement] of secretPatterns) text = text.replace(pattern, replacement);
  if (text.length > maxProgressTextLength) {
    text = text.slice(0, maxProgressTextLength - 1).trimEnd().toWellFormed() + "…";
  }
  return text.toWellFormed();
}

export function normalizeProgressDedupeKey(kind: RunProgressKind, text: string, explicitKey?: string): string {
  const raw = explicitKey?.trim();
  if (raw) return raw.slice(0, 120).toWellFormed();
  const normalized = text.toLowerCase().replace(/[^a-z0-9\u4e00-\u9fff]+/gu, " ").trim();
  return `${kind}:${normalized.slice(0, 100)}`;
}

export function evaluateProgressUpdate(
  existing: readonly StoredProgressEntry[],
  candidate: { kind: RunProgressKind; text: string; dedupeKey?: string; atMs: number },
  runState: RunState,
  policy: ProgressPolicy = {},
): ProgressDecision {
  if (terminalStates.has(runState)) return { accept: false, reason: "terminal" };
  if (runState === "waiting_user") return { accept: false, reason: "waiting_user" };
  const text = redactProgressText(candidate.text);
  if (!text) return { accept: false, reason: "empty" };
  const maxUpdates = policy.maxUpdates ?? defaultMaxProgressUpdates;
  if (existing.length >= maxUpdates) return { accept: false, reason: "cap_reached" };
  const dedupeKey = normalizeProgressDedupeKey(candidate.kind, text, candidate.dedupeKey);
  if (existing.some((entry) => entry.dedupeKey === dedupeKey)) {
    return { accept: false, reason: "duplicate" };
  }
  if (candidate.kind !== "blocker" && candidate.kind !== "checkin") {
    const minIntervalMs = policy.minIntervalMs ?? defaultProgressThrottleMs;
    const lastMilestone = [...existing].reverse().find((entry) => entry.kind !== "checkin");
    if (lastMilestone && minIntervalMs > 0) {
      const lastMs = Date.parse(lastMilestone.at);
      if (Number.isFinite(lastMs) && candidate.atMs - lastMs < minIntervalMs) {
        return { accept: false, reason: "throttled" };
      }
    }
  }
  return { accept: true, text, dedupeKey };
}

export function isCheckinDue(input: {
  state: RunState;
  startedAtMs: number;
  lastVisibleUpdateAtMs: number | null;
  nowMs: number;
  existingCount: number;
  policy?: ProgressPolicy;
}): boolean {
  if (!checkinStates.has(input.state)) return false;
  const maxUpdates = input.policy?.maxUpdates ?? defaultMaxProgressUpdates;
  if (input.existingCount >= maxUpdates) return false;
  const intervalMs = input.policy?.checkinIntervalMs ?? defaultProgressCheckinMs;
  if (intervalMs <= 0) return false;
  const anchor = Math.max(input.startedAtMs, input.lastVisibleUpdateAtMs ?? 0);
  return Number.isFinite(anchor) && input.nowMs - anchor >= intervalMs;
}

function formatElapsed(elapsedMs: number): string {
  const totalMinutes = Math.max(0, Math.floor(elapsedMs / 60_000));
  if (totalMinutes < 1) return "<1m";
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  return hours > 0 ? (minutes > 0 ? `${hours}h ${minutes}m` : `${hours}h`) : `${totalMinutes}m`;
}

export function formatCheckinText(input: {
  elapsedMs: number;
  state: RunState;
  activeTool?: string | null;
  activeChildren?: number;
  lastMilestone?: string | null;
}): string {
  const stage = input.state === "waiting_child"
    ? `Waiting on ${input.activeChildren && input.activeChildren > 1 ? `${input.activeChildren} subagents` : "subagent"}`
    : input.state === "waiting_computer"
      ? "Waiting for computer"
      : input.activeTool
        ? `Running ${input.activeTool}`
        : "Working";
  const base = `Still working (${formatElapsed(input.elapsedMs)} elapsed) — ${stage}.`;
  const milestone = input.lastMilestone ? redactProgressText(input.lastMilestone).slice(0, 120) : "";
  return redactProgressText(milestone ? `${base} Last update: ${milestone}` : base);
}
