import type { ToolDefinition } from "@hyperbot/contracts";
import type { ScopedToolProvider } from "@hyperbot/core";
import type { RuntimeStore } from "@hyperbot/persistence";
import type { ToolCallRecord } from "@hyperbot/persistence/tool-store";

export const maxStoredToolResult = 128_000;
const defaultPageSize = 3_000;
const defaultInlineLimit = 8_192;
const name = "read_tool_result";

export type ToolResultLimits = { inlineLimit?: number; hostInlineLimit?: number; pageSize?: number };

const definition = {
  name, version: "1", effect: "read",
  description: "Read the next page of a long result from this task. Use the exact result_id and next_offset returned by the previous tool, and stop when next_offset is null.",
  parameters: { type: "object", additionalProperties: false, required: ["result_id", "offset"], properties: {
    result_id: { type: "string", pattern: "^[a-f0-9-]{36}$" },
    offset: { type: "integer", minimum: 0, maximum: maxStoredToolResult },
  } },
} satisfies ToolDefinition;

function endAt(text: string, offset: number) {
  const next = text.charCodeAt(offset);
  return next >= 0xdc00 && next <= 0xdfff ? offset - 1 : offset;
}

function effectiveInlineLimit(limits?: ToolResultLimits, hostTool = false): number {
  return (hostTool ? limits?.hostInlineLimit : undefined) ?? limits?.inlineLimit ?? defaultInlineLimit;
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

function page(id: string, text: string, offset: number, limits?: ToolResultLimits, first?: { status: "partial"; noNewEvidence?: boolean }) {
  const inlineLimit = limits?.inlineLimit ?? defaultInlineLimit;
  const pageSize = limits?.pageSize ?? defaultPageSize;
  function encode(boundary: number) {
    const end = endAt(text, boundary);
    return JSON.stringify({ ...first, result_id: id,
      text: text.slice(offset, end).toWellFormed(), next_offset: end < text.length ? end : null });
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

export function toolReply(call: ToolCallRecord, canPage: boolean, limits?: ToolResultLimits) {
  const inlineLimit = effectiveInlineLimit(limits, Boolean(call.hostWait));
  const content = call.content ?? "The tool did not complete.";
  if (content.length <= inlineLimit) return content;
  if (canPage && call.status === "complete") {
    return page(call.id, content, 0, limits, { status: "partial", ...(call.effect === "read" && progressHint(content)) });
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
    const offset = Number(parameters.offset);
    const limits = this.store.hostExecutionRequest?.(runId)?.toolResultLimits;
    const inlineLimit = effectiveInlineLimit(limits, Boolean(completed?.hostWait));
    return { content: result && result.length > inlineLimit && offset < result.length
      ? page(id, result, offset, limits)
      : JSON.stringify({ error: "tool_result_unavailable", message: "Use a result ID and offset reported by a tool in this task." }) };
  }
}
