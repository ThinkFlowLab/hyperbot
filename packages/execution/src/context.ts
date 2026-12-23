import type { ExecutionRequest, BotModel, ContextFragment, ContextSource, ContextStrategy } from "@hyperbot/contracts";
import { estimateContextTokens, materializeContext, RecentTurns, type ContextCompressor, type ContextSummary, type ModelBudgetGrant } from "@hyperbot/core";
import { withDeadline } from "@hyperbot/runtime";

import type { ContextSnapshot } from "@hyperbot/persistence";

const fallback = new RecentTurns();
const strategyPart = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;
export function isContextStrategy(value: unknown): value is ContextStrategy {
  if (!value || typeof value !== "object") return false;
  const { id, version } = value as Partial<ContextStrategy>;
  return typeof id === "string" && typeof version === "string" && strategyPart.test(id) && strategyPart.test(version);
}

export class ContextBuilder {
  private readonly strategy: ContextStrategy;
  private readonly tokenBudget: number;
  readonly historyLimit: number;

  constructor(private compressor: ContextCompressor, enabled = true) {
    if (!isContextStrategy(compressor) || typeof compressor.compact !== "function") {
      throw new Error("Context compressor requires a stable ID, version and compact implementation");
    }
    this.tokenBudget = enabled ? compressor.tokenBudget ?? 12_000 : 0;
    this.historyLimit = compressor.historyLimit ?? 32;
    if (!Number.isSafeInteger(this.historyLimit) || this.historyLimit < 8 || this.historyLimit > 1024) {
      throw new Error("Invalid private history limit");
    }
    if (!Number.isSafeInteger(this.tokenBudget) || this.tokenBudget < 0 || this.tokenBudget > 2_400_000) {
      throw new Error("Invalid context history budget");
    }
    this.strategy = { id: compressor.id, version: compressor.version };
  }

  async forModel(model: BotModel, signal: AbortSignal, limit?: number, frame?: ExecutionRequest) {
    if (!this.tokenBudget || !this.compressor.forModel) return this;
    return new ContextBuilder(await this.compressor.forModel(model, signal, limit, structuredClone(frame)));
  }

  get checkpoint() { return this.compressor.checkpoint; }

  get rollingStrategy(): ContextStrategy | undefined {
    return this.tokenBudget && this.compressor.reuseSummary === true ? this.strategy : undefined;
  }

  supplied(sources: ContextSource[], revision: string) {
    const fragments = sources.map(({ id }): ContextFragment => ({ kind: "source", sourceId: id }));
    const modelHistory = materializeContext(sources, fragments);
    const estimatedTokens = estimateContextTokens(modelHistory);
    const snapshot: ContextSnapshot = { strategy: { id: "host-snapshot", version: "1" }, fragments,
      sourceRevision: revision, tokenBudget: estimatedTokens, estimatedTokens };
    return { modelHistory, snapshot };
  }

  get nativeGroupHistory() { return this.compressor.nativeGroupHistory === true; }

  recentGroup(sources: ContextSource[]) {
    // The group port can only read source IDs frozen in this snapshot.
    return this.select(sources, fallback.compact(sources, this.tokenBudget), { id: fallback.id, version: fallback.version });
  }

  async build(sources: ContextSource[], signal: AbortSignal, onFallback: (cause: unknown) => void, previous?: ContextSummary, model?: BotModel, usageHost?: ModelBudgetGrant) {
    signal.throwIfAborted();
    if (!sources.length || !this.tokenBudget) return this.select(sources, [], this.strategy);
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(this.checkpoint?.timeoutMs ?? 25_000)]);
    try {
      const input = structuredClone(sources);
      const selection = await withDeadline(Promise.resolve(this.compressor.compact(input, this.tokenBudget, deadline,
        previous && structuredClone(previous), model && { ...model }, usageHost)), deadline);
      return this.select(sources, selection, this.strategy);
    } catch (cause) {
      signal.throwIfAborted();
      onFallback(cause);
      const recovered = this.select(sources, fallback.compact(sources, this.tokenBudget), { id: fallback.id, version: fallback.version });
      return { ...recovered, snapshot: { ...recovered.snapshot, fallbackFrom: this.strategy } };
    }
  }

  private select(sources: ContextSource[], selection: readonly ContextFragment[], strategy: ContextStrategy) {
    const modelHistory = materializeContext(sources, selection);
    const estimatedTokens = estimateContextTokens(modelHistory);
    if (estimatedTokens > this.tokenBudget) throw new Error("Context selection exceeds its token budget");
    const fragments = selection.map((fragment): ContextFragment => fragment.kind === "source"
      ? { kind: "source", sourceId: fragment.sourceId }
      : { kind: "summary", sourceIds: [...fragment.sourceIds], text: fragment.text.toWellFormed() });
    const snapshot: ContextSnapshot = { strategy, tokenBudget: this.tokenBudget, estimatedTokens, fragments };
    return { modelHistory, snapshot };
  }
}
