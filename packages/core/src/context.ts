import type { ModelBudgetGrant } from "./usage.js";
import type { ExecutionRequest, BotModel, ContextFragment, ContextModelInput, ContextSource, ContextStrategy, GroupHistoryMessage, Turn } from "@hyperbot/contracts";

const maximumFragments = 8;
const privateTurnLimit = 1024;
function fragmentLimit(history: readonly ContextSource[]): number {
  return history.every(s => s.kind === "turn") ? privateTurnLimit : maximumFragments;
}
const utf8 = new TextEncoder();
// Raw turns per helper request. An already compacted prefix costs one message.
export const maxRollingSummarySources = 1024;

export type ContextSummary = Extract<ContextFragment, { kind: "summary" }>;
export type SummarizeContext = (input: Readonly<{
  previous?: ContextSummary;
  sources: readonly ContextSource[];
  budget: number;
  model?: BotModel;
  usageHost?: ModelBudgetGrant;
  layout?: ExecutionRequest;
}>, signal?: AbortSignal) => string | Promise<string>;

export interface ContextCompressor extends ContextStrategy {
  /** Let the native group port consume attributed messages without a summary call. */
  readonly nativeGroupHistory?: true;
  readonly reuseSummary?: true;
  /** Checkpoints must fit intact. Only private portable checkpoints may cross model routes. */
  readonly checkpoint?: Readonly<{ portable?: boolean; summaryModelId?: string; timeoutMs?: number }>;
  readonly historyLimit?: number;
  forModel?(model: BotModel, signal: AbortSignal, limit?: number, frame?: ExecutionRequest): Promise<ContextCompressor>;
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

  constructor(readonly tokenBudget?: number, private limit = 32) {}

