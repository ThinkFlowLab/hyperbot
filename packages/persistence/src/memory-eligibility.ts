import type { GroupMessage } from "@hyperbot/contracts";

// These are candidate signals only. The selected extractor decides whether the
// owner's exact statement is durable. Never learn a mixed temporary exception.
const personal = /^(?:我|本人|我的|我们约定|已约定|I\b|I'm\b|my\b|we agreed\b|our default\b)/iu;
const ongoing = /^(?:以后|今后|从现在起|默认|请默认|每次|一直|别再|不要再|之前说错|更正|改用|actually\b|from now on\b|correction\b|(?:please )?(?:always|never|by default)\b)/iu;
const temporary = /[?？]|(?:这次|本次|仅限|暂时|今天|如果|假设|假如|比如|例如)|\b(?:if|suppose|imagine|just this|this time|for now|today|temporarily|for example)\b/iu;
const sensitive = /(?:api[ _-]?key|secret|password|passphrase|access[ _-]?token|private[ _-]?key|验证码|密钥|密码|令牌|\b(?:gh[pousr]_|sk-|ak_)[\w-]{8,}|[\p{L}\p{N}_-]{40,}|\x60{3})/iu;

export function safeMemoryReviewText(text: string): boolean {
  return !sensitive.test(text) && !/\[HX-/i.test(text);
}

// An eligible decision must be self-contained. Never share a personal statement just
// because another sentence in the same turn describes an agreement.
const decision = /(?:群规|群内|本群|团队|全组|小组|正式约定|一致决定|我们约定|项目.{0,12}(?:规定|约定|决定)|\b(?:our team|our group|we agreed|team policy|group rule)\b)/iu;
// Only first-person plural declarations qualify here. The extractor still reviews durability.
const agreement = /^(?:我们(?:已经|已)?(?:一致)?(?:决定|同意|确定)|we(?:['’]ve| have)? (?:decided|agreed)\b)/iu;
const groupException = /(?:临时|仅此一次|这一次|\b(?:one[- ]off|just once|this week only)\b)/iu;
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

export function eligibleStatements(message: string, group = false): string[] {
  if (message.length > 2_000 || !safeMemoryReviewText(message) || (group && confidential.test(message))) return [];
  const statements = message.split(/(?<=[。！？.!?])(?:\s+|(?=[\p{Script=Han}]))|\r?\n/u).map((text) => text.trim()).filter(Boolean);
  // Never silently strip unknown context from a candidate. A surrounding
  // instruction can qualify or withdraw consent for the entire turn.
  const candidates: string[] = [];
  for (const text of statements) {
    if (group && (proposal.test(text) || approval.test(text))) return [];
    if (temporary.test(text) || (group && groupException.test(text))) continue;
    if (text.length > 400) return [];
    if (group) {
      if (!(decision.test(text) || agreement.test(text)) || /^(?:我(?!们)|本人|I\b|my\b)/iu.test(text)) return [];
    } else if (!personal.test(text) && !ongoing.test(text)) return [];
    candidates.push(text);
  }
  return candidates.slice(0, 5);
}

// Only a final, affirmative adoption can lift a recent, explicitly public proposal.
// Keep the original value and both message IDs. Do not feed the whole transcript to a model.
const proposal = /^(?:我?(?:提议|建议)[，,:： ]*|(?:I propose|proposal)[:：, ]+)/iu;
const approval = /^(?:(?:大家|我们|团队|本群)?(?:一致)?(?:同意|确认|通过|就这么定了?|就按上述方案执行|按刚才的方案执行)(?:[，, ]*(?:正式)?按(?:刚才|上面|上述)的?方案执行)?|(?:we )?(?:approved?|agreed|confirmed|let's go with that)(?: the proposal)?)[。.!！]?$/iu;
const assent = /^(?:赞同|同意|没问题|支持|好|agreed|ok|yes)[。.!！]?$/iu;

const resolution = /^(?:(?:那就|最终|正式|确定|统一)(?:定在|定为|改为|采用|使用|选用|用|由)|(?:we decided on|final decision:|let's use)\s+)([^。！？.!?\n]{1,100})[。.!]?$/iu;
const topic = /^(?:关于)?([^，。！？,?!\n]{2,80}?)(?:是(?:什么|多少|谁)|定在什么时候|什么时候|怎么定|用哪个|选哪个|由谁负责)[?？]$/u;
const englishTopic = /^(?:what is|who owns|when is) (?:the )?([^,?!\n]{2,80})\?$/iu;
const publicSubject = /(?:团队|小组|群|项目|集体|\b(?:project|team|group)\b)/iu;

export function confirmedProposal(current: GroupMessage, history: () => GroupMessage[], member: (id: string) => boolean) {
  const final = current.text.trim();
  const confirm = approval.test(final);
  const choice = !confirm && resolution.exec(final);
  if (!confirm && !choice) return;
  if (!safeMemoryReviewText(final) || temporary.test(final) || confidential.test(final)
    || /(?:反对|没定|暂不|先别|算了|再议|取消|不采纳|待定|再说|不要|拒绝|不通过|\b(?:reject|cancel|pending)\b)/iu.test(final)) return;
  const evidenceIds = [current.id];
  for (const prior of history().slice(0, 8)) {
    const age = Date.parse(current.at) - Date.parse(prior.at);
    if (!Number.isFinite(age) || age < 0 || age > 15 * 60_000 || prior.groupId !== current.groupId) return;
    if (prior.authorKind === "bot") continue;
    if (prior.authorSubjectKind || !member(prior.authorId) || prior.replyTo || prior.artifacts?.length
      || (prior.source && prior.source !== "chat")) return;
    const raw = prior.text.trim();
    if (assent.test(raw) && evidenceIds.length < 4) { evidenceIds.unshift(prior.id); continue; }
    if (!safeMemoryReviewText(raw) || confidential.test(raw)
      || /[\r\n]|[。.!！].|(?:或者|还是|二选一|\bor\b)/iu.test(raw)) return;
    let value: string;
    if (choice) {
      // Only carry the named subject of a direct question, never a suggested answer.
      const asked = topic.exec(raw)?.[1] ?? englishTopic.exec(raw)?.[1];
      if (!asked || !publicSubject.test(asked) || temporary.test(asked)) return;
      value = asked + " / " + final;
    } else {
      if (!proposal.test(raw) || temporary.test(raw)) return;
      value = raw.replace(proposal, "");
    }
    if (!publicSubject.test(value) || /^(?:我(?!们)|本人|my\b|I\b)/iu.test(value)) return;
    const text = (/\p{Script=Han}/u.test(value) ? "团队正式约定，" : "Our team agreed: ") + value;
    if (eligibleStatements(text, true)[0] !== text) return;
    return { text, evidenceIds: [prior.id, ...evidenceIds] };
  }
}
