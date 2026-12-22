type Speaker = { id: string; name: string };

// A flattened tool request or a replay of the native task envelope is never
// a receipt. Do not execute it, or publish it as an ordinary chat message.
export function containsRoomProtocol(text: string): boolean {
  return /【本次执行】(?:类型|request_id)|【最近群消息】以下是本群|<\s*(?:invoke\s+name\s*=\s*["'“”]?delegate\b|parameter\s+name\s*=\s*["'“”]?(?:bot_id|public_reply|artifact_ids)\b)|<\/?(?:function_calls|tool_calls?)>/iu.test(text);
}

export function wantsSilentTransfer(text: string): boolean {
  return /(?:你|自己)(?:不必|不要|不用|无需)(?:再|亲自|自己)?(?:代写|转述|回复|回答|发言|说话)|(?:do not|don't|no need to) (?:reply|respond|paraphrase|speak for)/iu.test(text);
}

// Only a direct request from the human can require another speaker.
// Do not derive a recipient or grant file access from generated prose.
export function requestedSpeaker(input: string, members: readonly Speaker[]): string | undefined {
  if (!wantsSilentTransfer(input) || /[\n`"“「『]|示例|例如|如果|不要让|禁止|别让|不让|\b(?:if|never|example|unless)\b/iu.test(input)) return;
  const command = input.trim().toLowerCase().replace(/^[@＠][^\s，,：:]+[\s，,：:]+/u, "");
  const target = /^(?:(?:麻烦|请)?(?:让|叫|邀请)|请|(?:please )?(?:ask|let|have)\s+)\s*[@＠]?/iu.exec(command);
  if (!target) return;
  const rest = command.slice(target[0].length);
  const matches = members.filter(({ name }) => {
    const key = name.trim().toLowerCase();
    if (!key || !rest.startsWith(key)) return false;
    return /^\s*(?:亲自|本人|自己|直接|发言|回答|回复|说|(?:to )?(?:speak|reply|respond|answer|send)\b)/iu.test(rest.slice(key.length));
  });
  return matches.length === 1 ? matches[0].id : undefined;
}
