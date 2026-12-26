import { inMemoryScope } from "@hyperbot/memory";
import { AgentCoreMemoryRecall } from "@hyperbot/agent-core";
import { agentServices, type MemoryRetriever } from "@hyperbot/core";
import type { HyperbotPlugin } from "@hyperbot/runtime";

export type SemanticSearch = NonNullable<MemoryRetriever["semanticCandidates"]>;

/** Only revision references cross the provider boundary. The host resolves current authorized text. */
export function semanticMemoryPlugin(search: SemanticSearch): HyperbotPlugin {
  return {
    id: "bot-memory-recall", version: "3", requires: [agentServices.runtime], provides: [agentServices.memoryRecall],
    activate(host) {
      const native = new AgentCoreMemoryRecall(host.require(agentServices.runtime));
      host.provide(agentServices.memoryRecall, {
        implementation: { id: "agent-core-hybrid", version: "1" },
        retrieve: native.retrieve.bind(native), retrieveIds: native.retrieveIds.bind(native),
        semanticCandidates: search,
      });
    },
  };
}

export interface MemoryVector {
  id: string;
  version: number;
  vector: readonly number[];
}

/** Small local vector collections can avoid a separate vector database. */
function safeVectorNorm(values: readonly number[]): number {
  let sumSq = 0;
  let hasNonZero = false;
  for (let i = 0; i < values.length; i++) {
    const v = values[i]!;
    if (v !== 0) hasNonZero = true;
    sumSq += v * v;
  }
  if (Number.isFinite(sumSq) && (sumSq > 0 || !hasNonZero)) return Math.sqrt(sumSq);
  // Overflow/underflow/NaN/Infinity fallback matching Math.hypot semantics.
  let max = 0;
  for (let i = 0; i < values.length; i++) {
    const a = Math.abs(values[i]!);
    if (a === Infinity) return Infinity;
    if (Number.isNaN(a)) return NaN;
    if (a > max) max = a;
  }
  if (max === 0) return 0;
  let scaled = 0;
  for (let i = 0; i < values.length; i++) {
    const r = values[i]! / max;
    scaled += r * r;
  }
  return max * Math.sqrt(scaled);
}

export function cosineSearch(embed: (text: string, signal: AbortSignal) => Promise<readonly number[]>,
  vectors: (scope: Parameters<SemanticSearch>[0]) => Iterable<MemoryVector>, threshold = 0.75): SemanticSearch {
  return async scope => {
    const query = await embed(scope.query, scope.signal);
    const dims = query.length;
    const norm = safeVectorNorm(query);
    const hits = [];
    for (const { id, version, vector } of vectors(scope)) {
      scope.signal.throwIfAborted();
      if (!norm || vector.length !== dims) continue;
      let dot = 0;
      let vecNormSq = 0;
      let hasNonZero = false;
      for (let i = 0; i < dims; i++) {
        const v = vector[i]!;
        if (v !== 0) hasNonZero = true;
        dot += v * query[i]!;
        vecNormSq += v * v;
      }
      const vecNorm = Number.isFinite(vecNormSq) && (vecNormSq > 0 || !hasNonZero)
        ? Math.sqrt(vecNormSq)
        : safeVectorNorm(vector);
      const score = dot / (norm * vecNorm);
      if (Number.isFinite(score) && score >= threshold) hits.push({ id, version, score });
    }
    return hits.sort((a,b) => b.score - a.score).slice(0, 20).map(({ id, version }) => ({ id, version }));
  };
}

type BatchEmbed = (texts: string[], signal: AbortSignal) => Promise<readonly (readonly number[])[]>;

/** Opt-in, bounded in-process index. Instantiate once per host, never globally. */
export function indexedSemanticMemoryPlugin(
  service: import("@hyperbot/runtime").PluginService<import("@hyperbot/core").MemoryStore>,
  embed: BatchEmbed, threshold = 0.75,
): HyperbotPlugin {
  if (!Number.isFinite(threshold) || threshold < 0 || threshold > 1) throw new RangeError("Invalid similarity threshold");
  return {
    id: "bot-memory-recall", version: "4", requires: [agentServices.runtime, service], provides: [agentServices.memoryRecall],
    activate(host) {
      const memory = host.require(service);
      const cache = new Map<string, Map<string, MemoryVector>>();
      host.onDispose(() => cache.clear());
      const search: SemanticSearch = async scope => {
        const { botId, groupId, visibility, query, signal } = scope;
        signal.throwIfAborted();
        const key = JSON.stringify([botId, groupId, visibility, scope.scopedGroupMemory]);
        const notes = [];
        for (const note of memory.iterateMemories?.(botId, visibility) ?? memory.listMemories(botId, 512, visibility)) {
          if (note.botId === botId && inMemoryScope(note, groupId, scope.scopedGroupMemory) && (!visibility || note.visibility === visibility)) notes.push(note);
          if (notes.length === 512) break;
        }
        const active = new Map<string, MemoryVector>();
        const pending = notes.filter(m => {
          const prior = cache.get(key)?.get(m.id);
          if (!prior || prior.version !== m.version) return true;
          active.set(m.id, prior);
          return false;
        });
        cache.delete(key);
        if (!notes.length) return [];
        if (cache.size >= 8) cache.delete(cache.keys().next().value!);
        cache.set(key, active);
        const batch = pending.slice(0, 32);
        const vectors = await embed([query, ...batch.map(m => [m.text, ...m.tags].join("\n"))], signal);
        signal.throwIfAborted();
        const [q, ...rows] = vectors;
        if (!q?.length || q.length > 4096 || rows.length !== batch.length
            || vectors.some(v => v.length !== q.length || !v.every(Number.isFinite))) {
          throw new Error("Invalid memory embeddings");
        }
        for (const [i, {id, version}] of batch.entries()) active.set(id, {id, version, vector: [...rows[i]]});
        return cosineSearch(async () => q, () => active.values(), threshold)(scope);
      };
      return semanticMemoryPlugin(search).activate(host);
    },
  };
}
