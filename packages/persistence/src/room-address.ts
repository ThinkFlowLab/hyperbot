import type { MessageRouter } from "@hyperbot/core";

const separator = /^(?:$|[\s,，、:：!?！？。.;；])/u;
const invitationStart = /(?:^|[。！？!?；;])\s*(?:(?:有请|请|麻烦|please)\s*)?$/iu;
const broadcast = /^(?:everyone|all|所有人|全体成员)(?=$|[\s,，、:：!?！？。.;；])/iu;

// Parse addresses only in ordinary prose. A teammate can invite someone with
// a direct address at the start of a line or sentence. Examples, links and quoted speech are inert.
export const roomAddresses: NonNullable<MessageRouter["addresses"]> = (text, members, author) =>
  addresses(text, members, author, false);

export function explicitBotAddresses(text: string, members: readonly { id: string; name: string }[]) {
  return addresses(text, members, "bot", true);
}

// Prefer a unique exact spelling. A case-insensitive fallback is safe only
// when it identifies a single member. Never break ties by roster position.
export function roomMember<T extends { name: string }>(members: readonly T[], name: string) {
  const exact = members.filter(m => m.name.trim() === name);
  if (exact.length) return exact.length === 1 ? exact[0] : undefined;
  const folded = members.filter(m => m.name.trim().toLowerCase() === name.toLowerCase());
  return folded.length === 1 ? folded[0] : undefined;
}

function addresses(text: string, members: readonly { id: string; name: string }[], author: "bot" | "user", explicit: boolean) {
  const ids = new Set<string>();
  const names = members.map(({ id, name }) => ({ id, name: name.trim() }))
    .filter(({ name }) => name).sort((a, b) => b.name.length - a.name.length);
  const { addressedText } = roomProse(text);
  for (const line of addressedText.split("\n")) {
    if (/^\s*>|^ {4}/.test(line)) continue;
    const input = line.trim();
    let identified = false;
    if (author === "bot") {
      // A model may repeat the exact roster identifier as part of a direct address.
      for (const { id, name } of names) {
        if (explicit && !/^[@＠]/u.test(input)) continue;
        const bare = input.replace(/^[@＠]/u, "");
        if (!bare.toLowerCase().startsWith(name.toLowerCase())) continue;
        const suffix = bare.slice(name.length).trimStart().toLowerCase();
        if (["(" + id.toLowerCase() + ")", "（" + id.toLowerCase() + "）"].some(token =>
          suffix.startsWith(token) && separator.test(suffix.slice(token.length)))) {
          ids.add(id);
          identified = true;
        }
      }
    }
    for (const match of input.matchAll(/(?:^|[\s，、,：:。！？；;!?])([@＠])/gu)) {
      const prefix = input.slice(Math.max(0, match.index - 16), match.index).trim();
      if (author === "bot" && !invitationStart.test(input.slice(0, match.index + match[0].length - 1))) continue;
      if (author === "user" && /(?:用|提及|输入|写出|示例|type|write|example)$/iu.test(prefix)) continue;
      const tail = input.slice(match.index + match[0].length);
      if (broadcast.test(tail)) {
        if (author === "user") return members.slice(0, 8).map(({ id }) => id);
        continue;
      }
      // An explicit roster ID already resolved this leading address.
      if (identified && match.index === 0) continue;
      const folded = tail.toLowerCase();
      const found = names.find(({ name }) => folded.startsWith(name.toLowerCase()) && separator.test(tail.slice(name.length)));
      const member = found && roomMember(names, tail.slice(0, found.name.length));
      if (member) ids.add(member.id);
    }
  }
  if (author === "user" && !ids.size) {
    // A vocative is different from talking about another member in a sentence.
    const input = text.trim();
    const found = names.find(({ name }) => input.toLowerCase().startsWith(name.toLowerCase()) && /^[,，:：]/u.test(input.slice(name.length)));
    const member = found && roomMember(names, input.slice(0, found.name.length));
    if (member) ids.add(member.id);
  }
  return author === "bot" ? [...ids] : [...ids].slice(0, 8);
}

// Keep quoted speech and code out of the audience decision. The speaker
// still receives the original message, including any material to discuss.
function roomProse(text: string) {
  const prose = text.replace(/```[\s\S]*?(?:```|$)|~~~[\s\S]*?(?:~~~|$)|`[^`\n]*`/g, " ");
  const addressedText = prose.replace(/“[^”]*”|「[^」]*」|『[^』]*』|"[^"]*"/gu, " ");
  return { addressedText };
}

export function routingText(text: string): string {
  return roomProse(text).addressedText.split("\n").filter(line => !/^\s*>|^ {4}/.test(line)).join("\n").trim();
}

// Repeating a quoted address verbatim must not turn it into an invitation.
// Match the actual address token, not a bare name used elsewhere in the prose.
export function quotedAddress(input: string, name: string): boolean {
  const mentioned = (text: string) => text.toLowerCase().split(/[@＠]/u).slice(1).some(tail => {
    const key = name.trim().toLowerCase();
    return tail.startsWith(key) && /^(?:$|[\s,，、:：!?！？。.;；”」』"`])/u.test(tail.slice(key.length));
  });
  return mentioned(input) && !mentioned(routingText(input));
}

// An automatic team has one coordinator. Its only dispatch receipt is the
// child committed by completeDelegation. Never resolve a name from output.
// These conservative prose checks reject common false receipts on the
// direct-answer path. They do not decide whether a task needs a specialist.
export function unconfirmedHandoff(text: string): boolean {
  const prose = routingText(text).replace(/\*\*/gu, "");
  for (const sentence of prose.split(/[\n。！？!?；;]|\.\s/u)) {
    const s = sentence.trim().replace(/^[-*•]\s+/u, "");
    if (!s || /^@(?:media|supports|keyframes|layer)\s/iu.test(s)) continue;
    if (/^(?:(?:有请|请|麻烦|please)\s*)?[@＠][\p{L}\p{N}_-]+(?:[，,:：、]|\s)\s*\S/iu.test(s)) return true;
    if (/^(?:我(?:们)?|系统|本次任务|该任务|任务)?(?:已经|已)(?:成功)?(?:派单|派工|委派|转交给|分派给|交给了?(?:队友|助手|专家)|安排(?:了)?(?:队友|助手|专家)|将.{0,48}(?:委派|派发|转交)给)/u.test(s)
        || /^(?:队友|助手|专家)(?:已|已经)(?:接单|接手|接受任务)/u.test(s)) return true;
    if (/^(?:i|we)(?:(?:'|’)ve| have)? (?:already )?(?:delegated|handed off|assigned) (?:this|the (?:task|request|review)|it)\b/iu.test(s)
        || /^(?:this|the) (?:task|request|review) (?:has been|was|is) (?:delegated|assigned|handed off)\b/iu.test(s)) return true;
  }
  return false;
}
