type Speaker = { id: string; name: string };

// Additional speakers must have their own instruction. A name in a draft,
// a reference to someone's opinion or an ambiguous name is not an assignment.
const directive = /(?:请|让|交给|点名|有请|邀请|然后|接着|随后|最后|\b(?:ask|have|let|then|invite)\s+)\s*$/iu;
const clause = /[，,。；;：:！？!?\n]\s*$/u;
const action = /^(?:本人|自己|亲自|请|再|来|帮我|负责|根据|指出|检查|点评|评|审|改|写|发|给|提|说|找|补|做|总结|翻译|定稿|答|对|看|确认|to\s|please\s|review\b|write\b|check\b|draft\b|give\b|critique\b|finalize\b)/iu;
const negative = /(?:不要|别让|别请|禁止|不用|不必|无需|不让|\b(?:not|never|don't)\b)/iu;

export function orderedSpeakers(prose: string, names: Speaker[], first: string): string[] {
  const members = new Map<string, string | null>();
  for (const { id, name } of names) members.set(name, members.has(name) ? null : id);
  const positions: { id: string; pos: number }[] = [];
  const order = new Set([first]);
  const text = prose.toLowerCase().replace(/^(?:[ \t]*>| {4}).*$/gm, "");
  if (/示例|例如|假设|如果|\b(?:example|if|unless)\b/iu.test(text)) return [first];
  for (const [name, id] of members) {
    // Match literal names, including multi-word and non-Latin names.
    if (!id || id === first) continue;
    let pos = text.indexOf(name);
    while (pos !== -1) {
      const before = text.slice(Math.max(0, pos - 32), pos);
      const after = text.slice(pos + name.length);
      if (!negative.test(before) && !/^[\p{Script=Latin}\d_]/u.test(after) && (directive.test(before) || clause.test(before))
          && action.test(after.replace(/^[\s，,：:]+/u, ""))) {
        positions.push({ id, pos });
        break;
      }
      pos = text.indexOf(name, pos + name.length);
    }
  }
  for (const { id } of positions.sort((a, b) => a.pos - b.pos)) order.add(id);
  // A single recipient may need a private task summary or selected files.
  // Leave that transfer to the authorized handoff tool.
  return order.size >= 3 && order.size <= 8 ? [...order] : [first];
}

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
