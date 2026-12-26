import { type Memory } from "@hyperbot/contracts";
import type { MemoryRetriever, MemoryStore, ToolScope } from "@hyperbot/core";

export const memoryText = (text: string): string => text.slice(0, 1_000).toWellFormed();

type References = readonly { id: string; version: number }[];
const turnCache = new WeakMap<MemoryStore, Map<string, { search: MemoryRetriever["semanticCandidates"]; refs: References }>>();

export async function semanticHits(retriever: MemoryRetriever, memories: MemoryStore, scope: ToolScope,
  query: string, visibility: Memory["visibility"] | undefined, signal: AbortSignal, scoped = false): Promise<Memory[]> {
  if (!retriever.semanticCandidates) return [];
  const timeout = AbortSignal.any([signal, AbortSignal.timeout(1500)]);
  try {
    signal.throwIfAborted();
    const revision = memories.memoryRevision?.();
    const key = JSON.stringify([scope.runId, scope.userId, scope.appId, scope.botId, scope.groupId, scoped, visibility, query, revision]);
    const cache = turnCache.get(memories) ?? new Map<string, { search: MemoryRetriever["semanticCandidates"]; refs: References }>();
    const cached = revision === undefined ? undefined : cache.get(key);
    const refs: References = cached?.search === retriever.semanticCandidates ? cached.refs : await Promise.race([
      retriever.semanticCandidates({ botId: scope.botId, groupId: scope.groupId, query, visibility, signal: timeout, ...(scoped && { scopedGroupMemory: true }) }),
      new Promise<never>((_, reject) => timeout.addEventListener("abort", () => reject(timeout.reason), { once: true })),
    ]);
    if (revision !== undefined && !cached && Array.isArray(refs)) {
      if (cache.size >= 64) cache.delete(cache.keys().next().value!);
      cache.set(key, { search: retriever.semanticCandidates, refs: refs.slice(0, 20).map(({ id, version }) => ({ id, version })) });
      turnCache.set(memories, cache);
    }
    return refs.slice(0, 20).flatMap(ref => memories.findMemories(scope.botId, ref.id)
      .filter(m => inMemoryScope(m, scope.groupId, scoped) && m.id === ref.id && m.botId === scope.botId && m.version === ref.version && (!visibility || m.visibility === visibility)));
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

export function fuseMemoryRankings(rankings: readonly (readonly (readonly [string, string])[])[], candidates: readonly Memory[],
  queries: readonly string[], searchLimit?: number): Map<string, string> {
  const byId = new Map<string, Memory>();
  for (const entry of candidates) if (!byId.has(entry.id)) byId.set(entry.id, entry);
  const scores = new Map<string, number>();
  for (const ranking of rankings) {
    const seen = new Set<string>();
    let index = 0;
    for (const [, id] of ranking) {
      if (seen.has(id)) continue;
      seen.add(id);
      scores.set(id, (scores.get(id) ?? 0) + 1 / (60 + index++));
    }
  }
  if (!scores.size) return new Map<string, string>();
  const pinned = [...byId.values()].filter(c => c.pinned).slice(0, 2).map(c => c.id);
  const order = [...pinned, ...[...scores.keys()].sort((a, b) => scores.get(b)! - scores.get(a)!)];
  const distinct = new Map<string, Memory>();
  for (const id of order) {
    const candidate = byId.get(id);
    if (!candidate) continue;
    const text = memoryText(candidate.text);
    if (!distinct.has(text)) distinct.set(text, candidate);
    if (distinct.size === 5 && (!searchLimit || searchLimit === 1)) break;
  }
  const ranked = [...distinct.values()];
  if (searchLimit) diversifySearch(queries.join(" "), ranked, searchLimit);
  return new Map(ranked.slice(0, 5).map(entry => [memoryText(entry.text), entry.id]));
}

const normalize = (text: string) => text.normalize("NFKC").toLowerCase();
const candidateLimit = 128; // Agent Core's memory ranking request accepts up to 128 documents.
const hanRunsRe = /\p{Script=Han}+/gu;
const wordTokensRe = /[\p{L}\p{N}]+/gu;

function addHanRunBigrams(run: string, target: Set<string>): void {
  if (run.length < 2) return;
  let prevStart = 0;
  let prevEnd = run.codePointAt(0)! > 0xffff ? 2 : 1;
  while (prevEnd < run.length) {
    const nextEnd = prevEnd + (run.codePointAt(prevEnd)! > 0xffff ? 2 : 1);
    target.add(run.slice(prevStart, nextEnd));
    prevStart = prevEnd;
    prevEnd = nextEnd;
  }
}

function tokens(phrase: string) {
  const words = phrase.replace(hanRunsRe, " ").match(wordTokensRe);
  const result = new Set<string>(words ?? undefined);
  const runs = phrase.match(hanRunsRe);
  if (runs) {
    for (let i = 0; i < runs.length; i++) addHanRunBigrams(runs[i]!, result);
  }
  return result;
}

// Group overlapping Han bigrams under their parent run so a single long Chinese
// compound cannot crowd out candidates covering more distinct query terms.
function queryUnits(phrase: string): string[][] {
  const units: string[][] = [];
  const seen = new Set<string>();
  const words = phrase.replace(hanRunsRe, " ").match(wordTokensRe) ?? [];
  for (const word of words) {
    if (seen.has(word)) continue;
    seen.add(word);
    units.push([word]);
  }
  const hanRuns = phrase.match(hanRunsRe) ?? [];
  for (const run of hanRuns) {
    if (seen.has(run)) continue;
    seen.add(run);
    const pairs = new Set<string>();
    addHanRunBigrams(run, pairs);
    if (pairs.size > 0) units.push([...pairs]);
    else units.push([run]);
  }
  return units;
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

export function searchCandidates(query: string, entries: Iterable<Memory>, botId: string, sharedOnly: boolean, groupId?: string | null, preservePins = false, scoped = false) {
  const phrase = normalize(query);
  const terms = [...tokens(phrase)];
  const units = queryUnits(phrase);
  const best: { entry: Memory; bucket: number; score: number }[] = [];
  function trim() {
    best.sort((a, b) => b.bucket - a.bucket || b.score - a.score);
    if (best.length > candidateLimit) best.length = candidateLimit;
  }
  const termCount = terms.length;
  const unitCount = units.length;
  for (const entry of entries) {
    if (!inMemoryScope(entry, groupId, scoped) || entry.botId !== botId || (sharedOnly && entry.visibility !== "shared")) continue;
    const raw = entry.tags.length ? entry.text + "\n" + entry.tags.join("\n") : entry.text;
    const text = normalize(raw);
    let score = text.includes(phrase) ? termCount + 1 : 0;
    for (let i = 0; i < termCount; i++) {
      if (text.includes(terms[i]!)) score++;
    }
    if (!score) continue;
    let covered = 0;
    for (let u = 0; u < unitCount; u++) {
      const unit = units[u]!;
      for (let s = 0; s < unit.length; s++) {
        if (text.includes(unit[s]!)) { covered++; break; }
      }
    }
    const bucket = unitCount ? Math.floor((covered / unitCount) * 4) : 0;
    best.push({ entry, bucket, score });
    if (best.length === candidateLimit * 2) trim();
  }
  trim();
  return best.map(({ entry }) => preservePins ? entry : { ...entry, pinned: false });
}

// Scoped deployments retain legacy global grants for management only.
export function inMemoryScope(note: Memory, groupId?: string | null, scoped = false) {
  if (scoped && (groupId ? !note.createdFrom?.groupId : note.visibility !== "private")) return false;
  return inAudience(note, groupId);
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
