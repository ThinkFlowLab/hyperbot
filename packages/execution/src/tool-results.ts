import { defaultToolInlineLimit } from "@hyperbot/core";
import type { ToolDefinition } from "@hyperbot/contracts";
import type { ScopedToolProvider } from "@hyperbot/core";
import type { RuntimeStore } from "@hyperbot/persistence";
import type { ToolCallRecord } from "@hyperbot/persistence/tool-store";

export const maxStoredToolResult = 128_000;
const defaultPageSize = 3_000;
const name = "read_tool_result";

export type ToolResultLimits = { inlineLimit?: number; hostInlineLimit?: number; skillInlineLimit?: number; pageSize?: number };

const definition = {
  name, version: "1", effect: "read",
  description: "Page a long result from this task using result_id and next_offset as offset. Stop at null. For a known label or identifier, set find to its literal text (case insensitive) and offset to 0 or a later position. This searches stored text only.",
  parameters: { type: "object", additionalProperties: false, required: ["result_id", "offset"], properties: {
    result_id: { type: "string", pattern: "^[a-f0-9-]{36}$" },
    offset: { type: "integer", minimum: 0, maximum: maxStoredToolResult },
    find: { type: "string", minLength: 1, maxLength: 80, pattern: "\\S" },
  } },
} satisfies ToolDefinition;

function endAt(text: string, offset: number) {
  const next = text.charCodeAt(offset);
  return next >= 0xdc00 && next <= 0xdfff ? offset - 1 : offset;
}

export function effectiveInlineLimit(limits?: ToolResultLimits, hostTool = false, toolName?: string): number {
  if (hostTool) return limits?.hostInlineLimit ?? limits?.inlineLimit ?? defaultToolInlineLimit;
  if (toolName === "read_skill" && limits?.skillInlineLimit !== undefined) return limits.skillInlineLimit;
  return limits?.inlineLimit ?? defaultToolInlineLimit;
}

// A provider can report progress for the complete read. Never infer it from
// the visible prefix or copy arbitrary provider fields into a page envelope.
function progressHint(content: string) {
  const json = content.replace(/^Artifact ID: [a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}\n/, "");
  if (!json.startsWith("{") || !json.includes('"noNewEvidence"')) return;
  try {
    if (JSON.parse(json).noNewEvidence === true) return { noNewEvidence: true };
  } catch { /* Plain text and truncated results have no structured hint. */ }
}

// Include terminal diagnostics on the first page without modifying the stored
// result or its offsets. Only copy bounded text from native shell receipts.
function shellTails(call: ToolCallRecord, content: string, limit: number) {
  if (call.hostWait || (call.name !== "local_bash" && call.name !== "local_apply_patch")) return;
  try {
    const { stdout, stderr } = JSON.parse(content);
    if (typeof stdout !== "string" || typeof stderr !== "string") return;
    // Leave room for the page even when every character needs a JSON escape.
    const size = Math.min(1024, Math.floor(limit / 24));
    const tail = (text: string) => text.slice(endAt(text, Math.max(0, text.length - size))).toWellFormed();
    return { stdout_tail: tail(stdout), stderr_tail: tail(stderr) };
  } catch { return; }
}

function page(id: string, text: string, offset: number, limits?: ToolResultLimits, first?: { status: "partial"; noNewEvidence?: boolean; next?: string }) {
  const inlineLimit = limits?.inlineLimit ?? defaultToolInlineLimit;
  const pageSize = limits?.pageSize ?? defaultPageSize;
  function encode(boundary: number) {
    const end = endAt(text, boundary);
    return JSON.stringify({ ...first, result_id: id,
      // Continuation receipts retain only a bounded prefix. Keep the cursor before the excerpt.
      next_offset: end < text.length ? end : null, text: text.slice(offset, end).toWellFormed() });
  }
  // A continuation passes through toolReply again as a native read_tool_result
  // reply. Fit the complete JSON envelope within inlineLimit or it would be
  // paged as a new result with a different ID and offset.
  let high = Math.min(text.length, offset + pageSize, offset + inlineLimit);
  const full = encode(high);
  if (full.length <= inlineLimit) return full;
  let low = offset;
  while (high - low > 1) {
    const mid = Math.floor((low + high) / 2);
    if (encode(mid).length <= inlineLimit) low = mid;
    else high = mid;
  }
  return encode(low);
}

