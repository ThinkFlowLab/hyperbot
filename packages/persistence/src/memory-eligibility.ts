import type { GroupMessage } from "@hyperbot/contracts";

const sensitive = /(?:api[ _-]?key|secret|password|passphrase|access[ _-]?token|private[ _-]?key|验证码|密钥|密码|令牌|\b(?:gh[pousr]_|sk-|ak_)[\w-]{8,}|[\p{L}\p{N}_-]{40,}|\x60{3})/iu;

export function safeMemoryReviewText(text: string): boolean {
  return !sensitive.test(text) && !/\[HX-/i.test(text);
}

const confidential = /(?:口令|保密|私密|不要.{0,8}(?:记|保存|分享)|别记|禁止.{0,6}(?:保存|分享)|\b(?:confidential|private|passcode|do not (?:save|share|remember)|don't (?:save|share|remember))\b)/iu;

// Strip only a leading address of the selected recorder, never a mention
// inside the statement. The conversation keeps the original message.
export function groupStatement(text: string, recorderName: string): string {
  const input = text.trimStart();
  const name = recorderName.trim();
  if (!name || !(input.startsWith("@") || input.startsWith("＠"))
    || input.slice(1, name.length + 1).toLowerCase() !== name.toLowerCase()) return text;
  const tail = input.slice(name.length + 1);
  const rest = tail.trimStart();
  if (rest && ",，、:：".includes(rest[0])) return rest.slice(1).trimStart();
  return rest === tail ? text : rest;
}

// Keep the full turn together. Truncating a sentence or dropping the last
// record could remove a qualification or a refusal to retain information.
const sentences = new Intl.Segmenter("und", { granularity: "sentence" });

export function eligibleStatements(message: string, group = false): string[] {
  if (message.length > 2_000 || !safeMemoryReviewText(message) || (group && confidential.test(message))) return [];
  const records = Array.from(sentences.segment(message), part => part.segment.trim()).filter(Boolean);
  return records.length <= 5 && records.every(text => text.length <= 400) ? records : [];
}

// Newest first. Never cross an inaccessible record to find an older proposal.
// Only Agent Core can determine whether these turns form a decision.
export function groupEvidence(current: GroupMessage, history: GroupMessage[], member: (id: string) => boolean) {
  const prior: { id: string; text: string }[] = [];
  for (const message of history.slice(0, 8)) {
    const age = Date.parse(current.at) - Date.parse(message.at);
    if (!Number.isFinite(age) || age < 0 || age > 15 * 60_000 || message.groupId !== current.groupId) break;
    if (message.authorKind === "bot") continue;
    if (message.authorKind !== "user" || message.authorSubjectKind || !member(message.authorId) || message.replyTo
      || message.artifacts?.length || (message.source && message.source !== "chat")) break;
    const text = message.text.trim();
    if (!text || text.length > 400 || !safeMemoryReviewText(text) || confidential.test(text)) break;
    prior.push({ id: message.id, text });
    if (prior.length === 4) break;
  }
  return prior;
}
