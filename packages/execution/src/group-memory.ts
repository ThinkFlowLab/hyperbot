import type { Memory } from "@hyperbot/contracts";
import { memoryIndexTerms, type MemoryRetriever, type MemoryStore, type ToolScope } from "@hyperbot/core";
import { inAudience } from "@hyperbot/memory";
import type { RuntimeStore } from "@hyperbot/persistence";
import { withDeadline } from "@hyperbot/runtime";

function canRead(store: RuntimeStore, scope: ToolScope) {
  const { groupId, botId, userId } = scope;
  return !!groupId && !scope.triggerSource && !scope.hostExecution && store.memoryEnabled(botId)
    && store.groups.hasMember(groupId, "user", userId) && store.groups.hasMember(groupId, "bot", botId);
}

function sharedIn(note: Memory, author: string, group: string) {
  return note.botId === author && note.visibility === "shared" && note.createdFrom.groupId === group
    && inAudience(note, group);
}

// Cross-Bot references carry a revision so paused runs cannot silently change sources.
function reference(note: Pick<Memory, "botId" | "id" | "version">) {
  return "group-note:" + JSON.stringify([note.botId, note.id, note.version]);
}

export function resolveNote(store: RuntimeStore, memories: MemoryStore, retriever: MemoryRetriever,
                            scope: ToolScope, id: string): Memory[] {
  if (!id.startsWith("group-note:")) return memories.findMemories(scope.botId, id).filter(note => note.botId === scope.botId);
  const groupId = scope.groupId;
  if ((!retriever.rankGroup && !retriever.groupReferences) || !groupId || !canRead(store, scope)) return [];
  let parts: unknown;
  try { parts = JSON.parse(id.slice("group-note:".length)); } catch { return []; }
  if (!Array.isArray(parts) || parts.length !== 3) return [];
  const [author, key, version] = parts;
  if (typeof author !== "string" || typeof key !== "string" || author === scope.botId) return [];
  return memories.findMemories(author, key)
    .filter(note => sharedIn(note, author, groupId) && note.id === key && note.version === version && reference(note) === id
      && (note.createdFrom.ownership === "group" ||
        (store.groups.hasMember(groupId, "bot", author) && store.memoryEnabled(author))))
    .map(note => ({ ...note, id, pinned: false }));
}

export async function groupHits(store: RuntimeStore, memories: MemoryStore, retriever: MemoryRetriever,
                                scope: ToolScope, query: string, signal: AbortSignal): Promise<Memory[]> {
  signal.throwIfAborted();
  try {
    return await collectGroupHits(store, memories, retriever, scope, query, signal);
  } catch {
    signal.throwIfAborted();
    return [];
  }
}

async function collectGroupHits(store: RuntimeStore, memories: MemoryStore, retriever: MemoryRetriever,
                                scope: ToolScope, query: string, signal: AbortSignal): Promise<Memory[]> {
  const { groupId, botId } = scope;
  if ((!retriever.rankGroup && !retriever.groupReferences) || !groupId || !canRead(store, scope)) return [];
  if (retriever.groupReferences) {
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(3000)]);
    try {
      const refs = await withDeadline(retriever.groupReferences({ groupId, query, signal: deadline }), deadline);
      signal.throwIfAborted();
      // Preserve the first semantic hit. A complementary record from a different
      // publisher must cover the entire lexical query to justify extra context.
      const terms = memoryIndexTerms(query);
      const selected: Memory[] = [];
      for (const ref of refs.slice(0, 20)) {
        if (selected[0]?.botId === ref.botId) continue;
        const [note] = resolveNote(store, memories, retriever, scope, reference(ref));
        if (!note) continue;
        if (selected.length) {
          const words = new Set(memoryIndexTerms([note.text, ...note.tags].join(" ")));
          if (!terms.length || !terms.every(term => words.has(term))) continue;
        }
        selected.push(note);
        if (selected.length === 2) break;
      }
      return selected;
    } catch { signal.throwIfAborted(); }
    return [];
  }
  if (!retriever.rankGroup) return [];
  const candidates: Memory[] = [];
  const publishers = store.groups.botIds(groupId).filter(author => author !== botId && store.memoryEnabled(author));
  if (retriever.groupCandidateSource === "lexical" && memories.searchGroupMemories) {
    const allowed = new Set(publishers);
    for (const note of memories.searchGroupMemories(groupId, publishers, query)) {
      if (note.botId !== botId && (allowed.has(note.botId) || note.createdFrom.ownership === "group")
        && sharedIn(note, note.botId, groupId)) candidates.push(note);
      if (candidates.length === 128) break;
    }
  } else {
    for (const note of memories.groupDecisions?.(groupId, query) ?? []) {
      if (note.botId !== botId && sharedIn(note, note.botId, groupId)) candidates.push(note);
    }
    for (const author of publishers) {
      if (candidates.length >= 32) break;
      signal.throwIfAborted();
      const notes = memories.recallCandidates?.(author, query, 100, "shared", groupId)
        ?? memories.listMemories(author, 100, "shared");
      for (const note of notes) {
        if (sharedIn(note, author, groupId) && !candidates.some(hit => hit.id === note.id)) candidates.push(note);
        if (candidates.length >= 32) break;
      }
    }
  }
  if (!candidates.length) return [];
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(3000)]);
  try {
    const indices = await withDeadline(retriever.rankGroup({ groupId, botId, query, signal: deadline,
      notes: candidates.map(({ botId, text, tags }) => ({ botId, text, tags: [...tags] })) }), deadline);
    signal.throwIfAborted();
    if (!Array.isArray(indices)) return [];
    return [...new Set(indices.slice(0, 5))].flatMap(i => Number.isInteger(i) && candidates[i]
      ? resolveNote(store, memories, retriever, scope, reference(candidates[i])) : []);
  } catch {
    signal.throwIfAborted();
    return [];
  }
}
