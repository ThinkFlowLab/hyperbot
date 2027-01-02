import { inMemoryScope } from "@hyperbot/memory";
import { agentServices, type CapturedMemoryChange, type MemoryCapture, type MemoryStore, type ModelBudgetGrant } from "@hyperbot/core";
import { pluginService, withDeadline, type BackgroundRunner, type HyperbotPlugin } from "@hyperbot/runtime";
import { isContextStrategy } from "./context.js";
import type { MemoryCaptureJob, RuntimeStore } from "@hyperbot/persistence";
import { eligibleStatements, safeMemoryReviewText } from "@hyperbot/persistence/memory-eligibility";
import { persistenceServices } from "@hyperbot/persistence/ports";
import { agentStateChannelService } from "./agent-channel.js";

export type MemoryCaptureRunner = (options: {
  report(runId?: string): void;
  openBudget?(job: MemoryCaptureJob): { grant: ModelBudgetGrant; close(): void };
}) => BackgroundRunner;

export const memoryCaptureRunnerService = pluginService<MemoryCaptureRunner | null>("memory-capture-runner");

export const memoryCaptureRunnerPlugin = runnerPlugin(0);

/** Defer incremental extraction and conflict reconciliation until the Bot is idle. */
export function idleMemoryCapturePlugin(idleMs = 60_000): HyperbotPlugin {
  if (!Number.isSafeInteger(idleMs) || idleMs < 1 || idleMs > 86_400_000) throw new RangeError("Invalid memory idle interval");
  return runnerPlugin(idleMs);
}

/** Fixed retention from first capture. Manual and imported notes are outside this policy. */
export function retainedMemoryCapturePlugin(days: number): HyperbotPlugin {
  if (!Number.isSafeInteger(days) || days < 1 || days > 36500) throw new RangeError("Invalid memory retention in days");
  return runnerPlugin(0, days * 86_400_000);
}

function runnerPlugin(idleMs: number, retentionMs?: number): HyperbotPlugin {
  return {
    id: memoryCaptureRunnerService.id, version: "1", provides: [memoryCaptureRunnerService],
    requires: [persistenceServices.store, persistenceServices.memories], optional: [agentServices.memoryCapture, agentStateChannelService],
    activate(host) {
      const capture = host.get(agentServices.memoryCapture);
      const memories = host.require(persistenceServices.memories);
      if (!capture || !memories.captureMemories) return host.provide(memoryCaptureRunnerService, null);
      const store = host.require(persistenceServices.store);
      let runner: BackgroundRunner | undefined;
      host.onDispose(() => runner?.stop());
      host.provide(memoryCaptureRunnerService, (options) => {
        if (runner) throw new Error("The profile already has a Bot memory capture runner");
        return runner = createMemoryCaptureRunner(store, memories, capture, idleMs, retentionMs)(options);
      });
    },
  };
}

export function createMemoryCaptureRunner(store: RuntimeStore, memories: MemoryStore, capture: MemoryCapture, idleMs = 0, retentionMs?: number): MemoryCaptureRunner {
  return (options) => new MemoryCaptureQueue(store, memories, capture, options, idleMs, retentionMs);
}

class MemoryCaptureQueue implements BackgroundRunner {
  private active?: Promise<void>;
  private readonly shutdown = new AbortController();

  constructor(private store: RuntimeStore, private memories: MemoryStore, private capture: MemoryCapture,
              private options: Parameters<MemoryCaptureRunner>[0], private idleMs: number, private retentionMs?: number) {
    if (!isContextStrategy(capture) || typeof capture.extract !== "function" || !memories.captureMemories) {
      throw new Error("Memory capture requires a versioned extractor and an idempotent memory adapter");
    }
    if (capture.extractGroup && !capture.reviewGroup) {
      throw new Error("Group capture requires scoped review and reconciliation");
    }
    if (retentionMs !== undefined && (!capture.review || !memories.reconcileCapturedMemories || !memories.supportsCaptureExpiry
      || !Number.isSafeInteger(retentionMs) || retentionMs < 1 || retentionMs > 36500 * 86_400_000)) {
      throw new Error("Capture retention requires a valid interval and an expiry-aware memory adapter");
    }
    if (idleMs && capture.synthesizeAbout && options.openBudget) store.enableAbout();
    store.configureMemoryCapture(capture, !!capture.extractGroup && !!memories.reconcileCapturedMemories);
  }

