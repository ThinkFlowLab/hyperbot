import type { ModelBudgetGrant } from "./usage.js";
import type { BotModel, ContextFragment, ContextModelInput, ContextSource, ContextStrategy, GroupHistoryMessage, Turn } from "@hyperbot/contracts";

const maximumFragments = 8;
const privateTurnLimit = 32;
function fragmentLimit(history: readonly ContextSource[]): number {
  return history.every(s => s.kind === "turn") ? privateTurnLimit : maximumFragments;
}
const utf8 = new TextEncoder();
export const maxRollingSummarySources = 256;

export type ContextSummary = Extract<ContextFragment, { kind: "summary" }>;
export type SummarizeContext = (input: Readonly<{
  previous?: ContextSummary;
  sources: readonly ContextSource[];
  budget: number;
  model?: BotModel;
  usageHost?: ModelBudgetGrant;
}>, signal?: AbortSignal) => string | Promise<string>;

export interface ContextCompressor extends ContextStrategy {
  readonly reuseSummary?: true;
  readonly tokenBudget?: number;
  compact(history: readonly ContextSource[], tokenBudget: number, signal?: AbortSignal,
          previous?: ContextSummary, model?: BotModel, usageHost?: ModelBudgetGrant): readonly ContextFragment[] | Promise<readonly ContextFragment[]>;
}

export function materializeContext(sources: readonly ContextSource[], fragments: readonly ContextFragment[]): ContextModelInput {
  if (!Array.isArray(fragments) || fragments.length > fragmentLimit(sources)) throw new Error("Invalid context fragments");
  const byId = new Map(sources.map((source, index) => [source.id, { source, index }]));
  let previous = -1;
  function take(id: string): ContextSource {
    const indexed = byId.get(id);
    if (!indexed || indexed.index <= previous) throw new Error("Context sources must be authorized, unique and in chronological order");
    previous = indexed.index;
    return indexed.source;
  }

  const history: Turn[] = [];
  const groupHistory: GroupHistoryMessage[] = [];
  const historySummaries: string[] = [];
  for (const fragment of fragments) {
    if (fragment?.kind === "summary") {
      if (history.length || groupHistory.length || historySummaries.length >= maximumFragments || typeof fragment.text !== "string" || !fragment.text.trim()
        || fragment.text.length > 4_000 || !Array.isArray(fragment.sourceIds) || !fragment.sourceIds.length
        || fragment.sourceIds.length > sources.length) throw new Error("Invalid context summary");
      for (const id of fragment.sourceIds) take(id);
      historySummaries.push(fragment.text.toWellFormed());
    } else if (fragment?.kind === "source") {
      const entry = take(fragment.sourceId);
      if (entry.kind === "turn") history.push(entry.value);
      else groupHistory.push(entry.value);
    } else throw new Error("Unknown context fragment");
  }
  return { history, ...(groupHistory.length ? { groupHistory } : {}), ...(historySummaries.length ? { historySummaries } : {}) };
}

export function estimateContextTokens({ history, groupHistory, historySummaries }: ContextModelInput): number {
  if (!history.length && !groupHistory?.length && !historySummaries?.length) return 0;
  // Use a model-independent upper estimate for byte-based tokenizers.
  return utf8.encode(JSON.stringify({ prior_turns: history,
    ...(groupHistory ? { group_history: groupHistory } : {}), ...(historySummaries ? { history_summaries: historySummaries } : {}) })).length;
}

export class RecentTurns implements ContextCompressor {
  readonly id = "recent-turns";
  readonly version = "1";

  constructor(readonly tokenBudget?: number) {}

  compact(history: readonly ContextSource[], tokenBudget: number): ContextFragment[] {
    let selected: ContextFragment[] = [];
    for (const source of history.slice(-fragmentLimit(history)).reverse()) {
      const candidate: ContextFragment[] = [{ kind: "source", sourceId: source.id }, ...selected];
      if (estimateContextTokens(materializeContext(history, candidate)) > tokenBudget) break;
      selected = candidate;
    }
    return selected;
  }
}

/** Selects authorized history for the engine and keeps the source-linked result. */
export class RollingSummary implements ContextCompressor {
  readonly reuseSummary = true as const;
  private readonly recent = new RecentTurns();

  constructor(private summarize: SummarizeContext, readonly id = "rolling-summary", readonly version = "1",
              readonly tokenBudget?: number, readonly minimumRecentTurns = 2) {
    if (!Number.isInteger(minimumRecentTurns) || minimumRecentTurns < 1 || minimumRecentTurns > maximumFragments - 4) {
      throw new Error("Minimum recent turns must be an integer from 1 to 4");
    }
  }