  compact(history: readonly ContextSource[], tokenBudget: number): ContextFragment[] {
    // Account for the JSON array once. Re-encoding every prefix is quadratic
    // on large native windows.
    if (history.every(s => s.kind === "turn")) {
      let size = utf8.encode('{"prior_turns":[]}').length;
      let first = history.length;
      while (first > 0 && history.length - first < this.limit) {
        size += utf8.encode(JSON.stringify(history[first - 1].value)).length + Number(first < history.length);
        if (size > tokenBudget) break;
        first--;
      }
      return history.slice(first).map(({ id }) => ({ kind: "source", sourceId: id }));
    }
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
  private readonly recent: RecentTurns;

  constructor(private summarize: SummarizeContext, readonly id = "rolling-summary", readonly version = "1",
              readonly tokenBudget?: number, readonly minimumRecentTurns = 2, readonly historyLimit = 32,
              private readonly retainBytes?: number, readonly checkpoint?: ContextCompressor["checkpoint"]) {
    this.recent = new RecentTurns(undefined, historyLimit);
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
    if (!previous?.sourceIds.length || !previous.sourceIds.every((id, index) => history[index]?.id === id)) {
      previous = undefined;
    }
    const newer = previous ? history.slice(previous.sourceIds.length) : history;
    const limit = Math.min(this.historyLimit, fragmentLimit(history));
    if (previous && newer.length < limit) {
      const reused: ContextFragment[] = [previous, ...newer.map(({ id }) => ({ kind: "source" as const, sourceId: id }))];
      if (estimateContextTokens(materializeContext(history, reused)) <= budget) return reused;
    }
    // Keep at least 16% of the history allowance verbatim, rounded up to
    // complete turns, while reserving space for the next three exchanges.
    const softTarget = budget - Math.floor(budget / 5);
    // A fragment overflow alone should not force a lossy summary. First
    // try a lossless pack before summarizing a larger batch.
    if (exact.length === limit && history.every(s => s.kind === "turn")) {
      const tail = newer.slice(-(limit - 4));
      const prefix = history.slice(0, history.length - tail.length);
      if (prefix.reduce((n, s) => n + s.value.input.length + s.value.output.length, 0) <= summaryBudget) {
        const text = "User/assistant pairs " + JSON.stringify(prefix.map(s => [s.value.input, s.value.output]));
        const packed: ContextSummary = { kind: "summary", text, sourceIds: prefix.map(s => s.id) };
        const selection = [packed, ...exact.slice(-tail.length)];
        const before = estimateContextTokens({
          history: prefix.slice(previous?.sourceIds.length ?? 0).map(s => s.value),
          ...(previous && { historySummaries: [previous.text] }),
        });
        if (text.length <= summaryBudget && estimateContextTokens({ history: [], historySummaries: [text] }) < before &&
            estimateContextTokens(materializeContext(history, selection)) <= softTarget) return selection;
      }
    }
    // Under fragment pressure reserve space for a batch of new turns. A
    // large byte allowance otherwise retains all but four of 1024 fragments
    // and pays for a new digest on almost every exchange.
    const cheap = exact.length === limit && this.retainBytes !== undefined &&
      estimateContextTokens(materializeContext(history, exact)) < this.retainBytes / 2;
    const slots = Math.max(4, Math.floor(limit / (cheap ? 2 : 8)));
    const tail = newer.slice(-(limit - slots));
    const keep: ContextFragment[] = [];
    const floor = this.retainBytes ?? Math.ceil(budget * 0.16);
    // Reserve room for an intact checkpoint before committing the exact tail.
    // Keep the most recent exchange even if that leaves less digest space.
    const reserve = this.checkpoint ? summaryBudget + 32 : 128;
    let protectedTail = this.recent.compact(tail, budget - reserve);
    if (this.checkpoint && protectedTail.length < this.minimumRecentTurns) {
      // The digest maximum is not a fixed cost. Prioritize the requested
      // exchanges while leaving at least 1 KiB for a smaller checkpoint.
      const requested = tail.slice(-this.minimumRecentTurns);
      protectedTail = this.recent.compact(requested, budget - Math.min(reserve, 1024 + 32));
      if (!protectedTail.length) protectedTail = this.recent.compact(requested.slice(-1), budget - 128);
    }
    while (keep.length < protectedTail.length && (keep.length < this.minimumRecentTurns ||
        estimateContextTokens(materializeContext(tail, keep)) < floor)) {
      keep.unshift(protectedTail[protectedTail.length - keep.length - 1]!);
    }
    // Prefer a complete exchange over a digest when even the header cannot fit.
    if (!keep.length && exact.length) return exact;
    const retained = estimateContextTokens(materializeContext(history, keep));
    const target = retained + reserve <= softTarget ? softTarget : budget;
    // Validate the entire saved prefix before bounding the raw helper batch.
    // A verified digest remains one message even after hundreds of exchanges.
    const prefix = newer.slice(0, newer.length - keep.length);
    const sources = this.checkpoint ? prefix : prefix.slice(-maxRollingSummarySources);
    // Only compact the old prefix. A saved digest replaces its original
    // sources in the comparison, just as it does in the helper request.
    const sourceIds = [...(previous?.sourceIds ?? []), ...sources.map(({ id }) => id)];
    const before = estimateContextTokens({
      history: sources.flatMap(s => s.kind === "turn" ? [s.value] : []),
      ...(previous && { historySummaries: [previous.text] }),
      ...(sources.some(s => s.kind === "group_message") && {
        groupHistory: sources.flatMap(s => s.kind === "group_message" ? [s.value] : []),
      }),
    });
    const digestCost = (text: string) => estimateContextTokens({ history: [], historySummaries: [text] });
    const input = { previous, sources, budget: Math.min(summaryBudget, target - retained - 32),
      ...(model && { model }), ...(usageHost && { usageHost }) };
    // A resumed window can span more than one Worker request. Fold from
    // the oldest source so none of the verified prefix silently disappears.
    let carry = previous;
    for (let i = 0; i < sources.length; i += maxRollingSummarySources) {
      const chunk = sources.slice(i, i + maxRollingSummarySources);
      signal?.throwIfAborted();
      const value = (await this.summarize({ ...input, previous: carry, sources: chunk }, signal)).trim();
      if (!value || (this.checkpoint && value.length > 4_000)) throw new Error("Invalid history checkpoint");
      carry = { kind: "summary", text: value, sourceIds: [...(carry?.sourceIds ?? []), ...chunk.map(s => s.id)] };
    }
    const text = carry?.text.trim();
    signal?.throwIfAborted();
    if (!text) throw new Error("Context summarizer returned an empty result");
    if (this.checkpoint) {
      const selection = [{ kind: "summary" as const, sourceIds, text }, ...keep];
      if (text.length > summaryBudget || estimateContextTokens(materializeContext(history, selection)) > budget) {
        throw new Error("Complete history checkpoint does not fit");
      }
      if (sources.length && digestCost(text) >= before) return exact;
      return selection;
    }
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
