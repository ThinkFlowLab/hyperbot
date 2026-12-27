import type { Memory } from "@hyperbot/contracts";
import { KeywordMemories, memoryIndexTerms, memoryKeywordMatcher, type AgentCoreRuntime, type MemoryRetriever } from "@hyperbot/core";

// Keep original identifiers. Add conservative English variants for lexical BM25.
function expand(text: string, limit: number) {
  // Score one preference token on both sides. Retain generic questions
  // without guessing which other words in the question carry a topic.
  text = text.replace(/\b(?:preferences?|preferred|prefer)\b/gi, "preference");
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

const filler = new Set("our group team agreed what which who when is are the a do we how for in on of to and this 群内 本群 团队 小组 约定 什么 哪个 如何 怎么 是否".split(" "));

function groupTerms(input: string) {
  return new Set(memoryIndexTerms(input).filter(term => !filler.has(term)));
}

function groupQueryUnits(input: string): string[][] {
  const text = input.normalize("NFKC").toLowerCase();
  const units: string[][] = [];
  const seen = new Set<string>();
  const words = text.replace(/\p{Script=Han}+/gu, " ").match(/[\p{L}\p{N}]+/gu) ?? [];
  for (const word of words) {
    if (filler.has(word) || seen.has(word)) continue;
    seen.add(word);
    units.push([word]);
  }
  const hanRuns = text.match(/\p{Script=Han}+/gu) ?? [];
  for (const run of hanRuns) {
    if (seen.has(run)) continue;
    seen.add(run);
    const subTerms = [...groupTerms(run)];
    if (subTerms.length) units.push(subTerms);
  }
  return units;
}

export class AgentCoreMemoryRecall implements MemoryRetriever {
  readonly implementation = { id: "agent-core-bm25", version: "1" };
  private readonly keywords = new KeywordMemories();

  constructor(private readonly runtime: Pick<AgentCoreRuntime, "rankMemory">) {}

  readonly groupCandidateSource = "lexical";

  // FTS5 already orders room hits by BM25 and then revision time. Prefer
  // distinct query-term coverage and distinctive terms over boilerplate.
  async rankGroup({ query, notes, signal }: Parameters<NonNullable<MemoryRetriever["rankGroup"]>>[0]) {
    signal.throwIfAborted();
    const terms = groupTerms(query);
    const units = groupQueryUnits(query);
    const matches = notes.map(note => {
      const words = groupTerms([note.text, ...note.tags.filter(tag => tag !== "captured")].join(" "));
      return [...terms].filter(term => words.has(term));
    });
    const frequency = new Map<string, number>();
    for (const row of matches) for (const term of row) frequency.set(term, (frequency.get(term) ?? 0) + 1);
    // When multiple records only match the same generic subset, no evidence
    // distinguishes the subject of the question. Exact broad searches still work.
    const rows = matches.filter(row => row.length);
    if (!rows.length || (rows.length > 1 && frequency.size < terms.size &&
      rows.every(row => row.length === frequency.size))) return [];
    const hits = matches.map((row, index) => {
      const rowSet = new Set(row);
      const covered = units.filter(unit => unit.some(term => rowSet.has(term))).length;
      const bucket = units.length ? Math.floor((covered / units.length) * 4) : 0;
      const score = row.reduce((sum, term) =>
        sum + Math.log(1 + (notes.length - frequency.get(term)! + 0.5) / (frequency.get(term)! + 0.5)), 0);
      return { index, bucket, score };
    }).filter(hit => hit.score > 0).sort((a, b) => b.bucket - a.bucket || b.score - a.score);
    // Leave room for the receiving Bot's own notes. Drop weak partial matches.
    return hits.filter(hit => hit.bucket === hits[0].bucket && hit.score >= hits[0].score * 0.55).slice(0, 3).map(hit => hit.index);
  }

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
    const expanded = expand(query, 8192);
    const ranked = await this.runtime.rankMemory(expanded, documents, signal);
    // Preserve literal matching when the native tokenizer has no overlap, including other writing systems.
    if (!ranked.length) return /^[\x00-\x7F]+$/.test(query) ? pinned.map(({ id }) => id)
      : this.keywords.retrieveIds(query, [...pinned, ...eligible]);
    // A generic preference token alone is weak evidence when the ranker
    // also found the requested topic. Preserve the native order and pins.
    const terms = new Set(memoryIndexTerms(expanded));
    if (ranked.length > 1 && terms.delete("preference") && terms.size) {
      const specific = ranked.filter(i => memoryIndexTerms(documents[i]).some(term => terms.has(term)));
      if (specific.length) return [...pinned.map(({ id }) => id), ...specific.map(i => eligible[i].id)];
    }
    return [...pinned.map(({ id }) => id), ...ranked.map((index) => eligible[index].id)];
  }

  async retrieve(input: string, candidates: readonly Memory[], signal?: AbortSignal): Promise<string[]> {
    const texts = new Map(candidates.map(({ id, text }) => [id, text]));
    return (await this.retrieveIds(input, candidates, signal)).slice(0, 5).map((id) => texts.get(id)!);
  }
}
