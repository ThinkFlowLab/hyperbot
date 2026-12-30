import type { MessageRouter } from "@hyperbot/core";
import { groupAddresses as addresses, roomProse } from "@hyperbot/contracts";
export { roomMember } from "@hyperbot/contracts";

// Parse addresses only in ordinary prose. A teammate can invite someone with
// a direct address at the start of a line or sentence. Examples, links and quoted speech are inert.
export const roomAddresses: NonNullable<MessageRouter["addresses"]> = (text, members, author) =>
  addresses(text, members, author, false);

export function explicitBotAddresses(text: string, members: readonly { id: string; name: string }[]) {
  return addresses(text, members, "bot", true);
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
