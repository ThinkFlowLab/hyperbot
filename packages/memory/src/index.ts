import { profileDimensions, type Memory, type MemoryProfile, type ProfileDimension } from "@hyperbot/contracts";
import type { MemoryRetriever, MemoryStore, ToolScope } from "@hyperbot/core";

export const memoryText = (text: string): string => text.slice(0, 1_000).toWellFormed();

type References = readonly { id: string; version: number }[];
const turnCache = new WeakMap<MemoryStore, Map<string, { search: MemoryRetriever["semanticCandidates"]; refs: References }>>();

export async function semanticHits(retriever: MemoryRetriever, memories: MemoryStore, scope: ToolScope,
  query: string, visibility: Memory["visibility"] | undefined, signal: AbortSignal): Promise<Memory[]> {
  if (!retriever.semanticCandidates) return [];
  const timeout = AbortSignal.any([signal, AbortSignal.timeout(1500)]);
  try {
    signal.throwIfAborted();
    const revision = memories.memoryRevision?.();
    const key = JSON.stringify([scope.runId, scope.userId, scope.appId, scope.botId, scope.groupId, visibility, query, revision]);
    const cache = turnCache.get(memories) ?? new Map<string, { search: MemoryRetriever["semanticCandidates"]; refs: References }>();
    const cached = revision === undefined ? undefined : cache.get(key);
    const refs: References = cached?.search === retriever.semanticCandidates ? cached.refs : await Promise.race([
      retriever.semanticCandidates({ botId: scope.botId, groupId: scope.groupId, query, visibility, signal: timeout }),
      new Promise<never>((_, reject) => timeout.addEventListener("abort", () => reject(timeout.reason), { once: true })),
    ]);
    if (revision !== undefined && !cached && Array.isArray(refs)) {
      if (cache.size >= 64) cache.delete(cache.keys().next().value!);
      cache.set(key, { search: retriever.semanticCandidates, refs: refs.slice(0, 20).map(({ id, version }) => ({ id, version })) });
      turnCache.set(memories, cache);
    }
    return refs.slice(0, 20).flatMap(ref => memories.findMemories(scope.botId, ref.id)
      .filter(m => inAudience(m, scope.groupId) && m.id === ref.id && m.botId === scope.botId && m.version === ref.version && (!visibility || m.visibility === visibility)));
  } catch {
    signal.throwIfAborted();
    return [];
  }
}

export async function recallMemories(retriever: MemoryRetriever, input: string, candidates: readonly Memory[],
  signal: AbortSignal, semantic: readonly Memory[] = [], searchLimit?: number) {
  signal.throwIfAborted();
  if (!candidates.length && !semantic.length) return new Map<string, string>();
  const selectIds = retriever.retrieveIds?.bind(retriever);
  const eligible = new Map<string, Memory>();
  for (const entry of [...candidates, ...semantic]) {
    const key = selectIds ? entry.id : entry.text;
    if (!eligible.has(key)) eligible.set(key, entry);
  }
  const available = structuredClone(candidates);
  const selected = !candidates.length ? [] : await (selectIds ? selectIds(input, available, signal) : retriever.retrieve(input, available, signal));
  signal.throwIfAborted();
  if (!Array.isArray(selected)) throw new Error("Invalid memory selection");
  const keyOf = (entry: Memory) => selectIds ? entry.id : entry.text;
  const scores = new Map<string, number>();
  for (const ranking of [selected, semantic.map(keyOf)]) {
    [...new Set(ranking)].forEach((key, index) => scores.set(key, (scores.get(key) ?? 0) + 1 / (60 + index)));
  }
  const order = semantic.length ? [...candidates.filter(c => c.pinned).slice(0, 2).map(keyOf),
    ...[...scores.keys()].sort((a,b) => scores.get(b)! - scores.get(a)!)] : selected;
  const distinct = new Map<string, Memory>();
  for (const key of order) {
    const candidate = eligible.get(key);
    if (!candidate) continue;
    const text = memoryText(candidate.text);
    if (!distinct.has(text)) distinct.set(text, candidate);
    if (distinct.size === 5 && (!searchLimit || searchLimit === 1)) break;
  }
  const ranked = [...distinct.values()];
  if (searchLimit) diversifySearch(input, ranked, searchLimit);
  return new Map(ranked.slice(0, 5).map(entry => [memoryText(entry.text), entry.id]));
}

const normalize = (text: string) => text.normalize("NFKC").toLowerCase();
const candidateLimit = 128; // Agent Core's memory ranking request accepts up to 128 documents.

function tokens(phrase: string) {
  const words = phrase.replace(/\p{Script=Han}+/gu, " ").match(/[\p{L}\p{N}]+/gu) ?? [];
  const pairs = Array.from(phrase.matchAll(/(?=(\p{Script=Han}{2}))/gu), match => match[1]);
  return new Set([...words, ...pairs]);
}

