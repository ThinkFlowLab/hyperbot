// A flattened tool request or a replay of the native task envelope is never
// a receipt. Do not execute it, or publish it as an ordinary chat message.
export function containsRoomProtocol(text: string): boolean {
  if (text.includes("【本次执行】类型") || text.includes("【最近群消息】以下是本群")
    || (text.includes("【本次执行】") && text.toLowerCase().includes("【本次执行】request_id"))) return true;
  if (!text.includes("<")) return false;
  return text.toLowerCase().split("<").slice(1).some(protocolTag);
}

// These are wire delimiters in model output. Human addresses and natural
// language never pass through this check to determine the audience.
function protocolTag(fragment: string) {
  const body = fragment.startsWith("/") ? fragment.slice(1) : fragment;
  for (const token of ["function_calls", "tool_calls", "tool_call"]) {
    if (!body.startsWith(token)) continue;
    const next = body[token.length];
    if (next && (next === ">" || !next.trim() || body.startsWith("/>", token.length))) return true;
  }
  let offset = 0;
  while (body[offset] === "|" || body[offset] === "｜") offset++;
  if (body.startsWith("dsml", offset)) {
    const next = body[offset + 4];
    if (next && (next === "|" || next === "｜" || next === ">" || !next.trim())) return true;
  }

  const tag = fragment.trimStart();
  const element = tag.startsWith("invoke") ? "invoke" : tag.startsWith("parameter") ? "parameter" : undefined;
  if (!element || tag.charAt(element.length).trim()) return false;
  const attribute = tag.slice(element.length).trimStart();
  if (!attribute.startsWith("name")) return false;
  const assignment = attribute.slice(4).trimStart();
  if (!assignment.startsWith("=")) return false;
  let value = assignment.slice(1).trimStart();
  if (['"', "'", "“", "”"].includes(value.charAt(0))) value = value.slice(1);
  const fields = element === "invoke" ? ["delegate"] : ["bot_id", "public_reply", "artifact_ids"];
  return fields.some(field => value.startsWith(field) &&
    (value.length === field.length || !"abcdefghijklmnopqrstuvwxyz0123456789_".includes(value.charAt(field.length))));
}