  async compact(history: readonly ContextSource[], budget: number, signal?: AbortSignal,
                previous?: ContextSummary, model?: BotModel, usageHost?: ModelBudgetGrant): Promise<ContextFragment[]> {
    signal?.throwIfAborted();
    const exact = this.recent.compact(history, budget);
    if (exact.length === history.length) return exact;
    const summaryBudget = Math.min(4_000, Math.floor(budget / 3));
    if (summaryBudget < 80) return exact;
    if (previous && previous.sourceIds.every((id, index) => history[index]?.id === id)) {
      const newer = history.slice(previous.sourceIds.length);
      if (newer.length < fragmentLimit(history)) {
        const reused: ContextFragment[] = [previous, ...newer.map(({ id }) => ({ kind: "source" as const, sourceId: id }))];
        if (estimateContextTokens(materializeContext(history, reused)) <= budget) return reused;
      }
    }
    // Keep at least 16% of the history allowance verbatim, rounded up to
    // complete turns, while reserving space for the next three exchanges.
    const softTarget = budget - Math.floor(budget / 5);
    const tail = history.slice(-(fragmentLimit(history) - 4));
    const usual = this.recent.compact(tail, softTarget - summaryBudget);
    const floor = Math.ceil(budget * 0.16);
    const protectedTail = this.recent.compact(tail, budget - 128);
    while (usual.length < protectedTail.length && estimateContextTokens(materializeContext(history, usual)) < floor) {
      usual.unshift(protectedTail[protectedTail.length - usual.length - 1]!);
    }
    // Reclaim the summary reservation before sacrificing an entire recent turn.
    // Prefer a complete exchange over a digest when even the header cannot fit.
    const minimum = this.recent.compact(history.slice(-this.minimumRecentTurns), budget - 128);
    const keep = minimum.length > usual.length ? minimum : usual;
    if (!keep.length && exact.length) return exact;
    const retained = estimateContextTokens(materializeContext(history, keep));
    const target = retained + 128 <= softTarget ? softTarget : budget;
    let older = history.slice(0, history.length - keep.length).slice(-maxRollingSummarySources);
    const covered = previous?.sourceIds.length ?? 0;
    if (!covered || covered > older.length || !previous?.sourceIds.every((id, index) => older[index].id === id)) {
      previous = undefined;
      older = older.slice(-maxRollingSummarySources);
    }
    const sources = older.slice(previous?.sourceIds.length ?? 0);
    // Only compact the old prefix. A saved digest replaces its original
    // sources in the comparison, just as it does in the helper request.
    const sourceIds = older.map(({ id }) => id);
    const before = estimateContextTokens({
      history: sources.flatMap(s => s.kind === "turn" ? [s.value] : []),
      ...(previous && { historySummaries: [previous.text] }),
      ...(sources.some(s => s.kind === "group_message") && {
        groupHistory: sources.flatMap(s => s.kind === "group_message" ? [s.value] : []),
      }),
    });
    const digestCost = (text: string) => estimateContextTokens({ history: [], historySummaries: [text] });
    // If only the wire fragment count overflowed, pack a lossless transcript
    // of the authorized prefix before spending a helper call. Never nest it.
    if (older.every(s => s.kind === "turn") && older.reduce((n, s) => n + s.value.input.length + s.value.output.length, 0) <= summaryBudget) {
      const pairs = older.map(s => [s.value.input, s.value.output]);
      const text = "User/assistant pairs " + JSON.stringify(pairs);
      const packed: ContextSummary = { kind: "summary", text, sourceIds };
      if (text.length <= summaryBudget && digestCost(text) < before &&
          estimateContextTokens(materializeContext(history, [packed, ...keep])) <= target) {
        return [packed, ...keep];
      }
    }
    const input = { previous, sources, budget: Math.min(summaryBudget, target - retained - 32),
      ...(model && { model }), ...(usageHost && { usageHost }) };
    const text = (!sources.length && previous ? previous.text : await this.summarize(input, signal)).trim();
    signal?.throwIfAborted();
    if (!text) throw new Error("Context summarizer returned an empty result");
    let lower = 1;
    let upper = Math.min(text.length, summaryBudget);
    while (lower <= upper) {
      const size = Math.floor((lower + upper) / 2);
      const summary: ContextSummary = { kind: "summary", sourceIds, text: text.slice(0, size).toWellFormed() };
      if (estimateContextTokens(materializeContext(history, [summary, ...keep])) <= target) lower = size + 1;
      else upper = size - 1;
    }
    if (upper < 1) return exact;
    const digest = text.slice(0, upper).toWellFormed();
    if (sources.length && digestCost(digest) >= before) return exact;
    return [{ kind: "summary", sourceIds, text: digest }, ...keep];
  }
}
