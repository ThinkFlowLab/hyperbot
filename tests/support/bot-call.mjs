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

export function historyPrefix(messages) {
  const start = messages.findIndex(m => m.role === "user" && m.content?.startsWith?.("Historical background only:\n"));
  if (start < 0) return [];
  let end = start + 1;
  while (messages[end]?.role === "user" && messages[end + 1]?.role === "assistant") end += 2;
  return messages.slice(start, end);
}

export function historyOf(messages) {
  const [header, ...pairs] = historyPrefix(messages);
  if (!header) return {};
  const data = header.content.split("\n")[1];
  const prior_turns = [];
  for (let i = 0; i < pairs.length; i += 2) prior_turns.push({ input: pairs[i].content, output: pairs[i + 1].content });
  return { ...(data.startsWith("{") && JSON.parse(data)), prior_turns };
}

// Prefer the other advertised route from the same provider over arbitrary catalog order.
// An explicit selection must never silently fall back to another deployment.
export function summaryRoute({ defaultModelId, models }, configured) {
  const preferred = configured?.trim();
  const alternatives = models.map(({ id }) => id).filter(id => id && id !== defaultModelId);
  if (preferred) {
    assert(alternatives.includes(preferred), "HX-68 requires a distinct configured route in the live catalog");
    return preferred;
  }
  assert(alternatives.length, "A second selectable live model is required for HX-68");
  if (defaultModelId.startsWith("deepseek-")) {
    for (const id of ["deepseek-pro", "deepseek-v4-pro", "deepseek-flash"]) {
      if (alternatives.includes(id)) return id;
    }
  }
  return alternatives[0];
}

export function releaseLabelRequest(stage, label) {
  return `Use only the release record in this message. Do not look up earlier releases. Return just the label, with no explanation or formatting.\n\n${stage} release record\nLabel: ${label}`;
}

export function versionedContext(native, version, foreignSourceId) {
  // Change only the strategy identity. The route owns its budget, layout and checkpoint.
  const policy = Object.create(native);
  policy.version = version;
  if (native.forModel) {
    policy.forModel = async (...args) => versionedContext(await native.forModel(...args), version, foreignSourceId);
  }
  if (foreignSourceId) {
    policy.compact = async (...args) => [
      ...await native.compact(...args), { kind: "source", sourceId: foreignSourceId },
    ];
  }
  return policy;
}

// Report the gap to the next model request, not the contents of either call.
export function rebuildEvidence(calls, model) {
  const count = calls.filter(call => call.kind === "compaction").length;
  const index = calls.findLastIndex(call => call.kind === "compaction");
  if (index < 0) return { count };
  const last = calls[index];
  const next = calls[index + 1];
  return { count, expectedRoute: last.model === model, status: last.status ?? null,
    nextCallMs: next ? next.at - last.at : null };
}
