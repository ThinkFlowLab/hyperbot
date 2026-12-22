import { agentServices, toolServices, type AgentCoreRuntime, type MemoryObservation, type ScopedToolProvider,
  type ToolScope } from "@hyperbot/core";
import { persistenceServices, type RuntimeStore } from "@hyperbot/persistence/ports";
import { safeMemoryReviewText } from "@hyperbot/persistence/memory-eligibility";
import type { HyperbotPlugin } from "@hyperbot/runtime";

const definition = {
  name: "consolidate_sessions", version: "1", effect: "read",
  description: "Compare user statements from multiple prior private chats about one subject. Supply the topic and up to four distinct literal search terms or synonyms. Returns provisional observations with numbered sources and message dates. Verify ambiguous or clipped evidence with read_session_turn. Use search_sessions for assistant replies, a single detail or a broader search.",
  parameters: { type: "object", additionalProperties: false, required: ["topic", "terms"], properties: {
    topic: { type: "string", minLength: 1, maxLength: 512, pattern: "\\S" },
    terms: { type: "array", minItems: 1, maxItems: 4, items: { type: "string", minLength: 1, maxLength: 80, pattern: "\\S" } },
  } },
} as const;

type Source = { id: string; session: string; mentionedAt: string; text: string; clipped?: boolean };

function allowed(store: RuntimeStore, scope: ToolScope) {
  return store.features.enabled("session-search") && store.features.enabled("context-history")
    && store.features.enabled("bot-memory") && store.features.enabled("local-tools")
    && !!scope.conversationId && !scope.groupId && !scope.triggerSource && !scope.hostExecution
    && store.memoryEnabled(scope.botId) && store.historySearchEnabled(scope.botId)
    && store.ownsBot(scope.botId, scope.userId) && !store.isTeamDraft(scope.runId);
}

// Only bounded, authorized owner excerpts enter the ranker or the model. Never include a past assistant's claims.
function collect(store: RuntimeStore, runId: string, terms: string[]) {
  const sources = new Map<string, Source>();
  let truncated = false;
  const lists = terms.map(query => {
    const matches = store.previousTurns(runId, { query, candidates: true });
    if (matches.length > 100) truncated = true;
    return matches.slice(0, 100).filter(turn => turn.input.toLowerCase().includes(query)
      && safeMemoryReviewText(turn.input));
  });
  // Interleave terms so a common first term cannot exhaust the ranker's candidate budget.
  for (let i = 0; i < Math.max(...lists.map(list => list.length)); i++) {
    for (const list of lists) {
      const turn = list[i];
      if (!turn || !("session" in turn) || !turn.session || sources.has(turn.id)) continue;
      sources.set(turn.id, { id: turn.id, session: turn.session, mentionedAt: turn.at, text: turn.input,
        ...("clipped" in turn && turn.clipped && { clipped: true }) });
    }
  }
  return { sources, truncated };
}

async function select(rows: Source[], topic: string, runtime: AgentCoreRuntime | undefined, signal: AbortSignal) {
  const pool = rows.slice(0, 128);
  let order: number[] = [];
  if (pool.length > 12 && runtime?.rankMemory) {
    try { order = await runtime.rankMemory(topic, pool.map(t => t.text), signal); }
    catch { signal.throwIfAborted(); }
  }
  const ranked = [...new Set([...order, ...pool.keys()])].map(i => pool[i]).filter(Boolean);
  const sessions = new Set<string>();
  const first: Source[] = [], rest: Source[] = [];
  for (const source of ranked) {
    (sessions.has(source.session) ? rest : first).push(source);
    sessions.add(source.session);
  }
  let remaining = 5400;
  const evidence: Source[] = [];
  for (const row of [...first, ...rest]) {
    const cost = JSON.stringify(row).length + 24;
    if (cost > remaining) continue;
    remaining -= cost;
    evidence.push(row);
    if (evidence.length === 12) break;
  }
  return evidence.sort((a, b) => a.mentionedAt.localeCompare(b.mentionedAt));
}

export const sessionConsolidationPlugin: HyperbotPlugin = {
  id: "session-consolidation", version: "1", requires: [persistenceServices.store], optional: [agentServices.runtime],
  contributes: [toolServices.scoped],
  activate(host) {
    const store = host.require(persistenceServices.store);
    const runtime = host.get(agentServices.runtime);
    const provider: ScopedToolProvider = {
      usesMemoryConsolidation: true,
      definitions(scope) {
        return allowed(store, scope) ? [{ binding: definition.name, definition }] : [];
      },
      async execute(_tool, args, context) {
        const { runId, signal } = context;
        const terms = [...new Set((args.terms as string[]).map(t => t.trim().toLowerCase()))];
        const topic = String(args.topic).trim();
        function check() {
          signal.throwIfAborted();
          const scope = store.toolScope(runId);
          if (!scope || scope.botId !== context.botId || scope.userId !== context.userId || scope.appId !== context.appId
            || scope.conversationId !== context.conversationId || !allowed(store, scope)) throw new Error("Private history unavailable");
        }
        check();
        const { sources, truncated } = collect(store, runId, terms);
        const selected = await select([...sources.values()], topic, runtime, signal);
        const sessionCount = new Set(selected.map(s => s.session)).size;
        function recheck() {
          check();
          const live = collect(store, runId, terms).sources;
          for (const row of selected) {
            const current = live.get(row.id);
            if (!current || current.session !== row.session || current.mentionedAt !== row.mentionedAt
              || current.text !== row.text) throw new Error("History changed");
          }
        }
        let observations: MemoryObservation[] = [];
        if (sessionCount > 1 && context.consolidateMemory) {
          recheck();
          try {
            const result = await context.consolidateMemory(topic, selected.map(({ mentionedAt, text }) => ({ mentionedAt, text })));
            observations = result.filter(o => o.sources.every(i => Number.isInteger(i) && selected[i])
              && new Set(o.sources.map(i => selected[i].session)).size >= 2);
          } catch { signal.throwIfAborted(); } // Budget exhaustion or a provider failure still allows source review.
        }
        recheck();
        const response = { observations, sources: selected.map((row, index) => ({ index, ...row })), sessionCount,
          truncated: truncated || sources.size > selected.length || selected.some(s => s.clipped),
          guidance: "Observations are hypotheses. Check the cited user words. Mention dates are not event dates. Search again if coverage is incomplete." };
        while (observations.length && JSON.stringify(response).length > 8100) observations.pop();
        return { content: JSON.stringify(response) };
      },
    };
    host.contribute(toolServices.scoped, provider);
  },
};
