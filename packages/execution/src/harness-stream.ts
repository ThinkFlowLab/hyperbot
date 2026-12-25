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
export function harnessPreview(send: (delta: string) => void) {
  let pending = "", started = false, withheld = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  function flush() {
    if (pending && started && !withheld) send(pending);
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
    end(success: boolean) {
      clearTimeout(timer);
      if (success) flush();
      withheld = true;
    },
  };
}
