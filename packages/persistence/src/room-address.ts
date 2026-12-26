import { orderedSpeakers } from "./room-turn.js";
import type { MessageRouter } from "@hyperbot/core";

const separator = /^(?:$|[\s,，、:：!?！？。.;；])/u;
const inviteAll = /^(?:请)?(?:大家|你们|各位|所有人)[，,\s]*(?:都来|各自|分别|轮流|每人|依次)/u;
const inviteAllEnglish = /^(?:can |could )?(?:each of you|everyone)[,\s]+(?:please |take turns |share |respond |say |give )/iu;
const invitationStart = /(?:^|[。！？!?；;])\s*(?:(?:有请|请|麻烦|please)\s*)?$/iu;
const broadcast = /^(?:everyone|all|所有人|全体成员)(?=$|[\s,，、:：!?！？。.;；])/iu;

// Parse addresses only in ordinary prose. A teammate can invite someone with
// a direct address at the start of a line or sentence. Examples, links and quoted speech are inert.
export const roomAddresses: NonNullable<MessageRouter["addresses"]> = (text, members, author) => {
  const ids = new Set<string>();
  const names = members.map(({ id, name }) => ({ id, name: name.trim().toLowerCase() }))
    .filter(({ name }) => name).sort((a, b) => b.name.length - a.name.length);
  const { prose, addressedText } = roomProse(text);
  for (const line of addressedText.split("\n")) {
    if (/^\s*>|^ {4}/.test(line)) continue;
    const input = line.trim().toLowerCase();
    if (author === "bot") {
      // A model may repeat the exact roster identifier as part of a direct address.
      for (const { id, name } of names) {
        const bare = input.replace(/^[@＠]/u, "");
        if (!bare.startsWith(name)) continue;
        const suffix = bare.slice(name.length).trimStart();
        if (["(" + id.toLowerCase() + ")", "（" + id.toLowerCase() + "）"].some(token =>
          suffix.startsWith(token) && separator.test(suffix.slice(token.length)))) ids.add(id);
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
      const found = names.filter(({ name }) => tail.startsWith(name) && separator.test(tail.slice(name.length)));
      if (found[0] && found[0].name !== found[1]?.name) ids.add(found[0].id);
    }
  }
  if (author === "user" && !ids.size) {
    if (inviteAll.test(text.trim()) || inviteAllEnglish.test(text.trim())) {
      return members.slice(0, 8).map(({ id }) => id);
    }
    // A vocative is different from talking about another member in a sentence.
    const input = text.trim().toLowerCase();
    const found = names.filter(({ name }) => input.startsWith(name) && /^[,，:：]/u.test(input.slice(name.length)));
    if (found.length === 1) ids.add(found[0]!.id);
  }
  if (author === "user" && ids.size === 1) {
    const [first] = ids;
    const leader = names.find(member => member.id === first);
    if (leader && prose.trimStart().toLowerCase().replace(/^[@＠]/u, "").startsWith(leader.name)) {
      return orderedSpeakers(addressedText, names, first);
    }
  }
  return [...ids].slice(0, 8);
};

// Keep quoted speech and code out of the audience decision. The speaker
// still receives the original message, including any material to discuss.
function roomProse(text: string) {
  const prose = text.replace(/```[\s\S]*?(?:```|$)|~~~[\s\S]*?(?:~~~|$)|`[^`\n]*`/g, " ");
  const addressedText = prose.replace(/“[^”]*”|「[^」]*」|『[^』]*』|"[^"]*"/gu, " ");
  return { prose, addressedText };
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
