import { RollingSummary, type AgentCoreRuntime } from "@hyperbot/core";
import type { BotModel, ExecutionRequest } from "@hyperbot/contracts";

export function historyWindow(model: string, capacity: number, advertised?: number) {
  // DSH reserves completion and headroom separately. Scale both for small routes.
  const headroom = Math.min(65_536, Math.floor(capacity / 8));
  const fallback = /^(deepseek-(v4-(flash|pro)|flash|pro|v4\.1-flash-1017))$/.test(model)
    ? Math.min(256_000, Math.floor(capacity / 4)) : headroom;
  const output = advertised && advertised > 0 && advertised < capacity ? advertised : fallback;
  const messages = capacity - output;
  const pressure = Math.floor(Math.min(capacity * 0.8, messages - headroom));
  // Mirror Agent Core's 3-character estimate conservatively in UTF-8 bytes.
  // Leave room for non-history fields inside the 4 MB Worker envelope.
  const budget = Math.max(0, Math.min(2_400_000, pressure * 3));
  const retain = Math.min(Math.floor(messages * 0.16) * 3, Math.floor(budget / 3));
  return { budget, retain };
}

export class NativeHistory extends RollingSummary {
  readonly nativeGroupHistory = true;

  constructor(private agent: AgentCoreRuntime, private summaryModelId?: string, minimumRecentTurns = 2) {
    // Version 3 excludes earlier digests that could have been truncated.
    super(agent.compactContext.bind(agent), "agent-core-full-compact",
      minimumRecentTurns === 2 ? "3" : `3-recent-${minimumRecentTurns}`, 32_000, minimumRecentTurns, 32, undefined, {});
  }

  async forModel(model: BotModel, signal: AbortSignal, limit?: number, frame?: ExecutionRequest) {
    const limits = this.agent.contextLimits
      ? await this.agent.contextLimits(model, signal, frame !== undefined)
      : { capacity: await this.agent.contextWindow?.(model, signal, frame !== undefined), output: undefined };
    const capacity = Math.min(limits?.capacity ?? Infinity, limit ?? Infinity);
    if (!Number.isSafeInteger(capacity) || capacity < 1) return this;
    const { budget, retain } = historyWindow(model.id, capacity, limits?.output);
    if (!frame) return new RollingSummary(this.agent.compactContext.bind(this.agent), this.id, this.version, budget, this.minimumRecentTurns, 1024, retain, this.checkpoint);
    // PersistentAgent checks the whole request at 80%. Reserve a tool exchange
    // and the live execution header in addition to the measured fixed inputs.
    const overhead = await this.agent.historyCost?.(frame, signal) ?? 0;
    const reserve = Math.min(4096, Math.floor(capacity / 10));
    const rollover = Math.min(Math.floor(capacity * 0.8),
      limits?.output && limits.output < capacity ? capacity - limits.output : capacity);
    // A wide tool surface can consume most of a small window. Share the
    // remaining space with history rather than losing all prior turns to
    // the soft tool reserve. Never increase the model's rollover ceiling.
    const remaining = Math.max(0, rollover - overhead);
    const free = remaining - Math.min(reserve, Math.ceil(remaining * 0.8));
    const available = Math.min(budget, free * 3);
    const layout = { ...frame, input: ".", memories: [] };
    // Only use a route explicitly configured by the host and available in
    // this worker's authorized catalog. Never forward a hosted connection.
    let summaryModel: BotModel | undefined;
    if (this.summaryModelId && this.summaryModelId !== model.id) {
      try {
        const catalog = await this.agent.listModels(signal);
        summaryModel = catalog.models.find(candidate => candidate.id === this.summaryModelId);
      } catch {
        signal.throwIfAborted(); // Catalog unavailable. Keep the primary model.
      }
    }
    return new RollingSummary((input, abort) => this.agent.compactContext({
      ...input, layout, ...(summaryModel && { model: summaryModel }),
    }, abort),
      this.id, this.version, available, this.minimumRecentTurns, 1024, Math.min(retain, Math.floor(available / 3)), {
        // Bound the whole scan independently of its per-batch call allowance.
        portable: true, timeoutMs: 260_000, summaryModelId: summaryModel?.id,
      });
  }
}