  start(): void {
    if (this.active || this.shutdown.signal.aborted) return;
    this.active = this.run();
  }

  private async run(): Promise<void> {
    while (!this.shutdown.signal.aborted) {
      // Subscribe before draining so a commit between the final claim and the wait is visible.
      const updated = this.store.eventUpdates.wait("memory-capture", this.shutdown.signal, 5_000, { unref: true });
      try { await this.process(); }
      catch { this.options.report(); }
      await updated;
    }
  }

  async stop(): Promise<void> {
    this.shutdown.abort();
    await this.active;
  }

  private async process(): Promise<void> {
    while (!this.shutdown.signal.aborted) {
      const job = this.store.claimMemoryCapture(this.idleMs);
      if (!job) return;
      await this.captureJob(job);
    }
  }

  private async captureJob(job: MemoryCaptureJob): Promise<void> {
    try {
      const source = this.store.memoryCaptureSource(job.runId);
      const groupId = source?.groupId;
      const eligible = source ? eligibleStatements(source.message, !!groupId) : [];
      const extractor = groupId ? this.capture.extractGroup : this.capture.extract;
      const review = (groupId ? this.capture.reviewGroup : this.capture.review)?.bind(this.capture);
      if (source && extractor && eligible.length) {
        const signal = AbortSignal.any([this.shutdown.signal, AbortSignal.timeout(39_000)]);
        const budget = this.options.openBudget?.(job);
        try {
          const model = this.store.runModel(job.runId);
          const tags = new Map<string, string[]>();
          const evidence = source.evidence;
          let adopted: number | undefined;
          const result = await withDeadline(Promise.resolve().then(() =>
            extractor.call(this.capture, eligible.join("\n"), signal, model, budget?.grant,
              (text, terms) => tags.set(text, [...new Set(terms.filter(tag => tag.length <= 32 && safeMemoryReviewText(tag)))].slice(0, 4)),
              evidence?.history.length ? {
                history: evidence.history.map(item => item.text),
                adopt(index: number) {
                  if (adopted !== undefined || !Number.isInteger(index) || !evidence.history[index])
                    throw new Error("Invalid adoption index");
                  adopted = index;
                },
              } : undefined)), signal);
          if (!Array.isArray(result)) throw new Error("Invalid memory capture result");
          // Never retry a rejected fragment without the rest of the user's message.
          const exact = [...new Set(eligible.filter(text => result.includes(text)))].slice(0, 3);
          let evidenceIds: string[] | undefined;
          if (adopted !== undefined) {
            if (!evidence || !source.roomOwner || !groupId || result.length || eligible.length !== 1)
              throw new Error("Ambiguous adoption");
            const text = evidence.history[adopted].text + "\n" + eligible[0];
            if (text.length <= 400 && safeMemoryReviewText(text)) {
              exact.push(text);
              evidenceIds = [...evidence.history.slice(0, adopted + 1).reverse().map(item => item.id), evidence.current];
            }
          }
          const room = groupId && source.roomOwner && this.memories.groupDecisions ? groupId : undefined;
          const provenance = { kind: "agent", userId: source.userId, runId: job.runId, actionId: null,
            ...(groupId && { groupId }), ...(room && { ownership: "group" as const }),
            ...(evidenceIds && { evidenceIds }) } as const;
          const mayWrite = () => {
            const current = this.store.memoryCaptureSource(job.runId);
            return this.store.ownsMemoryCapture(job) && current?.message === source.message && current.roomOwner === source.roomOwner
              && (!evidenceIds || JSON.stringify(current.evidence) === JSON.stringify(evidence));
          };
          if (exact.length && mayWrite()) {
            const visibility = groupId ? "shared" : "private";
            if (review && this.memories.reconcileCapturedMemories) {
              const changes: CapturedMemoryChange[] = [];
              for (const text of exact) {
                signal.throwIfAborted();
                if (!mayWrite()) break;
                if (this.memories.findMemories(source.botId, text).some(note => inMemoryScope(note, groupId, this.store.scopedGroupMemory) && note.createdFrom.groupId === groupId)) continue;
                const shared = room ? this.memories.groupDecisions!(room, text) : [];
                if (shared.some(note => note.text === text)) continue;
                const own = this.memories.recallCandidates?.(source.botId, text, 4, visibility, groupId)
                  ?? this.memories.listMemories(source.botId, 8, visibility);
                // Treat earlier selections as candidates, without assigning fake IDs.
                // Hide old values already superseded by those staged changes.
                const staged = changes.flatMap(c => c.replace ? [c.replace, ...(c.retire ?? [])] : []);
                const notes = [...new Map([...shared, ...own].map(note => [note.id, note])).values()]
                  .filter(note => (note.botId === source.botId || (room && note.createdFrom.ownership === "group"
                    && note.createdFrom.userId === source.userId)) && note.visibility === visibility
                    && note.createdFrom.groupId === groupId && inMemoryScope(note, groupId, this.store.scopedGroupMemory) && !note.createdFrom.fact
                    && !staged.some(target => target.id === note.id)
                    && note.text.length <= 400 && safeMemoryReviewText(note.text)).slice(0, 8 - changes.length);
                const candidates = [...changes, ...notes];
                const result = candidates.length
                  ? await withDeadline(review(text, candidates.map(note => note.text), signal, model, budget?.grant), signal)
                  : { kind: "add" as const };
                if (result.kind === "add") changes.push({ text, tags: tags.get(text) });
                if (result.kind === "replace") {
                  const indices = [result.index, ...(result.also ?? [])];
                  if (new Set(indices).size !== indices.length || indices.some(i => !Number.isInteger(i) || !candidates[i]))
                    throw new Error("Invalid memory review target");
                  const targets = indices.flatMap(i => {
                    const row = candidates[i];
                    if ("id" in row) return [{ id: row.id, version: row.version }];
                    return row.replace ? [row.replace, ...(row.retire ?? [])] : [];
                  });
                  if (targets.length > 8 || (targets.length > 1 && !this.memories.supportsCaptureMerge)) continue;
                  for (const i of indices.sort((a, b) => b - a)) if (i < changes.length) changes.splice(i, 1);
                  const [replace, ...retire] = targets;
                  changes.push({ text, tags: tags.get(text), ...(replace && { replace }), ...(retire.length && { retire }) });
                }
              }
              signal.throwIfAborted();
              if (this.retentionMs) {
                const expiresAt = new Date(Date.now() + this.retentionMs).toISOString();
                for (const item of changes) if (!item.replace) item.expiresAt = expiresAt;
              }
              if (changes.length && mayWrite()) this.memories.reconcileCapturedMemories(source.botId, changes, provenance);
            } else if (!groupId) {
              signal.throwIfAborted();
              this.memories.captureMemories!(source.botId, exact, provenance);
            }
          }
          if (!groupId && budget && this.capture.synthesizeAbout && !signal.aborted) {
            const input = this.store.aboutSource(job);
            if (input) {
              const { name, base, current, message } = input;
              try {
                const text = await withDeadline(this.capture.synthesizeAbout({ name, base, current, message }, signal, model, budget.grant), signal);
                if (text && !signal.aborted) this.store.applyAbout(job, input, text);
              } catch { this.options.report(job.runId); }
            }
          }
        } finally {
          budget?.close();
        }
      }
      this.store.finishMemoryCapture(job);
    } catch {
      if (this.shutdown.signal.aborted) this.store.finishMemoryCapture(job, 0);
      else {
        this.options.report(job.runId);
        this.store.finishMemoryCapture(job, job.attempts < 3 ? 5_000 * job.attempts : undefined);
      }
    }
  }
}
