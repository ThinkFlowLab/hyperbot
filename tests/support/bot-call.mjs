import assert from "node:assert/strict";

export function submittedExecution(calls, start, expected) {
  const first = calls.slice(start).find(call => call.kind === "execution");
  assert(first, "Missing execution for the current submission");
  assert.equal(first.input, expected);
  return first;
}

export function inspect(body) {
  const messages = body.messages ?? [];
  const system = messages.filter(message => message.role === "system").map(message => message.content).join("\n");
  const user = [...messages].reverse().find(message => message.role === "user")?.content;
  let context;
  try { context = JSON.parse(user); } catch { /* Plain user text. */ }
  if (context?.current_request) Object.assign(context, historyOf(messages));
  const kind = system.startsWith("Write a brief opening line") ? "opening"
    : system.includes("Respond with TEXT ONLY") || user?.startsWith?.("CRITICAL: Respond with TEXT ONLY") ? "compaction"
    : JSON.stringify(messages).includes("[HX-1]") ? "memory-extraction"
    : JSON.stringify(messages).includes("## 新信息") ? "memory-review" : "execution";
  return { kind, input: context?.current_request ?? context?.request ?? user, messages, context, thinking: body.thinking?.type };
}

export function historyOf(messages) {
  const block = messages.find(m => m.role === "user" && m.content?.startsWith?.("Historical background only:\n"));
  return block ? JSON.parse(block.content.split("\n")[1]) : {};
}
