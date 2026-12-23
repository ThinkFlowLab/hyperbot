import type { Memory } from "@hyperbot/contracts";
import { KeywordMemories, memoryKeywordMatcher, type AgentCoreRuntime, type MemoryRetriever } from "@hyperbot/core";

// Keep original identifiers. Add conservative English variants for lexical BM25.
function expand(text: string, limit: number) {
  const variants = new Set<string>();
  for (const [raw] of text.matchAll(/\b[a-z]{5,}\b/gi)) {
    const word = raw.toLowerCase();
    if (word.endsWith("ies") && word.length > 6) variants.add(word.slice(0, -3) + "y");
    else if (/[^siu]s$/.test(word)) variants.add(word.slice(0, -1));
    else if (word.endsWith("ation") && word.length >= 10) variants.add(word.slice(0, -5));
    // Only transparent noun stems. Broad suffix stripping would also turn secretary into secret.
    else if (/^(?:budget|diet|element|moment|planet|supplement|complement)ary$/.test(word)) variants.add(word.slice(0, -3));
  }
  return [text, ...variants].join(" ").slice(0, limit).toWellFormed();
}

export class AgentCoreMemoryRecall implements MemoryRetriever {
  readonly implementation = { id: "agent-core-bm25", version: "1" };
  private readonly keywords = new KeywordMemories();

  constructor(private readonly runtime: Pick<AgentCoreRuntime, "rankMemory">) {}

  async retrieveIds(input: string, candidates: readonly Memory[], signal?: AbortSignal): Promise<string[]> {
    const pinned = candidates.filter(({ pinned }) => pinned).slice(0, 2);
    // Native BM25 also scores individual Han characters. Require a word or
    // adjacent pair before ranking. Independent semantic hits bypass this gate.
    const matches = memoryKeywordMatcher(input.normalize("NFKC"));
    const eligible = candidates.filter(entry => !pinned.includes(entry) &&
      (!/\p{Script=Han}/u.test(input) || matches({
        text: entry.text.normalize("NFKC"), tags: entry.tags.map(tag => tag.normalize("NFKC")),
      }))).slice(0, 128);
    if (!eligible.length) return pinned.map(({ id }) => id);
    if (!this.runtime.rankMemory) throw new Error("Runtime does not provide Agent Core memory recall");
    const query = input.normalize("NFKC").slice(0, 8_192).toWellFormed()
      .replace(/^(?:compare|explain|describe|summarize)\s+/i, "")
      .replace(/^(how\s+does\s+.+)\s+work[?.!]*$/i, "$1")
      .replace(/\b(?:a|an|the|of|to|is|are|was|were|be|or|and|for|in|on|at|as|i|me|my|you|your|it|that|this|how|what|when|who|why|does|do|can|with|than)\b/gi, " ")
      .trim();
    if (!query) return pinned.map(({ id }) => id);
    const documents = eligible.map(({ text, tags }) => expand([text, ...tags].join(" ").normalize("NFKC"), 1_536));
    // Avoid scoring both "preferences" and "preference" above the actual topic.
    const specific = query.replace(/\b(?:preferences?|preferred|prefer)\b/gi, " ").trim();
    // Punctuation and request scaffolding alone do not identify a topic.
    const content = specific.replace(/\b(?:did|which|have|has|had|tell|show|give|list|please|could|would|should|may|any|all|about|know|remember|saved|current)\b/gi, " ");
    const topic = /[\p{L}\p{N}]/u.test(content) ? specific : query;
    const ranked = await this.runtime.rankMemory(expand(topic, 8192), documents, signal);
    // Preserve literal matching when the native tokenizer has no overlap, including other writing systems.
    if (!ranked.length) return /^[\x00-\x7F]+$/.test(topic) ? pinned.map(({ id }) => id)
      : this.keywords.retrieveIds(topic, [...pinned, ...eligible]);
    return [...pinned.map(({ id }) => id), ...ranked.map((index) => eligible[index].id)];
  }

  async retrieve(input: string, candidates: readonly Memory[], signal?: AbortSignal): Promise<string[]> {
    const texts = new Map(candidates.map(({ id, text }) => [id, text]));
    return (await this.retrieveIds(input, candidates, signal)).slice(0, 5).map((id) => texts.get(id)!);
  }
}
