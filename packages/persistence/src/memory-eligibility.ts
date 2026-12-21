// These are candidate signals only. The native extractor decides whether the
// owner's exact statement is durable. Never learn a mixed temporary exception.
const personal = /^(?:我|本人|我的|我们约定|已约定|I\b|I'm\b|my\b|we agreed\b|our default\b)/iu;
const ongoing = /^(?:以后|今后|从现在起|默认|请默认|每次|一直|别再|不要再|之前说错|更正|改用|actually\b|from now on\b|correction\b|(?:please )?(?:always|never|by default)\b)/iu;
const temporary = /[?？]|(?:这次|本次|仅限|暂时|今天|如果|假设|假如|比如|例如)|\b(?:if|suppose|imagine|just this|this time|for now|today|temporarily|for example)\b/iu;
const sensitive = /(?:api[ _-]?key|secret|password|passphrase|access[ _-]?token|private[ _-]?key|验证码|密钥|密码|令牌|\b(?:gh[pousr]_|sk-|ak_)[\w-]{8,}|[\p{L}\p{N}_-]{40,}|\x60{3})/iu;

export function safeMemoryReviewText(text: string): boolean {
  return !sensitive.test(text) && !/\[HX-/i.test(text);
}

export function eligibleStatements(message: string): string[] {
  if (message.length > 2_000 || !safeMemoryReviewText(message)) return [];
  return message.split(/(?<=[。！？.!?])(?:\s+|(?=[\p{Script=Han}]))|\r?\n/u).map((text) => text.trim())
    .filter((text) => text.length <= 400 && !temporary.test(text) && (personal.test(text) || ongoing.test(text))).slice(0, 5);
}
