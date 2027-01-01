import { roomMember } from "./room-address.js";

// A flattened tool request or a replay of the native task envelope is never
// a receipt. Do not execute it, or publish it as an ordinary chat message.
export function containsRoomProtocol(text: string): boolean {
  return /【本次执行】(?:类型|request_id)|【最近群消息】以下是本群|<\s*(?:invoke\s+name\s*=\s*["'“”]?delegate\b|parameter\s+name\s*=\s*["'“”]?(?:bot_id|public_reply|artifact_ids)\b)|<\/?(?:function_calls|tool_calls?)>/iu.test(text);
}

// A literal address is binding. A model may only schedule additional names
// explicitly present in the human's unquoted text. Do not infer their roles here.
const words = new Intl.Segmenter("und", { granularity: "word" });

export function namedPeers(text: string, members: { id: string; name: string }[], first: string) {
  // A compound address (e.g. @Lead Editor) must not invite "Editor".
  const primary = members.find(member => member.id === first)?.name.trim().toLowerCase();
  if (!primary) return [];
  const input = text.replaceAll("＠", "@").split("@").map((part, index) =>
    index && part.toLowerCase().startsWith(primary) ? " " + part.slice(primary.length) : part).join("@");
  const boundaries = new Set(Array.from(words.segment(input), part => part.index));
  boundaries.add(input.length);
  return members.filter(({ id, name }) => {
    const key = name.trim();
    return id !== first && key && [...boundaries].some(start => {
      const candidate = input.slice(start, start + key.length);
      return boundaries.has(start + key.length) && candidate.toLowerCase() === key.toLowerCase()
        && roomMember(members, candidate)?.id === id;
    });
  }).map(member => member.id);
}
