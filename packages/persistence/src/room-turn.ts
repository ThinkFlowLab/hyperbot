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

// Only a standalone closing sentence opts into the smaller catalog.
export function requestsTextOnly(text: string) {
  if (/[?？]$/u.test(text)) return false;
  const last = text.split(/[。！？.!?\n]/u).map(part => part.trim()).filter(Boolean).at(-1) ?? "";
  return /^(?:请)?(?:不用|不使用|不要使用|禁止使用|无需)(?:任何)?工具(?:[，,]不访问文件)?$/u.test(last)
    || /^(?:no tools|do not use (?:any )?tools)(?:,? (?:no files|do not access files))?$/iu.test(last);
}

export function requestsRelay(input: string) {
  return /(?:接棒|接力|点名|传递给|\brelay\b|\bpass (?:it |this )?to\b)/iu.test(input)
    && !/(?:不用|不要|禁止|请勿|无需|别).{0,32}(?:点名|接棒|接力|邀请)|\b(?:never|do not|don't) (?:invite|relay|pass)\b/iu.test(input);
}

// A compact reply may put the next request after a comma on the same line.
// Only accept one explicit, imperative address in a human-requested relay.
// This fallback never reopens a previous speaker or chooses a bare name.
export function inlineRelay(input: string, output: string, members: { id: string; name: string }[], sender: string) {
  if (!requestsRelay(input) || (output.match(/[@＠]/gu)?.length ?? 0) !== 1
      || /(?:^\s*[|｜]|[@＠][^\n]*[|｜]|示例|例如|举例|比如|\bexample\b)/imu.test(output)) return [];
  const address = /(?:^|[,，|｜。；;!?！？])\s*(?:请\s*)?[@＠]([^\n]+)/mu.exec(output);
  if (!address) return [];
  const tail = address[1]!;
  // Prefer the longest matching name. Do not split off Chinese characters
  // from a longer member name or accept a prefix of an unrelated word.
  const peer = members.filter(m => tail.startsWith(m.name.trim()))
    .sort((a, b) => b.name.trim().length - a.name.trim().length)[0];
  if (!peer || roomMember(members, peer.name.trim())?.id !== peer.id) return [];
  const suffix = tail.slice(peer.name.trim().length);
  if (!/^(?:[\s，,:：]*(?:接棒|接力|接第[一二三四五六七八九十0-9]+棒)|[\s，,:：]+(?:请|麻烦|please\b|take over\b))/iu.test(suffix)) return [];
  return namedPeers(input, members, sender).includes(peer.id) ? [peer.id] : [];
}