// Keep the leading ranks. If one template fills the entire visible window,
// use its last slot for a ranked note covering a missing part of the query.
function diversifySearch(query: string, ranked: Memory[], limit: number) {
  if (limit < 2 || ranked.length <= limit) return;
  const terms = [...tokens(normalize(query))];
  const noteTerms = (entry: Memory) => tokens(normalize([entry.text, ...entry.tags].join("\n")));
  const first = noteTerms(ranked[0]);
  const covered = terms.filter(term => first.has(term));
  if (!covered.length || covered.length === terms.length) return;
  const missing = terms.filter(term => !first.has(term));
  for (const entry of ranked.slice(1, limit)) {
    const current = noteTerms(entry);
    const shared = [...first].filter(term => current.has(term)).length;
    if (shared < 0.8 * Math.max(first.size, current.size)) return;
    if (missing.some(term => current.has(term))) return;
  }
  for (let i = limit; i < ranked.length; i++) {
    const current = noteTerms(ranked[i]);
    if (missing.some(term => current.has(term)) && covered.some(term => current.has(term))) {
      const [alternative] = ranked.splice(i, 1);
      ranked.splice(limit - 1, 0, alternative);
      return;
    }
  }
}

export function searchCandidates(query: string, entries: Iterable<Memory>, botId: string, sharedOnly: boolean, groupId?: string | null) {
  const phrase = normalize(query);
  const terms = [...tokens(phrase)];
  const best: { entry: Memory; score: number }[] = [];
  function trim() {
    best.sort((a, b) => b.score - a.score);
    if (best.length > candidateLimit) best.length = candidateLimit;
  }
  for (const entry of entries) {
    if (!inAudience(entry, groupId) || entry.botId !== botId || (sharedOnly && entry.visibility !== "shared")) continue;
    const text = normalize([entry.text, ...entry.tags].join("\n"));
    const score = (text.includes(phrase) ? terms.length + 1 : 0) + terms.filter(term => text.includes(term)).length;
    if (!score) continue;
    best.push({ entry, score });
    if (best.length === candidateLimit * 2) trim();
  }
  trim();
  return best.map(({ entry }) => ({ ...entry, pinned: false }));
}

// A group grant never travels to another group or to a private conversation.
// A legacy shared note is deliberately global. Recheck before every delivery.
export function inAudience(note: Memory, groupId?: string | null, includeInactive = false) {
  const fact = note.updatedFrom?.fact ?? note.createdFrom?.fact;
  if (!includeInactive && fact && fact.state !== "current") return false;
  if (groupId && note.visibility !== "shared") return false;
  const audience = note.createdFrom?.groupId;
  return audience === undefined || (audience === groupId && note.visibility === "shared");
}

export function profileDimension(note: Memory): ProfileDimension | undefined {
  return profileDimensions.find(kind => note.tags.includes(`profile-${kind}`));
}

/** Derive an extractive profile from live, versioned sources. No second copy to revoke. */
export function projectMemories(entries: Iterable<Memory>, botId: string, groupId?: string,
  conversationOf?: (runId: string) => string | undefined | null): MemoryProfile {
  const dimensions: MemoryProfile["dimensions"] = [];
  const origins = new Map<string, string>();
  const topics = new Map<string, MemoryProfile["observations"][number]["sources"]>();
  const facts: MemoryProfile["facts"] = [];
  const preferences: MemoryProfile["preferences"] = [];
  for (const note of entries) {
    if (note.botId !== botId || !inAudience(note, groupId, true) || (groupId && note.visibility !== "shared")) continue;
    const { id, version, text } = note;
    const fact = note.updatedFrom.fact ?? note.createdFrom.fact;
    if (fact) facts.push({ id, version, text, fact, recordedAt: note.updatedAt });
    if (fact && fact.state !== "current") continue;
    const runId = note.updatedFrom.runId;
    const chat = runId && conversationOf?.(runId);
    if (chat) origins.set(id, chat);
    const kind = profileDimension(note);
    if (kind) {
      let bucket = dimensions.find(d => d.kind === kind);
      if (!bucket) dimensions.push(bucket = { kind, sources: [] });
      bucket.sources.push({ id, version, text });
    }
    if (kind === "preference" || (!kind && (note.pinned || note.tags.includes("captured")))) preferences.push({ id, version, text });
    for (const topic of new Set(note.tags.map(tag => tag.trim().normalize("NFKC").toLowerCase()))) {
      if (!topic || topic === "captured" || topic.startsWith("profile-")) continue;
      const refs = topics.get(topic) ?? [];
      refs.push({ id, version });
      topics.set(topic, refs);
    }
  }
  const observations = [...topics].filter(([, refs]) => refs.length > 1)
    .map(([topic, sources]) => ({
      topic, sources, conversations: new Set(sources.map(ref => origins.get(ref.id)).filter(Boolean)).size,
    }))
    .sort((a, b) => b.conversations - a.conversations || b.sources.length - a.sources.length);
  facts.sort((a, b) => b.fact.effectiveAt.localeCompare(a.fact.effectiveAt));
  return { dimensions, observations, facts, preferences };
}
