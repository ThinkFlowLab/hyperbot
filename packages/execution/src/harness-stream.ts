import { HarnessFailure } from "./harness-types.js";
import type { HarnessTools } from "./harness-tools.js";
import type { HarnessPhase } from "@hyperbot/contracts";

export type Activity = (phase: HarnessPhase) => void;
export type Preview = (delta: string, phase?: "replace") => void;

// Count only progress from this turn, never stderr, replay or MCP heartbeats.
// Active turns have no wall-clock limit. Process retention between turns is separate.
export function nativeTurnDeadline(activity?: Activity, tools?: HarnessTools) {
  const controller = new AbortController();
  const expire = () => controller.abort(new HarnessFailure("local_harness_timeout"));
  const idle = setTimeout(expire, 30 * 60_000).unref();
  let closed = false;
  function progress() {
    if (!closed && !controller.signal.aborted) idle.refresh();
  }
  return {
    signal: controller.signal,
    progress,
    activity(phase: Parameters<Activity>[0]) {
      if (phase !== "retrying") progress();
      activity?.(phase);
    },
    tools: tools && {
      definitions: tools.definitions,
      async call(...args: Parameters<HarnessTools["call"]>) {
        progress();
        const result = await tools.call(...args);
        progress();
        return result;
      },
    },
    close() {
      closed = true;
      clearTimeout(idle);
    },
  };
}

// Project only typed protocol signals. Arguments, stderr, reasoning content,
// tool results and provider-generated status strings never enter the timeline.
export function assistantPhase(id: string, event: ReturnType<typeof JSON.parse>): HarnessPhase | undefined {
  if (event.is_error || event.parent_tool_use_id || event.isReplay) return;
  if (id === "claude") {
    if (event.type === "system" && event.subtype === "api_retry") return "retrying";
    if (event.type !== "stream_event") return;
    if (event.event?.type === "message_start") return "working";
    if (event.event?.content_block?.type === "thinking" || event.event?.delta?.type === "thinking_delta") return "thinking";
  }
  if (id === "pi") {
    if (event.type === "auto_retry_start") return "retrying";
    if (event.type === "turn_start") return "working";
    if (event.type === "message_update" && ["thinking_start", "thinking_delta"].includes(event.assistantMessageEvent?.type))
      return "thinking";
  }
  if (id === "copilot" && event.type === "assistant.reasoning_delta" && !event.data?.parentToolCallId) return "thinking";
  if (id === "opencode" && event.type === "reasoning") return "thinking";
  if (id === "codex" && event.type === "item.started" && event.item?.type === "command_execution") return "command";
}

// Only assistant text may enter the durable run/group preview event log.
export function assistantDelta(id: string, event: ReturnType<typeof JSON.parse>) {
  if (event.is_error || event.parent_tool_use_id || event.isReplay) return;
  switch (id) {
    case "codex":
      if (event.type === "item.completed" && event.item?.type === "agent_message") return event.item.text;
      break;
    case "claude":
      if (event.type === "stream_event" && event.event?.type === "content_block_delta" &&
          event.event.delta?.type === "text_delta") return event.event.delta.text;
      break;
    case "gemini":
      if (event.type === "message" && event.role === "assistant" && event.delta === true) return event.content;
      break;
    case "pi":
      if (event.type === "message_update" && event.assistantMessageEvent?.type === "text_delta")
        return event.assistantMessageEvent.delta;
      break;
    case "copilot":
      if (event.type === "assistant.message_delta" && !event.data?.parentToolCallId) return event.data?.deltaContent;
      break;
    case "opencode":
      if (event.type === "text" && !event.part?.ignored && !event.part?.synthetic) return event.part?.text;
      break;
    case "cursor":
      if (event.type === "assistant" && event.message?.role === "assistant" && Array.isArray(event.message.content)) {
        return event.message.content.filter((part: { type: string }) => part?.type === "text")
          .map((part: { text: string }) => part.text).join("");
      }
      break;
  }
}

// Never stream a potential inline download, including a split Markdown fence.
// Send the first visible delta immediately and batch subsequent SQLite writes.
export function harnessPreview(send: Preview) {
  let pending = "", started = false, withheld = false, replace = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  function flush() {
    if (pending && started && !withheld) {
      send(pending, replace ? "replace" : undefined);
      replace = false;
    }
    pending = "";
  }
  return {
    add(text: unknown) {
      if (withheld || typeof text !== "string" || !text) return;
      pending += text;
      if (!started) {
        const first = pending.trimStart();
        if (!first || first === "`" || first === "``") return;
        if (first.startsWith("{") || first.startsWith("```")) {
          withheld = true;
          return;
        }
        started = true;
        flush();
      }
      timer ??= setTimeout(() => { timer = undefined; flush(); }, 40);
    },
    // Keep the pre-tool preview until the next message has visible text.
    // Re-arm the file guard even if the previous message was plain text.
    next() {
      clearTimeout(timer);
      timer = undefined;
      flush();
      replace ||= started;
      started = withheld = false;
    },
    end(success: boolean) {
      clearTimeout(timer);
      if (success) flush();
      withheld = true;
    },
  };
}
