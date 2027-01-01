import type { ReplyOptions } from "@hyperbot/contracts";

function record(value: unknown, fields: string[]): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value)
    && Object.keys(value).every(key => fields.includes(key));
}

// Normalize key order for the persisted dispatch receipt.
export function readReplyOptions(raw: unknown, group = false): ReplyOptions | undefined | null {
  if (raw === undefined) return;
  if (!record(raw, ["reasoningEffort", "progress", ...(group ? ["toolMode"] : [])])) return null;
  const { reasoningEffort, progress, toolMode } = raw;
  const result: ReplyOptions = {};
  if (reasoningEffort !== undefined) {
    if (reasoningEffort !== "auto" && reasoningEffort !== "off" && reasoningEffort !== "low"
      && reasoningEffort !== "medium" && reasoningEffort !== "high") return null;
    result.reasoningEffort = reasoningEffort;
  }
  if (toolMode !== undefined) {
    if (toolMode !== "auto" && toolMode !== "text") return null;
    result.toolMode = toolMode;
  }
  if (progress !== undefined) {
    if (!record(progress, ["mode", "opening", "checkinIntervalMs"])) return null;
    const { mode, opening, checkinIntervalMs } = progress;
    result.progress = {};
    if (mode !== undefined) {
      if (mode !== "auto" && mode !== "off" && mode !== "detailed") return null;
      result.progress.mode = mode;
    }
    if (opening !== undefined) {
      if (typeof opening !== "boolean") return null;
      result.progress.opening = opening;
    }
    if (checkinIntervalMs !== undefined) {
      if (typeof checkinIntervalMs !== "number" || !Number.isInteger(checkinIntervalMs)
        || (checkinIntervalMs !== 0 && checkinIntervalMs < 5000) || checkinIntervalMs > 86400000) return null;
      result.progress.checkinIntervalMs = checkinIntervalMs;
    }
  }
  return result;
}