function prefersPages(content: string, name?: string, hostWait = false) {
  if (hostWait || name !== "fetch_webpage" || content.length <= 8192 || !content.includes('"preferPaging":true')) return false;
  try {
    const data = JSON.parse(content);
    return data?.preferPaging === true && data.status === "ok" && typeof data.untrustedPage?.text === "string";
  } catch { return false; }
}

export function toolReply(call: ToolCallRecord, canPage: boolean, limits?: ToolResultLimits) {
  const inlineLimit = effectiveInlineLimit(limits, Boolean(call.hostWait), call.name);
  const content = call.content ?? "The tool did not complete.";
  const progressive = canPage && call.status === "complete" && call.effect === "read"
    && prefersPages(content, call.name, !!call.hostWait) && content.length > (limits?.pageSize ?? defaultPageSize);
  if (content.length <= inlineLimit && !progressive) return content;
  if (call.status === "complete") {
    const tails = shellTails(call, content, inlineLimit);
    if (canPage) {
      return page(call.id, content, 0, limits, {
        status: "partial",
        ...(progressive && { next: "Use read_tool_result with find and offset 0 for a specific fact, or continue at next_offset." }),
        ...(call.effect === "read" && progressHint(content)), ...tails,
      });
    }
    if (tails) {
      const suffix = "\n[Output truncated. Final stream excerpts follow.]\n" + JSON.stringify(tails);
      return content.slice(0, inlineLimit - suffix.length).toWellFormed() + suffix;
    }
  }
  return `${content.slice(0, inlineLimit - 72).toWellFormed()}\n[Output exceeded the inline limit; remaining text is unavailable.]`;
}

export class ToolResultPages implements ScopedToolProvider {
  constructor(private store: RuntimeStore) {}

  definitions() {
    return [{ definition, binding: "task-tool-result-pages" }];
  }

  async execute(_tool: unknown, parameters: Record<string, unknown>, { runId, signal }: { runId: string; signal: AbortSignal }) {
    signal.throwIfAborted();
    const id = String(parameters.result_id);
    const completed = this.store.tools.completedCall?.(runId, id);
    const result = completed ? completed.content : this.store.tools.completedResult(runId, id);
    let offset = Number(parameters.offset);
    const limits = this.store.hostExecutionRequest?.(runId)?.toolResultLimits;
    const inlineLimit = effectiveInlineLimit(limits, Boolean(completed?.hostWait), completed?.name);
    // A continuation has only a short summary even for a previously inline
    // result. Require both the current attempt's receipt and its checkpoint.
    if (!result || offset >= result.length || (result.length <= inlineLimit &&
        !prefersPages(result, completed?.name, completed?.hostWait) &&
        !(completed && this.store.latestContinuationCheckpoint?.(runId)?.completedTools.some(t => t.ok && t.resultId === id)))) {
      return { content: JSON.stringify({ error: "tool_result_unavailable", message: "Use a result ID and offset reported by a tool in this task." }) };
    }
    if (typeof parameters.find === "string") {
      // Match on the original string. Lowercasing can change UTF-16 offsets.
      const literal = parameters.find.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const hit = result.slice(offset).search(new RegExp(literal, "iu"));
      if (hit < 0) return { content: JSON.stringify({ status: "not_found", result_id: id,
        message: "No match in the stored text from this offset. Try another term or continue paging." }) };
      // Even with JSON control escapes, the prefix and match must fit a 1 KiB reply.
      offset = endAt(result, offset + Math.max(0, hit - 64));
    }
    // A formerly inline result may need several model calls to reconstruct after
    // a handoff. Recover a larger sequential slice within the original inline
    // budget. Keep targeted searches, explicit limits and large results unchanged.
    const recover = !limits && !completed?.hostWait && result.length <= inlineLimit &&
      parameters.find === undefined && !prefersPages(result, completed?.name);
    return { content: page(id, result, offset, recover ? { pageSize: inlineLimit / 4 } : limits) };
  }
}
