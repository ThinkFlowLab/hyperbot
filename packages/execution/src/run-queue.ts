import { runProgressBinding, canContinueRun, defaultMaxContinuationRounds, defaultProgressCheckinMs, detectToolCycle, firstReadCheckin, searchAccessBlocker, formatCheckinText, formatCycleBlockerText, isCheckinDue, type ContinuationPolicy, type ProgressPolicy } from "@hyperbot/core";
import { roomChoice, roomChoicePrompt } from "@hyperbot/agent-core";
import { workspaceOffers, harnessOffers, supportsTools, toolRevision, type HarnessTools } from "./harness-tools.js";
import { harnessOutput, readHarnessFiles } from "./harness-files.js";
import { openHarnessSession } from "./harness-session.js";
import { HarnessFailure } from "./harness-types.js";
import type { LocalHarnesses } from "./local-harness.js";
import { groupHits, resolveNote } from "./group-memory.js";
import { createHash, randomUUID } from "node:crypto";
import { requestConnectorTool, isArtifactImage, maxUploadBytes, type AgentHostGrant, type ContextStrategy, type ConnectorUse, type ExecutionRequest, type ExecutionResult,
  type HostToolCatalogReference, type HyperbotHealth,
  type HarnessPhase, type MemoryRecall, type Run, type RunFailureStage, type RunHooks, type WorkerToolCall } from "@hyperbot/contracts";
import type { AgentRuntime, ArtifactStore, BoundToolCatalogEntry, ExecutionTarget, MemoryRetriever, MemoryStore, ResolveRunHooks,
  SteeringPolicy, ToolResult, ToolScope } from "@hyperbot/core";
import { conversationScheduleTool, ConnectorFailure, ContinuationUnavailable, KeywordMemories, maxDownloadedArtifactBytes, ToolNotDispatched, ToolReadFailed,
  WorkerInterrupted, WorkerUnavailable } from "@hyperbot/core";
import { withDeadline } from "@hyperbot/runtime";
import { isContextStrategy, type ContextBuilder } from "./context.js";
import { steeringRevision, type AgentStatePort } from "./agent-state.js";
import type { ClaimedRun, NativeAgentSnapshot, RuntimeStore } from "@hyperbot/persistence";
import type { SavedArtifact, ToolCallRecord, ToolPause } from "@hyperbot/persistence/tool-store";
import { ArtifactOutOfScope, AttachmentTools, HandoffTools, hostedAttachmentToolName } from "./task-materials.js";
import { LocalTextTools, invocationDefinition, sameToolContract, type ToolOffer, type ToolRegistry } from "./tools.js";
import { validComputerFrame } from "@hyperbot/computer-protocol";
import { imageMediaType, isSvgArtifact } from "@hyperbot/persistence/artifact-media";
import { WaitingForComputer, type DesktopToolProvider } from "./computer-tools.js";
import { ComputerBackendChanged, type ComputerService } from "./computers.js";
import { inMemoryScope, memoryText, recallMemories, semanticHits } from "@hyperbot/memory";
import { memoryVisibility } from "./memory-search.js";
import { runMemoryCommand } from "./memory-tools.js";
import { disabledRunCode } from "@hyperbot/persistence/features";

import { maxStoredToolResult, toolReply } from "./tool-results.js";
import { parseHostWait } from "./host-execution.js";

class MemoryContextUnavailable extends Error {}
class InputArtifactContextUnavailable extends Error {}
class UnknownToolOutcome extends Error {}
class RunHooksChanged extends Error {}
class SteeringUnavailable extends Error {}

const fallbackMemories = new KeywordMemories();

type PreparedCatalog = { reference: HostToolCatalogReference; entries: ReadonlyMap<string, BoundToolCatalogEntry> };

type PreparedContext = {
  extended?: NativeAgentSnapshot;
  harnessWorkspace?: string;
  tools: ReadonlyMap<string, ToolOffer>;
  catalog?: PreparedCatalog;
  memoryTexts: readonly string[];
  memoryIds?: readonly string[];
  inputArtifactIds: readonly string[];
  conversationArtifacts?: ExecutionRequest["conversationArtifacts"];
  hooks?: RunHooks;
  steeringRevision?: string;
};

export class Queue {
  private scheduled?: Promise<void>;
  private wakeRequested = false;
  private stopping = false;
  private checkinTimer?: ReturnType<typeof setTimeout>;
  private wakeTimer?: ReturnType<typeof setInterval>;
  private draining?: Promise<void>;
  private workerRetry?: ReturnType<typeof setTimeout>;
  private computerRetry?: ReturnType<typeof setTimeout>;
  private readonly harnessWaits = new Set<() => void>();
  private readonly offered = new Map<string, PreparedContext>();
  private readonly active = new Map<string, { control: AbortController; done: Promise<void>; run: ClaimedRun; workerStop?: Promise<void> }>();
  private readonly controls = new Set<Promise<void>>();
  private readonly memoryStrategy?: ContextStrategy;

  constructor(
    private store: RuntimeStore,
    private runtime: AgentRuntime,
    private contexts: ContextBuilder,
    private memories: MemoryStore | undefined,
    private retriever: MemoryRetriever,
    private report: (error: unknown, runId?: string, code?: string, stage?: RunFailureStage) => void,
    private registry: ToolRegistry,
    private artifacts: ArtifactStore,
    private concurrency = 2,
    private agentState?: AgentStatePort,
    private desktopTools?: DesktopToolProvider,
    private resolveRunHooks?: ResolveRunHooks,
    private steeringPolicy?: SteeringPolicy,
    private replyPacing?: ExecutionRequest["replyPacing"],
    private nativeWindowTokens?: ExecutionRequest["nativeWindowTokens"],
    private nativeFinalization?: "final_answer",
    private nativeToolIterations?: number,
    private localHarnesses?: LocalHarnesses,
    private progressPolicy?: ProgressPolicy,
    private clock: () => number = Date.now,
    private continuationPolicy?: ContinuationPolicy,
  ) {
    if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > 16) {
      throw new Error("HYPERBOT_MAX_ACTIVE_RUNS must be an integer from 1 to 16");
    }
    const implementation = retriever.implementation;
    if (implementation !== undefined) {
      if (!isContextStrategy(implementation)) throw new Error("Memory retriever requires a stable implementation ID and version");
      this.memoryStrategy = { id: implementation.id, version: implementation.version };
    }
  }

  private uploadsAvailable(runId: string, uploads: ExecutionRequest["conversationArtifacts"]): boolean {
    if (!uploads?.length) return true;
    const current = this.store.authorizedConversationUploads?.(runId);
    return uploads.every(file => current?.some(item => item.id === file.id));
  }

  start(computers?: Pick<ComputerService, "available" | "compatible">, desktopBinding: string | null = null): void {
    if (this.stopping || this.wakeTimer) return;
    const cancelExecution = this.runtime.cancelExecution?.bind(this.runtime);
    this.store.interruptStaleRuns(!!this.agentState, (run, pause, { request, memoryIds, toolBindings }) => {
      if (request.steeringRevision && !this.steeringPolicyMatches(run, request.steeringRevision)) return "steering_unavailable";
      if (!this.runHooksAvailable(run, request.runHooks)) return "run_hooks_changed";
      if (!this.memoryContextAvailable(run, request.memories, memoryIds)) return "memory_context_unavailable";
      if (!this.store.inputArtifactContextAvailable(run.id, request.inputArtifacts?.map(({ id }) => id) ?? [])
          || !this.uploadsAvailable(run.id, request.conversationArtifacts)) {
        return "input_artifact_context_unavailable";
      }
      const scope = this.store.toolScope(run.id);
      if (!scope) return false;
      if (!scope.hostExecution && !this.store.features.enabled("context-history")
        && (request.history.length || request.groupHistory?.length || request.historySummaries?.length)) return false;
      const desktopRevision = this.store.desktopRevision(run.id);
      if (desktopRevision && computers && !computers.compatible(run.id)) return "computer_backend_changed";
      if (desktopRevision ? !computers : this.store.hasDesktopToolHistory(run.id)) return false;
      const enabled = this.store.tools.enabled(run.botId);
      const offers = this.currentTools(run);
      // Deferred host catalogs may reuse the name read_skill without loading a native Skill.
      if ((!scope.hostExecution || !request.toolCatalog?.entries.some(entry => entry.name === "read_skill"))
        && this.store.tools.loadedSkillBindings(run.id, run.attempt ?? 0)
        .some(binding => !offers.some(o => o.definition.name === "read_skill" && o.binding === binding))) return false;
      const original = new Map(request.tools?.map((tool) => [tool.name, tool]));
      const catalog = this.snapshotCatalog(request.toolCatalog, toolBindings);
      return this.store.tools.calls(pause).every((call) => {
        if (!call.hostWait && call.status !== "pending" && call.status !== "ready") return true;
        const deferred = this.resolveCatalogTool(scope, catalog, call.name);
        const candidates = deferred ? [deferred] : offers.filter(({ definition }) => sameToolContract(original.get(call.name), definition));
        return candidates.some((offer) => offer.definition.name === call.name && offer.definition.version === call.version
          && (call.effect === null || offer.definition.effect === call.effect) && (offer.binding ?? null) === call.binding
          && (!call.hostApproval || (offer.kind === "scoped" && !!offer.provider.prepareHostApproval)))
          || (desktopRevision && computers && !computers.available && this.desktopTools?.available(call.name, scope)
            && enabled.has(call.name) && call.binding === desktopBinding && this.desktopTools.definitions().some((definition) =>
              sameToolContract(original.get(call.name), definition) && definition.version === call.version
              && (call.effect === null || definition.effect === call.effect)));
      });
    }, cancelExecution && ((runId, executionId, workerId) => {
      this.stopWorker(runId, () => cancelExecution(runId, executionId, workerId, { executionOnly: true }));
    }));
    const checkinMs = this.progressPolicy?.checkinIntervalMs ?? defaultProgressCheckinMs;
    const pollMs = checkinMs > 0 ? Math.min(5_000, Math.max(50, Math.floor(checkinMs / 2))) : 5_000;
    this.wakeTimer = setInterval(() => this.wake(), pollMs).unref();
    this.wake();
  }

  wake(): void {
    if (this.stopping) return;
    for (const ready of [...this.harnessWaits]) ready();
    if (this.scheduled) {
      this.wakeRequested = true;
      return;
    }
    this.scheduled = Promise.resolve().then(() => this.dispatch()).catch((error: unknown) => this.report(error)).finally(() => {
      this.scheduled = undefined;
      if (this.wakeRequested) {
        this.wakeRequested = false;
        this.wake();
      }
    });
  }

  stop(drainMs: number): Promise<void> {
    return this.draining ??= this.drain(drainMs);
  }

  private async drain(drainMs: number): Promise<void> {
    this.stopping = true;
    clearInterval(this.wakeTimer);
    clearTimeout(this.checkinTimer);
    clearTimeout(this.workerRetry);
    clearTimeout(this.computerRetry);
    await this.scheduled;
    const running = Promise.all([...this.active.values()].map(({ done }) => done));
    const grace = AbortSignal.timeout(drainMs);
    try {
      await withDeadline(running, grace);
    } catch (error) {
      if (error !== grace.reason) throw error;
    }
    const cancelExecution = this.runtime.cancelExecution?.bind(this.runtime);
    for (const active of this.active.values()) {
      if (active.control.signal.aborted) continue;
      if (cancelExecution && !this.store.botHarness(active.run.botId)) {
        const { run } = active;
        active.workerStop = this.stopWorker(run.id, () => cancelExecution(run.id, run.leaseId, run.workerId));
      }
      active.control.abort();
    }
    await running;
    await Promise.all(this.controls);
  }

  async health(): Promise<HyperbotHealth> {
    const available = this.runtime.workerId ? !!await this.runtime.workerId() : true;
    return { status: available ? "ready" : "worker_unavailable", ...(available ? {} : { unavailableStage: "worker" }),
      queue: { active: this.active.size, limit: this.concurrency, ...this.store.queueState() } };
  }

  cancel(runId: string, pause?: ToolPause): void {
    const active = this.active.get(runId);
    this.offered.delete(runId);
    const workerId = active?.run.workerId ?? pause?.workerId ?? undefined;
    const executionId = active?.run.leaseId ?? pause?.nativeExecutionId;
    // Revoked work may be retried with the same run ID after authorization is restored.
    const cancelExecution = this.runtime.cancelExecution?.bind(this.runtime);
    const cancel = this.runtime.cancel?.bind(this.runtime);
    if (active && this.store.botHarness(active.run.botId)) {
      active.control.abort();
      this.wake();
      return;
    }
    if (executionId && cancelExecution) {
      const stop = active?.workerStop ?? this.stopWorker(runId, () => cancelExecution(runId, executionId, workerId));
      if (active) active.workerStop = stop;
      if (pause && !pause.nativeExecutionId) {
        this.trackControl(runId, this.discard(runId, pause.continuation, pause.workerId ?? undefined));
      }
    } else if (cancel && (active || (pause && !this.runtime.discard))) {
      const stop = active?.workerStop ?? this.stopWorker(runId, () => cancel(runId, workerId));
      if (active) active.workerStop = stop;
    } else if (pause) {
      this.trackControl(runId, this.discard(runId, pause.continuation, workerId));
    }
    active?.control.abort();
    this.wake();
  }

  private stopWorker(runId: string, stop: () => Promise<void>): Promise<void> {
    return this.trackControl(runId, withDeadline(Promise.resolve().then(stop), AbortSignal.timeout(5_000)));
  }

  private trackControl(runId: string, work: Promise<void>): Promise<void> {
    const pending = work.catch((error: unknown) => this.report(error, runId)).finally(() => { this.controls.delete(pending); });
    this.controls.add(pending);
    return pending;
  }

  private emitProgressCheckins(): void {
    if (this.stopping || !this.store.activeProgressCandidates) return;
    const nowMs = this.clock();
    const intervalMs = this.progressPolicy?.checkinIntervalMs ?? defaultProgressCheckinMs;
    if (intervalMs <= 0) return;
    clearTimeout(this.checkinTimer);
    let nextMs = Infinity;
    for (const candidate of this.store.activeProgressCandidates()) {
      const progress = this.store.replyOptions?.(candidate.id)?.progress;
      if (progress?.mode === "off") continue;
      const checkinIntervalMs = progress?.checkinIntervalMs ?? (progress?.mode === "detailed" ? Math.min(30_000, intervalMs) : intervalMs);
      if (checkinIntervalMs <= 0) continue;
      const startedAtMs = Date.parse(candidate.startedAt);
      const lastVisibleUpdateAtMs = candidate.lastVisibleAt ? Date.parse(candidate.lastVisibleAt) : null;
      // A per-message interval can be as short as the idle queue poll.
      // Wake on the actual deadline instead of waiting another full poll.
      const dueIn = Math.max(startedAtMs, lastVisibleUpdateAtMs ?? 0) + checkinIntervalMs - nowMs;
      if (dueIn > 0) nextMs = Math.min(nextMs, dueIn);
      if (!isCheckinDue({
        state: candidate.state,
        startedAtMs,
        lastVisibleUpdateAtMs,
        nowMs,
        existingCount: candidate.existingCount,
        userPrompt: candidate.input,
        policy: { ...this.progressPolicy, checkinIntervalMs },
      })) continue;
      const text = formatCheckinText({
        elapsedMs: Math.max(0, nowMs - startedAtMs),
        state: candidate.state,
        activeTool: candidate.activeTool,
        activeChildren: candidate.activeChildren,
        returnedSteps: candidate.returnedSteps,
        throttled: candidate.throttled,
        lastMilestone: candidate.lastMilestone,
        userPrompt: candidate.input,
      });
      const bucket = Math.floor(nowMs / checkinIntervalMs);
      this.store.recordRunProgress(candidate.id, {
        kind: "checkin",
        text,
        dedupeKey: `checkin:${bucket}`,
        nowMs,
      }, this.progressPolicy);
    }
    if (nextMs < 5_000) this.checkinTimer = setTimeout(() => this.wake(), Math.max(10, nextMs)).unref();
  }

  private async dispatch(): Promise<void> {
    if (this.stopping) return;
    this.emitProgressCheckins();
    if ((this.agentState && !this.agentState.ready()) || !this.store.hasOutstandingWork()) return;
    for (const pause of this.store.expireToolPauses(Date.now())) {
      this.offered.delete(pause.runId);
      this.trackControl(pause.runId, this.discard(pause.runId, pause.continuation, pause.workerId ?? undefined));
    }
    // A CLI waiting for a human retains its lease and MCP request. Allow
    // other chats to run, with bounded headroom for parked processes.
    const full = () => this.active.size >= this.concurrency + Math.min(this.harnessWaits.size, 8);
    if (full()) return;
    const workerId = this.workerRetry ? null : this.runtime.workerId ? await this.runtime.workerId() : undefined;
    if (this.stopping) return;
    if (workerId === null) this.scheduleWorkerRetry();
    if (workerId) {
      for (const runId of this.store.interruptLostContinuations(workerId)) this.offered.delete(runId);
    }
    while (!full()) {
      const run = this.store.claim(workerId ?? undefined, workerId === null);
      if (!run) {
        if (workerId !== null) this.scheduleComputerRetry();
        return;
      }
      const control = new AbortController();
      const done = Promise.resolve().then(() => this.process(run, control.signal)).finally(() => {
        // Startup recovery needs the lease to distinguish undispatched work from a started execution.
        try {
          if (!this.stopping || !control.signal.aborted) this.store.releaseRunLease(run);
        } finally {
          this.active.delete(run.id);
          if (run.conversationId && this.active.size) {
            for (const { run: child } of this.active.values()) {
              if (!child.conversationId && this.store.specialist(child.id)?.rootId === run.id
                && this.store.getRun(child.id)?.state === "cancelled") this.cancel(child.id);
            }
          }
          this.wake();
        }
      }).catch((error: unknown) => this.report(error, run.id));
      this.active.set(run.id, { control, done, run });
    }
  }

  private scheduleWorkerRetry(): void {
    if (this.stopping || this.workerRetry) return;
    this.workerRetry = setTimeout(() => {
      this.workerRetry = undefined;
      this.wake();
    }, 1_000).unref();
  }

  private scheduleComputerRetry(): void {
    if (this.computerRetry || this.stopping) return;
    const next = this.store.nextComputerRetry();
    if (next === null) return;
    this.computerRetry = setTimeout(() => {
      this.computerRetry = undefined;
      this.wake();
    }, Math.max(1, next - Date.now())).unref();
  }

  private async process(run: ClaimedRun, signal: AbortSignal): Promise<void> {
    const pause = this.store.tools.pause(run.id);
    // A tool pause or continuation round keeps any opening line visible until the next round writes, never appending.
    let replacePreview = !!pause || !!this.store.latestContinuationCheckpoint?.(run.id);
    const target: ExecutionTarget = {
      executionId: run.leaseId, workerId: run.workerId, signal,
      onReceiptRecovery: (start, end) => this.store.recordWorkerReconnect(run.id, run.leaseId, start, end),
      onOutput: (text, phase) => {
        if (signal.aborted) return;
        if (phase === "opening") {
          const progress = this.store.replyOptions?.(run.id)?.progress;
          if (progress?.mode === "off" || progress?.opening === false) return;
        }
        this.store.appendRunOutput(run, text, phase ?? (replacePreview ? "replace" : undefined));
        replacePreview = phase === "opening";
      },
    };
    let continuation = pause?.continuation;
    let stage: RunFailureStage = "context";
    const enterExecution = () => { stage = "execution"; };
    try {
      if (signal.aborted) return;
      const disabled = this.store.disabledRunFeature(run.id);
      if (disabled || !this.store.canExecute(run.id)) {
        this.store.finish(run.id, disabled ? "interrupted" : "failed", null,
          disabled ? disabledRunCode(disabled) : "execution_authorization_revoked");
        this.offered.delete(run.id);
        await this.discard(run.id, continuation, pause?.workerId ?? run.workerId);
        return;
      }
      const scope = this.store.toolScope(run.id);
      const harnessId = this.store.botHarness(run.botId);
      const peerMessage = run.conversationId && this.store.privateBotSender?.(run.id);
      if (harnessId && (peerMessage || !scope || !this.store.ownsBot(run.botId, scope.userId) || scope.hostExecution || scope.triggerSource
        || pause || !this.localHarnesses?.list(scope)?.some(h => h.id === harnessId && h.available))) {
        throw new HarnessFailure("local_harness_unavailable");
      }
      const answer = !pause && !peerMessage && scope && !this.store.specialist(run.id) && !this.store.isTeamDraft(run.id) && !this.store.hostExecutionRequest?.(run.id)
        ? runMemoryCommand(this.store.memoryEnabled(scope.botId) ? this.memories : undefined, scope, run.input, this.store.ownsBot(scope.botId, scope.userId),
          () => this.store.beginRunDispatch(run)) : undefined;
      if (answer !== undefined) {
        this.store.finish(run.id, "succeeded", answer, null, { memoryCommand: true });
        return;
      }
      if (harnessId) {
        const bot = this.store.runBot(run.id);
        if (!bot || !scope || !this.localHarnesses) throw new HarnessFailure("local_harness_unavailable");
        const { delegatedInput, inputArtifacts, missingInputArtifacts, ...context } = this.store.executionContext(run.id);
        if (missingInputArtifacts) throw new InputArtifactContextUnavailable();
        const fileIds = (inputArtifacts ?? []).map(file => file.id);
        let last: HarnessPhase | undefined, changes = 0;
        const activity = (phase: HarnessPhase) => {
          if (phase === last || signal.aborted || changes >= 160) return;
          last = phase;
          changes++;
          this.store.recordHarnessPhase(run, phase);
        };
        activity("context");
        const group = run.groupId && this.store.harnessRoom?.(run);
        if (group && group.floor && this.localHarnesses.chooseRoom) {
          const floor = group.floor;
          const recent = this.store.features.enabled("context-history")
            ? this.contexts.recentTurns(this.store.historyBefore(run, floor.botIds)).modelHistory.groupHistory : undefined;
          const verifyRoute = () => {
            signal.throwIfAborted();
            if (!this.store.canExecute(run.id) || !this.localHarnesses?.list(scope)?.some(h => h.id === harnessId && h.available))
              throw new ContinuationUnavailable();
          };
          const timeout = AbortSignal.any([signal, AbortSignal.timeout(4000)]);
          const advice = await this.localHarnesses.chooseRoom(scope, harnessId, roomChoicePrompt(floor, recent ?? []),
            timeout, verifyRoute).catch(() => undefined);
          verifyRoute();
          // A failed selector did not volunteer the provisional speaker.
          const choice = timeout.aborted || !advice
            ? (floor.collaborate ? undefined : "NONE")
            : roomChoice(advice, floor, recent);
          if (choice && group.apply(choice) && choice !== "ALL") return;
        }
        const files = await readHarnessFiles(this.registry, scope, inputArtifacts ?? [], signal);
        const input = delegatedInput ?? run.input;
        const specialist = !run.conversationId && !!this.store.specialist(run.id);
        const { notes, memoryRecall } = await this.recall(run, scope, input, signal, specialist);
        const memories = [...notes.keys()];
        const ids = [...notes.values()];
        const offers = () => supportsTools(harnessId)
          ? harnessOffers(this.registry, scope, this.store.tools.enabled(run.botId)) : [];
        const original = offers();
        const hooks = original.length ? this.resolveRunHooks?.(scope, original.map(t => t.definition.name)) : undefined;
        const allowed = original.filter(t => !hooks?.deniedTools.includes(t.definition.name));
        const revision = allowed.length ? toolRevision(allowed) + (hooks?.revision ?? "") : undefined;
        const binding = openHarnessSession(this.store, run, scope, harnessId, notes, fileIds, id => {
          if (!this.memories || !this.store.memoryEnabled(scope.botId)) return;
          if (id === "owner-preference") return this.store.ownerPreference(scope) ?? undefined;
          const shared = memoryVisibility(this.store, scope) === "shared";
          const note = resolveNote(this.store, this.memories, this.retriever, scope, id).find(n =>
            n.id === id && inMemoryScope(n, scope.groupId, this.store.scopedGroupMemory) && (!shared || n.visibility === "shared"));
          return note && memoryText(note.text);
        }, revision);
        // A note can change during ranking, CLI startup or inference.
        const checkContext = () => {
          if (!(binding?.filesAvailable() ?? this.store.inputArtifactContextAvailable(run.id, fileIds))) throw new InputArtifactContextUnavailable();
          if (binding?.notesAvailable() === false || !this.memoryContextAvailable(run, memories, ids)) throw new MemoryContextUnavailable();
        };
        const checkTools = () => {
          if (!allowed.length) return;
          const current = offers().filter(t => !hooks?.deniedTools.includes(t.definition.name));
          if (!this.store.canExecute(run.id) || !this.runHooksAvailable(run, hooks)
            || !this.localHarnesses?.list(scope)?.some(h => h.id === harnessId && h.available)
            || toolRevision(current) + (hooks?.revision ?? "") !== revision) throw new ContinuationUnavailable();
        };
        checkContext();
        // Native sessions already contain earlier private turns. Groups still
        // need the room history to see messages sent between mentions.
        const history = binding && (!binding.session.id || run.groupId) ? this.store.historyBefore(run) : [];
        const { modelHistory, snapshot } = this.contexts.recentTurns(history);
        if (memoryRecall) snapshot.memoryRecall = memoryRecall;
        if (!this.store.saveRunContext(run, snapshot)) throw new Error("Execution authorization or lease was removed");
        this.store.beginRunDispatch(run);
        enterExecution();
        const generated: NonNullable<ToolResult["artifact"]>[] = [];
        let reply: string;
        const verify = () => { checkContext(); checkTools(); };
        try {
          let tools: HarnessTools | undefined;
          if (allowed.length) {
            this.offered.set(run.id, { tools: new Map(original.map(t => [t.definition.name, t])), hooks,
              harnessWorkspace: binding?.session.workspace ?? run.id,
              memoryTexts: memories, memoryIds: ids, inputArtifactIds: fileIds });
            tools = this.harnessCalls(run, allowed, signal, verify, activity);
          }
          activity(binding?.session.id ? "resuming" : "starting");
          reply = await this.localHarnesses.run(scope, harnessId, {
            bot, input, ...context, ...modelHistory, memories, files, ...(group && { room: group.room }),
          }, signal, verify, binding?.session, (delta, phase) => {
            activity("writing");
            replacePreview = phase === "replace";
            target.onOutput?.(delta);
          }, tools, activity, image => generated.push(image));
          checkTools();
        } finally { this.offered.delete(run.id); }
        signal.throwIfAborted();
        checkContext();
        const result = harnessOutput(reply);
        result.files.push(...generated);
        if (result.files.length) activity("files");
        const attachments = result.files.map(file => this.saveArtifact(run, randomUUID(), file));
        this.store.finish(run.id, "succeeded", result.output, null, { harness: binding?.commit(), attachments });
        return;
      }
      let result: ExecutionResult | undefined;
      if (pause) {
        stage = "tool";
        if (this.desktopTools && (this.store.desktopRevision(run.id) || this.store.hasDesktopToolHistory(run.id))) {
          const preparing = AbortSignal.any([signal, AbortSignal.timeout(15_000)]);
          await withDeadline(this.desktopTools.verifyRun(run.id), preparing);
        }
        result = await this.resume(run, pause, signal, target, enterExecution);
      } else {
        if (this.desktopTools && this.store.desktopRevision(run.id)) this.desktopTools.requireCompatibleRun(run.id);
        const { request, principalId } = await this.prepareRequest(run, signal);
        enterExecution();
        result = await this.execute(run, request, principalId, target, signal);
      }
      if (!result) {
        // Native resumes restore their frozen grants. An embedded runtime needs
        // the original offers until the outstanding pause has been consumed.
        if (pause?.nativeExecutionId || !this.store.tools.pause(run.id)) this.offered.delete(run.id);
        return;
      }
      if (signal.aborted) {
        if ("tools" in result) await this.discard(run.id, result.continuation, run.workerId);
        return;
      }
      if ("routed" in result) {
        // A Worker acknowledgement alone cannot finish a run. Only the authenticated
        // host callback can commit the schedule and settle the routing attempt.
        if (!this.agentState || !run.groupId || this.store.getRun(run.id)?.state !== "succeeded") {
          throw new Error("Uncommitted group route");
        }
        this.offered.delete(run.id);
        return;
      }
      if ("tools" in result) {
        continuation = result.continuation;
        stage = "tool";
        if (this.store.tools.pause(run.id)?.nativeExecutionId !== run.leaseId) {
          this.store.startToolPause(run.id, continuation, this.prepareToolCalls(run, result.tools), Date.now() + 20 * 60_000,
            result.durable ? undefined : run.workerId, result.durable ? run.leaseId : undefined);
        }
      } else if (this.tryContinueRun(run, result)) {
        this.offered.delete(run.id);
      } else {
        this.store.finish(run.id, "succeeded", result.output, null);
        this.offered.delete(run.id);
      }
    } catch (error) {
      if (signal.aborted || this.store.tools.pause(run.id)?.nativeExecutionId === run.leaseId) return;
      if (error instanceof HarnessFailure) {
        this.store.finish(run.id, "failed", null, error.code, {
          failureStage: error.code === "local_harness_unavailable" ? "configuration" : stage,
        });
        return;
      }
      if (error instanceof WaitingForComputer) {
        this.store.waitForComputer(run, Date.now() + 750);
        return;
      }
      if (error instanceof WorkerUnavailable) {
        this.scheduleWorkerRetry();
        if (!pause) {
          this.store.requeueUnstarted(run);
          this.offered.delete(run.id);
        }
        return;
      }
      const contextUnavailable = error instanceof MemoryContextUnavailable || error instanceof InputArtifactContextUnavailable || error instanceof RunHooksChanged;
      const interrupted = error instanceof ContinuationUnavailable || contextUnavailable
        || error instanceof UnknownToolOutcome || error instanceof ComputerBackendChanged || error instanceof SteeringUnavailable;
      const durableOutput = this.agentState && (!pause || pause.nativeExecutionId)
        ? this.store.completedAgentReply(run) : undefined;
      if (durableOutput) {
        this.store.finish(run.id, "succeeded", durableOutput, null);
        return;
      }
      const budgetDenied = this.store.modelBudgetDenied(run);
      if (contextUnavailable) stage = "context";
      if (error instanceof SteeringUnavailable) stage = "configuration";
      const code = budgetDenied ? "model_budget_exceeded" : error instanceof MemoryContextUnavailable ? "memory_context_unavailable"
        : error instanceof InputArtifactContextUnavailable ? "input_artifact_context_unavailable"
        : error instanceof RunHooksChanged ? "run_hooks_changed"
        : error instanceof SteeringUnavailable ? "steering_unavailable"
        : error instanceof UnknownToolOutcome ? "tool_outcome_unknown" : error instanceof ContinuationUnavailable
        ? "continuation_unavailable" : error instanceof WorkerInterrupted || error instanceof ComputerBackendChanged ? error.code
        : this.store.nativeAgentFailure(run) ?? "execution_failed";
      this.report(error, run.id, code, stage);
      this.offered.delete(run.id);
      if (error instanceof WorkerInterrupted) {
        try {
          await (this.runtime.cancelExecution?.(run.id, run.leaseId, run.workerId) ?? this.runtime.cancel?.(run.id, run.workerId));
        } catch (cause) {
          if (!(cause instanceof WorkerUnavailable)) this.report(cause, run.id);
        }
        await this.discard(run.id, continuation, pause?.workerId ?? run.workerId);
        this.store.finish(run.id, "interrupted", null, code, { failureStage: stage, releaseLeaseId: run.leaseId });
        return;
      }
      this.store.finish(run.id, interrupted ? "interrupted" : "failed", null, code, { failureStage: stage });
      await this.discard(run.id, continuation, pause?.workerId ?? run.workerId);
    }
  }

  private harnessCalls(run: ClaimedRun, offers: ToolOffer[], outer: AbortSignal, check: () => void,
                       activity: (phase: HarnessPhase) => void): HarnessTools {
    const definitions = offers.map(t => t.definition);
    let remaining = 32;
    // The host's persisted pause is per run. Serialize parallel MCP requests
    // and never let a second request replace an outstanding approval.
    let previous: Promise<unknown> = Promise.resolve();
    return { definitions, call: async (name, parameters, turn) => {
      if (--remaining < 0 || !definitions.some(t => t.name === name))
        return { ok: false, content: "Tool unavailable or call limit reached." };
      const signal = AbortSignal.any([outer, turn]);
      const next = previous.then(async () => {
        signal.throwIfAborted();
        check();
        const id = randomUUID();
        const calls = this.prepareToolCalls(run, [{ name, parameters, callId: id, interruptId: id }]);
        activity("tool");
        this.store.startToolPause(run.id, id, calls, Date.now() + 120_000);
        const pause = this.store.tools.pause(run.id)!;
        const read = () => this.store.tools.calls(pause)[0];
        let call = read();
        if (call.status === "pending") {
          const pending = Promise.withResolvers<void>();
          const ready = () => {
            try { if (read()?.status !== "pending") pending.resolve(); }
            catch (error) { pending.reject(error); }
          };
          this.harnessWaits.add(ready);
          this.wake();
          try { await withDeadline(pending.promise, signal); }
          finally { this.harnessWaits.delete(ready); }
          signal.throwIfAborted();
          check();
          call = read();
        }
        if (call.status === "ready") {
          if (await this.executeTool(run, call, signal) !== "complete") throw new ContinuationUnavailable();
          call = read();
        }
        signal.throwIfAborted();
        check();
        this.store.tools.clearPause(run.id);
        activity("working");
        return { ok: call.status === "complete", content: toolReply(call, definitions.some(t => t.name === "read_tool_result")) };
      });
      previous = next;
      return next;
    } };
  }

  private prepareToolCalls(run: ClaimedRun, calls: WorkerToolCall[]) {
    const prepared = this.offered.get(run.id);
    const current = this.currentTools(run);
    const scope = this.store.toolScope(run.id);
    return calls.map((call) => {
      const eager = prepared?.tools.get(call.name);
      const offer = prepared?.hooks?.deniedTools.includes(call.name) ? undefined
        : eager ? (current.some((tool) => sameToolContract(eager.definition, tool.definition) && eager.binding === tool.binding) ? eager : undefined)
        : this.resolveCatalogTool(scope, prepared?.catalog, call.name);
      if (!offer) return { ...call, definition: undefined, denial: "tool_unavailable" as const };
      // Bind the saved zone before validation and approval. A later settings
      // change must not reinterpret a pending schedule's wall clock.
      if (offer?.kind === "scoped" && (offer.originalBinding ?? offer.binding) === "conversation-schedule-v1"
        && call.name === conversationScheduleTool && scope?.conversationId && !scope.groupId && !scope.hostExecution
        && !scope.triggerSource && !this.store.isTeamDraft(scope.runId) && this.store.ownsBot(scope.botId, scope.userId)
        && this.store.access.isHuman(scope.userId) && call.parameters.timeZone === undefined) {
        const timeZone = this.store.timeZone(scope.userId, scope.appId, scope.botId) ?? "UTC";
        call = { ...call, parameters: { ...call.parameters, timeZone } };
      }
      if (!this.registry.valid(offer, call.parameters)) {
        return { ...call, definition: undefined, denial: "invalid_arguments" as const };
      }
      if (call.name === "save_text_artifact" && offer?.provider instanceof LocalTextTools) {
        const parameters = offer.provider.prepareText(call.parameters,
          (id, maxBytes) => this.store.tools.readIntermediate(this.artifacts, run.id, id, maxBytes));
        if (!parameters) return { ...call, definition: undefined, preflightDenied: true };
        call = { ...call, parameters };
      }
      if (call.name === "computer_browser_fill_secret" && offer && offer.provider === this.desktopTools) {
        const parameters = scope && this.desktopTools?.loginApproval?.(call.parameters, scope);
        if (!parameters) return { ...call, definition: undefined };
        call = { ...call, parameters };
      }
      const definition = this.registry.valid(offer, call.parameters) ? invocationDefinition(offer, call.parameters, run.id) : undefined;
      if (definition && offer?.provider === this.desktopTools) this.desktopTools?.bindRun(run.id);
      if (offer?.kind === "scoped" && offer.definition.effect === "write" && offer.provider.validateWrite) {
        const tool = { definition: offer.definition, binding: offer.originalBinding ?? offer.binding };
        let valid = false;
        try { valid = !!definition && !!scope && offer.provider.validateWrite(tool, call.parameters, scope) === true; }
        catch { /* Invalid or unavailable schemas cannot authorize an approval. */ }
        if (!valid) return { ...call, definition: undefined, preflightDenied: true };
      }
      const hostApproval = definition?.effect === "write" && offer?.kind === "scoped" && !!offer.provider.prepareHostApproval
        && !!this.store.parkHostTool && !!this.store.hostExecutionRequest?.(run.id);
      const connectorSource: ConnectorUse["source"] | undefined = definition && offer?.kind === "scoped"
        ? offer.provider === this.registry.connector ? "hyperbot" : offer.provider.harnessMcp ? "hyperbot_mcp" : undefined
        : undefined;
      return { ...call, connectorSource, definition, binding: definition ? offer?.binding : undefined, ...(hostApproval && { hostApproval }) };
    });
  }

  private async recall(run: ClaimedRun, scope: ToolScope, input: string, signal: AbortSignal, specialist: boolean) {
    let memoryRecall: MemoryRecall | undefined;
    const visibility = memoryVisibility(this.store, scope);
    const memoryOn = this.store.memoryEnabled(scope.botId);
    const candidates = !memoryOn || specialist ? [] : (this.memories?.recallCandidates?.(scope.botId, input, 100, visibility, scope.groupId)
      ?? this.memories?.listMemories(scope.botId, 100, visibility) ?? [])
      .filter((memory) => inMemoryScope(memory, scope.groupId, this.store.scopedGroupMemory) && memory.botId === scope.botId && (!visibility || memory.visibility === visibility));
    let notes = new Map<string, string>();
    const semantic = memoryOn && !specialist && this.memories
      ? await semanticHits(this.retriever, this.memories, scope, input, visibility, signal, this.store.scopedGroupMemory) : [];
    if (memoryOn && !specialist && this.memories && scope.groupId && (this.retriever.rankGroup || this.retriever.groupReferences)) {
      semantic.push(...await groupHits(this.store, this.memories, this.retriever, scope, input, signal));
    }
    if (candidates.length || semantic.length) {
      const deadline = AbortSignal.any([signal, AbortSignal.timeout(25_000)]);
      try {
        notes = await withDeadline(recallMemories(this.retriever, input, candidates, deadline, semantic), deadline);
        memoryRecall = { strategy: this.memoryStrategy, selectedCount: notes.size };
      } catch (error) {
        signal.throwIfAborted();
        this.report(error, run.id, "memory_retriever_fallback");
        notes = await recallMemories(fallbackMemories, input, candidates, signal, semantic);
        memoryRecall = { strategy: fallbackMemories.implementation, selectedCount: notes.size,
          fallback: { from: this.memoryStrategy } };
      }
    }
    signal.throwIfAborted();
    if (semantic.length && this.memories) {
      for (const [text, id] of notes) {
        const version = [...candidates, ...semantic].find(m => m.id === id)?.version;
        if (!resolveNote(this.store, this.memories, this.retriever, scope, id).some(m => inMemoryScope(m, scope.groupId, this.store.scopedGroupMemory) && m.id === id && m.version === version
          && (!visibility || m.visibility === visibility) && memoryText(m.text) === text)) notes.delete(text);
      }
    }
    if (!this.store.memoryEnabled(scope.botId)) notes.clear();
    const preference = this.memories && !specialist && this.store.ownerPreference(scope);
    if (preference && !notes.has(preference)) {
      // Preserve the five-note Worker contract and prefer Bot-specific pinned notes.
      if (notes.size >= 5) notes.delete([...notes.keys()].at(-1)!);
      notes.set(preference, "owner-preference");
    }
    return { notes, memoryRecall };
  }

  private async prepareRequest(run: ClaimedRun, signal: AbortSignal): Promise<{ request: ExecutionRequest; principalId: string }> {
    const bot = this.store.runBot(run.id);
    const scope = this.store.toolScope(run.id);
    if (!bot || !scope) throw new Error("Bot or execution authorization is unavailable");
    const hosted = this.store.hostExecutionRequest?.(run.id);
    const runSteeringRevision = steeringRevision(this.steeringPolicy, scope);
    const model = this.store.runModel(run.id) ?? this.runtime.defaultModel?.(run.workerId);
    if (model && !this.store.bindRunModel(run, model)) throw new Error("Execution lease was removed");
    const { delegatedInput, missingInputArtifacts, ...context } = this.store.executionContext(run.id);
    if (missingInputArtifacts) throw new InputArtifactContextUnavailable();
    const peer = run.conversationId && this.store.privateBotSender?.(run.id);
    const specialist = !run.conversationId && this.store.specialist(run.id);
    const input = specialist
      ? `You are the private ${specialist.role} specialist. ${specialist.role === "review"
        ? "Check claims against the evidence. Report contradictions and gaps."
        : "Gather evidence, cite the source of each finding and flag uncertainty."} Return findings to the parent Bot.`
        + ` Preserve exact identifiers and follow the assignment's requested output format.\n${run.input}`
      : delegatedInput ?? run.input;
    const hostWindow = hosted?.context.windowTokens;
    // A hosted caller owns the choice to import history into a native window.
    const window = hostWindow ?? (hosted && this.nativeWindowTokens === "auto" ? undefined : this.nativeWindowTokens);
    const teamDraft = this.store.isTeamDraft(run.id);
    const { notes, memoryRecall } = await this.recall(run, scope, input, signal, !!specialist || !!peer);
    // Honor an explicit text-only turn before expanding scoped providers.
    // Keep file work, automation, private delegations and managed teams intact.
    const textOnly = run.groupId && !run.parentRunId && !run.triggerSource && !hosted && !teamDraft
      && !context.inputArtifacts?.length
      && this.store.canOmitGroupTools?.(run.id);
    const offers = this.runtime.resume && !textOnly ? this.currentTools(run)
      .filter(({ definition }) => !teamDraft || this.store.teamDraftToolAllowed(run.id, definition.name, definition.effect)) : [];
    const tools = offers.map(({ definition }) => definition);
    const reference = hosted?.toolCatalog;
    if (reference) this.requireCatalogWorker(run);
    const catalogEntries = reference ? this.registry.catalog(scope, reference, tools.map(({ name }) => name)) : [];
    const catalog = reference && { reference, entries: new Map(catalogEntries.map((binding) => [binding.entry.name, binding])) };
    const hooks = this.resolveRunHooks?.(scope, [...tools.map(({ name }) => name), ...catalogEntries.map(({ entry }) => entry.name)]);
    const conversationArtifacts = !hosted && !specialist
      && offers.some(t => t.provider instanceof AttachmentTools && t.definition.name === "read_artifact")
      && !hooks?.deniedTools?.includes("read_artifact")
      ? this.store.authorizedConversationUploads?.(run.id).map(({ id, name, size, mediaType }) => ({ id, name, size, mediaType }))
      : undefined;
    const memoryTexts = [...notes.keys()];
    this.offered.set(run.id, { tools: new Map(offers.map((tool) => [tool.definition.name, tool])),
      catalog, memoryTexts, conversationArtifacts, memoryIds: [...notes.values()],
      inputArtifactIds: context.inputArtifacts?.map(({ id }) => id) ?? [], hooks, steeringRevision: runSteeringRevision });
    const hostBudget = hosted?.budget?.maxModelCalls;
    const hostIterations = hostBudget !== undefined && hostBudget >= 2 ? hostBudget - 1 : undefined;
    const toolIterations = hostIterations === undefined
      ? this.nativeToolIterations
      : this.nativeToolIterations === undefined ? hostIterations : Math.min(this.nativeToolIterations, hostIterations);
    const finalization = this.nativeFinalization ?? (hostBudget !== undefined && hostBudget >= 2 ? "final_answer" : undefined);
    const options = !hosted && !specialist ? this.store.replyOptions?.(run.id) : undefined;
    const opening = options?.progress?.mode === "off" ? false : options?.progress?.opening;
    const request: ExecutionRequest = {
      ...(options?.reasoningEffort && { reasoningEffort: options.reasoningEffort }),
      ...(opening !== undefined && { replyOpening: opening }),
      ...(textOnly && { groupTextOnly: true }),
      protocol: 1, runId: run.id, bot, input, ...(model && { model }), ...(hooks && { runHooks: hooks }),
      ...(runSteeringRevision && { steeringRevision: runSteeringRevision }),
      ...(!hosted && !specialist && this.replyPacing && { replyPacing: this.replyPacing }),
      ...(hosted?.context.protectedInstructions && { protectedInstructions: hosted.context.protectedInstructions }),
      ...(window !== undefined && { nativeWindowTokens: window }),
      ...(hosted && hostWindow && { hostHistory: hosted.context.messages ? [...hosted.context.messages] : hosted.context.history.map(({ input, output }) => ({ input, output })) }),
      ...(finalization && { nativeFinalization: finalization }),
      ...(toolIterations !== undefined && { nativeToolIterations: toolIterations }),
      ...(run.botProfileVersion ? { botProfileVersion: run.botProfileVersion } : {}),
      ...(run.triggerSource ? { triggerSource: run.triggerSource } : {}),
      history: [], memories: memoryTexts,
      ...context, ...(tools.length ? { tools } : {}),
      ...(specialist && specialist.mode === "fork" && this.store.features.enabled("context-history")
        && { forkParentInput: this.store.getRun(specialist.rootId)!.input }),
      ...(conversationArtifacts?.length && { conversationArtifacts }),
      ...(reference && { toolCatalog: { ...reference, entries: catalogEntries.map(({ entry }) => entry) } }),
      ...(() => {
        const checkpoint = this.store.latestContinuationCheckpoint?.(run.id);
        const remaining = this.isContinuationEligible(run)
          ? Math.max(0, (this.continuationPolicy?.maxRounds ?? defaultMaxContinuationRounds) - (checkpoint?.round ?? 0))
          : undefined;
        return {
          ...(checkpoint ? { continuationCheckpoint: checkpoint } : {}),
          ...(remaining !== undefined ? { continuationRemainingRounds: remaining } : {}),
        };
      })(),
    };
    // HostGroupChat reads the attributed group snapshot under the active Bot's grant.
    const nativeGroup = !!run.groupId && this.runtime.usesPersistentAgent === true && this.contexts.nativeGroupHistory;
    const contexts = model && !nativeGroup && !hosted?.context.windowTokens && this.store.features.enabled("context-history")
      ? await this.contexts.forModel(model, signal, typeof this.nativeWindowTokens === "number" ? this.nativeWindowTokens : undefined,
        !hosted && run.conversationId && !run.groupId && !run.triggerSource ? request : undefined)
      : this.contexts;
    const rolling = nativeGroup ? undefined : contexts.rollingStrategy;
    const { history, previous } = hosted ? { history: this.store.historyBefore(run) } : this.store.features.enabled("context-history")
      ? rolling ? this.store.rollingHistoryBefore(run, rolling, contexts.historyLimit, contexts.checkpoint?.portable) : { history: this.store.historyBefore(run) }
      : { history: [] };
    const usesContextCompressor = !nativeGroup && !hostWindow && (!hosted || this.store.features.enabled("context-history"));
    const budget = usesContextCompressor ? this.agentState?.openBudget({
      claim: run, summaryModelId: contexts.checkpoint?.summaryModelId,
      privateCheckpoint: !!contexts.checkpoint,
    }) : undefined;
    if (hosted && !hostWindow && !this.store.features.enabled("context-history") && history.length > 8) {
      throw new Error("host_context_history_unavailable");
    }
    const hostedContext = hosted && hostWindow ? contexts.supplied([], hosted.context.revision)
      : hosted && this.store.features.enabled("context-history")
      ? await contexts.build(history, signal,
        (error) => this.report(error, run.id, "context_compressor_fallback"), previous, model, budget?.grant)
        .finally(() => budget?.close())
      : hosted ? contexts.supplied(history, hosted.context.revision) : undefined;
    const builtContext = hosted && hostedContext ? { ...hostedContext, snapshot: { ...hostedContext.snapshot, sourceRevision: hosted.context.revision } }
      : nativeGroup ? contexts.recentTurns(history)
      : await contexts.build(history, signal,
        (error) => this.report(error, run.id, "context_compressor_fallback"), previous, model, budget?.grant)
        .finally(() => budget?.close());
    const { modelHistory, snapshot } = builtContext;
    if (model) snapshot.model = model;
    signal.throwIfAborted();
    if (memoryRecall) snapshot.memoryRecall = memoryRecall;
    if (!this.store.saveRunContext(run, snapshot)) throw new Error("Execution authorization or lease was removed");
    Object.assign(request, modelHistory);
    return { request, principalId: scope.userId };
  }

  private async execute(run: ClaimedRun, request: ExecutionRequest, principalId: string, target: ExecutionTarget,
                        signal: AbortSignal): Promise<ExecutionResult> {
    signal.throwIfAborted();
    this.requirePreparedContext(run);
    if (!this.agentState) {
      this.store.beginRunDispatch(run);
      return withDeadline(this.runtime.execute(request, target), signal);
    }
    const prepared = this.offered.get(run.id);
    const toolBindings = Object.fromEntries([
      ...Array.from(prepared?.tools.values() ?? []).flatMap(({ definition, binding }) => binding === undefined ? [] : [[definition.name, binding]]),
      ...Array.from(prepared?.catalog?.entries.values() ?? [], ({ entry, binding }) => [entry.name, binding]),
    ]);
    const snapshot = { request, toolBindings, memoryIds: prepared?.memoryIds };
    const frozen = this.store.rememberNativeRequest(run, snapshot);
    this.restoreToolOffers(run, frozen);
    if (frozen !== snapshot) this.requirePreparedContext(run);
    const connection = this.openAgentState(run, principalId, frozen.request);
    try {
      this.store.beginRunDispatch(run);
      const result = await withDeadline(this.runtime.execute({ ...frozen.request, agentHost: this.workerGrant(run, connection.grant) }, target), signal);
      return "routed" in result ? result : this.durableResult(run, result);
    } finally {
      await this.active.get(run.id)?.workerStop;
      connection.close();
    }
  }

  private workerGrant(run: ClaimedRun, grant: AgentHostGrant): AgentHostGrant {
    const modelConnection = this.store.hostModelConnection?.(run.id);
    return modelConnection ? { ...grant, modelConnection } : grant;
  }

  private durableResult(run: ClaimedRun, result: ExecutionResult): ExecutionResult {
    if ("tools" in result && result.continuation === run.leaseId.replaceAll("-", "") && this.store.hasNativePause(run, run.leaseId)) {
      return { ...result, durable: true };
    }
    const output = this.store.completedAgentReply(run);
    if (!output || !("output" in result) || result.output !== output) throw new Error("PersistentAgent result differs from its committed state");
    return { protocol: 1, runId: run.id, output, ...(result.finalizedAtLimit ? { finalizedAtLimit: true } : {}) };
  }

  private assignmentReads(scope: ToolScope, parentId: string): ToolOffer[] {
    if (!this.store.activePrivateGrant?.(scope.runId, parentId)) return [];
    const parent = this.store.getRun(parentId);
    const origin = this.store.toolScope(parentId);
    if (!parent || !origin) return [];
    const frozen = this.store.nativeAgentSnapshot(parent);
    const prepared = this.offered.get(parentId);
    const hooks = frozen ? frozen.request.runHooks : prepared?.hooks;
    if ((!prepared && !frozen) || !this.runHooksAvailable(parent, hooks)) return [];

    // Never persist borrowed grants on the Bot. Re-evaluate the initial contract,
    // the sender's live authority and both scopes on each call and after recovery.
    const enabled = this.store.tools.enabled(parent.botId);
    return this.registry.availableLocal(scope, enabled).filter(offer => {
      const { name, effect } = offer.definition;
      if (effect !== "read" || !offer.binding || hooks?.deniedTools.includes(name)
        || !offer.provider.privateAssignmentRead?.(name) || offer.provider.available?.(name, origin) === false) return false;
      const previous = prepared?.tools.get(name);
      const binding = frozen ? frozen.toolBindings[name] : previous?.binding;
      const definition = frozen ? frozen.request.tools?.find(tool => tool.name === name) : previous?.definition;
      return binding === offer.binding && sameToolContract(definition, offer.definition);
    });
  }

  private currentTools(run: Run): ToolOffer[] {
    const scope = this.store.toolScope(run.id);
    if (!scope) return [];
    const enabled = this.store.tools.enabled(run.botId);
    if (this.store.botHarness(run.botId)) return harnessOffers(this.registry, scope, enabled);
    const offers = workspaceOffers(this.registry.available(scope, enabled), enabled, false);
    const sender = run.conversationId && this.store.privateBotSender?.(run.id);
    if (sender) {
      // Only a human's personal request can consult the recipient's own records.
      // Keep group-originated private work isolated, even for an automatic Home.
      const personal = offers.filter(t => (t.provider instanceof AttachmentTools && t.definition.name === "read_artifact")
        || (sender.personal && t.kind === "scoped" && t.provider.privatePeerRecall === true
          && t.definition.effect === "read" && ["search_sessions", "read_session_turn", "search_bot_memory", "read_bot_memory"].includes(t.definition.name)));
      return scope && sender.personal ? personal.concat(this.assignmentReads(scope, sender.runId)) : personal;
    }
    const child = !run.conversationId && this.store.specialist(run.id);
    if (child) {
      const parent = this.store.nativeAgentSnapshot(this.store.getRun(child.rootId)!);
      const allowed = new Set(parent?.request.tools?.filter(tool => tool.effect === "read"
        && !parent.request.runHooks?.deniedTools.includes(tool.name)).map(tool => tool.name));
      return offers.filter(({ definition }) => allowed.has(definition.name) && definition.effect === "read"
        && ["web_search", "fetch_webpage", "read_artifact", "read_skill", "search_skills", "read_tool_result", "get_utc_time"].includes(definition.name));
    }
    return !scope?.hostExecution?.toolCatalog && offers.length === 1 && offers[0].definition.name === "read_tool_result" ? [] : offers;
  }

  private snapshotCatalog(catalog: ExecutionRequest["toolCatalog"], bindings: NativeAgentSnapshot["toolBindings"]): PreparedCatalog | undefined {
    if (!catalog) return;
    const { id, version, entries } = catalog;
    return { reference: { id, version }, entries: new Map(entries.flatMap((entry) => Object.hasOwn(bindings, entry.name)
      ? [[entry.name, { entry, binding: bindings[entry.name] }]] : [])) };
  }

  private resolveCatalogTool(scope: ToolScope | undefined, catalog: PreparedCatalog | undefined, name: string) {
    const descriptor = catalog?.entries.get(name);
    if (scope && catalog && descriptor) return this.registry.resolveCatalogTool(scope, catalog.reference, descriptor);
  }

  private requireCatalogWorker(run: ClaimedRun) {
    if (!this.agentState || (run.workerId && this.runtime.workerVersion
      && this.runtime.workerVersion(run.workerId)?.toolCatalog !== 1)) throw new ContinuationUnavailable();
  }

  private openAgentState(run: ClaimedRun, principalId: string, request: ExecutionRequest) {
    return this.agentState!.open(run, principalId, (calls) => {
      // Commit the new bindings atomically with the next native pause. Until
      // then a lost Worker must be able to resume the original publication.
      const extended = this.offered.get(run.id)?.extended;
      if (extended) this.store.saveConnectorPublication(run, extended);
      return this.prepareToolCalls(run, calls);
    }, request.steeringRevision,
      request.toolCatalog && ((names) => {
        const scope = this.store.toolScope(run.id);
        const prepared = this.offered.get(run.id);
        if (!scope || !prepared?.catalog) return [];
        return [...new Set(names)].flatMap((name) => {
          if (prepared.hooks?.deniedTools.includes(name)) return [];
          const offer = this.resolveCatalogTool(scope, prepared.catalog, name);
          return offer ? [offer.definition] : [];
        });
      }));
  }

  private restoreToolOffers(run: Run, { request, toolBindings, memoryIds }: NativeAgentSnapshot): void {
    const frozen = new Map(request.tools?.map((tool) => [tool.name, tool]));
    const offers = this.currentTools(run).filter(({ definition, binding }) => {
      const original = frozen.get(definition.name);
      const expectedBinding = Object.hasOwn(toolBindings, definition.name) ? toolBindings[definition.name] : undefined;
      return sameToolContract(original, definition) && binding === expectedBinding;
    });
    this.offered.set(run.id, { tools: new Map(offers.map((tool) => [tool.definition.name, tool])),
      catalog: this.snapshotCatalog(request.toolCatalog, toolBindings), memoryTexts: request.memories, memoryIds,
      conversationArtifacts: request.conversationArtifacts,
      inputArtifactIds: request.inputArtifacts?.map(({ id }) => id) ?? [], hooks: request.runHooks, steeringRevision: request.steeringRevision });
  }

  memoryContextAvailable(run: Run, texts: readonly string[], ids?: readonly string[]): boolean {
    if (ids && ids.length !== texts.length) return false;
    try {
      const notes: { text: string; id?: string; version?: number }[] = texts.map((text, index) => ({ id: ids?.[index], text }));
      // A host can supply a tool with the same name as the Bot memory tool.
      if (!this.store.hostExecutionRequest?.(run.id)) {
        notes.push(...this.store.tools.searchedMemoryNotes(run.id, run.attempt ?? 0));
      }
      if (!notes.length) return true;
      const scope = this.store.toolScope(run.id);
      const store = this.memories;
      if (!scope || !store || !this.store.memoryEnabled(scope.botId)) return false;
      const sharedOnly = memoryVisibility(this.store, scope) === "shared";
      return notes.every(({ text, id, version }) => {
        if (id === "owner-preference") return this.store.ownerPreference(scope) === text;
        const current = id ? resolveNote(this.store, store, this.retriever, scope, id)
          : store.findMemories(scope.botId, text).filter(memory => memory.botId === scope.botId);
        return current.some((memory) => {
          if (!inMemoryScope(memory, scope.groupId, this.store.scopedGroupMemory) || (id && memory.id !== id) || (sharedOnly && memory.visibility !== "shared")) return false;
          return memoryText(memory.text) === text && (version == null || memory.version === version);
        });
      });
    } catch {
      return false;
    }
  }

  steeringPolicyMatches(run: Run, revision: string): boolean {
    return steeringRevision(this.steeringPolicy, this.store.toolScope(run.id)) === revision;
  }

  canSteer(run: Run): boolean {
    const revision = this.store.nativeAgentSnapshot(run)?.request.steeringRevision;
    return !!revision && this.steeringPolicyMatches(run, revision);
  }

  canSteerConversation(run: Run): boolean {
    if (this.store.botHarness(run.botId)) return false;
    const snapshot = this.store.nativeAgentSnapshot(run);
    if (!snapshot) return !!steeringRevision(this.steeringPolicy, this.store.toolScope(run.id, true));
    const revision = snapshot.request.steeringRevision;
    return !!revision && this.steeringPolicyMatches(run, revision);
  }

  runHooksAvailable(run: Run, hooks?: RunHooks): boolean {
    if (!hooks && !this.resolveRunHooks) return true;
    const scope = this.store.toolScope(run.id);
    if (!scope) return false;
    try {
      const frozen = this.store.nativeAgentSnapshot(run)?.request;
      const offered = this.offered.get(run.id);
      const names = frozen ? [...(frozen.tools ?? []), ...(frozen.toolCatalog?.entries ?? [])].map(({ name }) => name)
        : [...offered?.tools.keys() ?? [], ...offered?.catalog?.entries.keys() ?? []];
      return hooks?.revision === this.resolveRunHooks?.(scope, names)?.revision;
    } catch {
      return false;
    }
  }

  private requirePreparedContext(run: Run): void {
    const prepared = this.offered.get(run.id);
    if (!prepared) return;
    if (this.runtime.resume) {
      const loaded = this.store.tools.loadedSkillBindings(run.id, run.attempt ?? 0);
      if (loaded.length && !prepared.catalog?.entries.has("read_skill")) {
        const current = this.currentTools(run).find(o => o.definition.name === "read_skill");
        if (loaded.some(binding => binding !== current?.binding)) throw new ContinuationUnavailable();
      }
    }
    if (!this.runHooksAvailable(run, prepared.hooks)) throw new RunHooksChanged();
    if (prepared.steeringRevision && !this.steeringPolicyMatches(run, prepared.steeringRevision)) throw new SteeringUnavailable();
    if (!this.memoryContextAvailable(run, prepared.memoryTexts, prepared.memoryIds)) throw new MemoryContextUnavailable();
    if (!this.store.inputArtifactContextAvailable(run.id, prepared.inputArtifactIds)
        || !this.uploadsAvailable(run.id, prepared.conversationArtifacts)) throw new InputArtifactContextUnavailable();
  }

  private async resume(run: ClaimedRun, pause: ToolPause, control: AbortSignal, target: ExecutionTarget,
                       enterExecution: () => void): Promise<ExecutionResult | undefined> {
    if (pause.nativeExecutionId) {
      const snapshot = this.store.nativeAgentSnapshot(run);
      const scope = this.store.toolScope(run.id);
      if (!this.agentState || !snapshot || !scope || !this.store.hasNativePause(run, pause.nativeExecutionId)
        || this.store.tools.hasExecutingCalls(run.id) || !this.runtime.validateContinuation) throw new ContinuationUnavailable();
      if (snapshot.request.toolCatalog) this.requireCatalogWorker(run);
      const connection = this.openAgentState(run, scope.userId, snapshot.request);
      try {
        const nativeTarget = { ...target, nativeResume: { request: snapshot.request,
          agentHost: this.workerGrant(run, connection.grant), previousExecutionId: pause.nativeExecutionId } };
        this.restoreToolOffers(run, snapshot);
        const result = await this.continueTools(run, pause, control, nativeTarget, enterExecution);
        if (result && "output" in result && !this.store.completedAgentReply(run)) return result;
        return result && this.durableResult(run, result);
      } finally {
        await this.active.get(run.id)?.workerStop;
        connection.close();
      }
    }
    if (!this.runtime.resume || !this.offered.has(run.id) || (pause.workerId && pause.workerId !== target.workerId)) {
      throw new ContinuationUnavailable();
    }
    return this.continueTools(run, pause, control, target, enterExecution);
  }

  private isContinuationEligible(run: ClaimedRun): boolean {
    const maxRounds = this.continuationPolicy?.maxRounds ?? defaultMaxContinuationRounds;
    return maxRounds > 0 && !!run.conversationId && !run.groupId && !run.parentRunId && !this.store.toolScope(run.id)?.appId && !run.triggerSource
      && !this.store.hostExecutionRequest?.(run.id)
      && !this.store.specialist(run.id) && !this.store.privateBotSender?.(run.id)
      && !this.store.isTeamDraft(run.id);
  }

  private tryContinueRun(run: ClaimedRun, result: Extract<ExecutionResult, { output: string }>): boolean {
    if (!result.finalizedAtLimit) return false;
    const current = this.store.getRun(run.id);
    if (!current) return false;
    const attempt = run.attempt ?? 0;
    const currentRound = this.store.latestContinuationCheckpoint(run.id)?.round ?? 0;
    const maxRounds = this.continuationPolicy?.maxRounds ?? defaultMaxContinuationRounds;
    const cycle = detectToolCycle(this.store.recentToolFingerprints(run.id, attempt, undefined, "work"), this.continuationPolicy);
    const decision = canContinueRun({
      finalizedAtLimit: true,
      round: currentRound,
      maxRounds,
      state: current.state,
      cancelled: current.state === "cancelled",
      deniedAction: this.store.hasDeniedAction(run.id, attempt),
      stalledLoop: cycle.status === "stop",
      budgetDenied: this.store.modelBudgetDenied(run),
      isPersonalPrivateRoot: this.isContinuationEligible(run),
    });
    if (!decision.continue) {
      if (decision.reason === "stalled_loop" && cycle.status === "stop") {
        this.store.recordRunProgress(run.id, {
          kind: "blocker",
          text: formatCycleBlockerText(cycle.tool, cycle.repeats, run.input),
          dedupeKey: `cycle:${cycle.tool}`,
        }, this.progressPolicy);
      }
      return false;
    }
    const checkpoint = this.store.buildContinuationCheckpoint(run, decision.nextRound, maxRounds, result.output);
    return this.store.continueRun(run, checkpoint, this.progressPolicy);
  }

  private isConcurrencySafeHostTool(run: Run, call: ToolCallRecord): boolean {
    if (call.hostApproval) return false;
    return this.store.hostSubmittedTools?.(run.id)?.some((tool) => tool.name === call.name && tool.concurrencySafe === true) ?? false;
  }

  private refreshConnections(run: ClaimedRun, calls: ToolCallRecord[], target: ExecutionTarget) {
    const answered = calls.filter(c => c.name === requestConnectorTool && c.effect === "user_input"
      && c.status === "complete" && c.content === "Connected");
    if (!answered.length || run.groupId || run.triggerSource || !run.conversationId) return;
    const prepared = this.offered.get(run.id);
    const scope = this.store.toolScope(run.id);
    if (!prepared || !scope || scope.hostExecution || prepared.catalog) return;
    const request = prepared.tools.get(requestConnectorTool);
    if (!request || request.kind !== "scoped") return;
    const toolkits = new Set(answered.filter(c => c.binding === request.binding).map(c => c.parameters.toolkit));
    const allowed = new Set(this.store.connections.list(scope.userId)
      .filter(a => a.status === "active" && toolkits.has(a.toolkit)).map(a => "connected:" + a.id));
    const frozen = target.nativeResume && this.store.nativeAgentSnapshot(run);
    const tools = new Map(prepared.tools);
    const added = this.currentTools(run).filter(t => t.kind === "scoped" && t.provider === request.provider
      && allowed.has(t.originalBinding ?? t.binding) && !tools.has(t.definition.name)
      && !Object.hasOwn(frozen?.toolBindings ?? {}, t.definition.name));
    if (!added.length) return;
    const policy = this.resolveRunHooks?.(scope, [...tools.keys(), ...added.map(t => t.definition.name)]);
    if (policy?.revision !== prepared.hooks?.revision) return;
    const accepted = added.filter(t => !policy?.deniedTools.includes(t.definition.name)
      && !prepared.hooks?.deniedTools.includes(t.definition.name));
    if (!accepted.length) return;
    for (const t of accepted) tools.set(t.definition.name, t);
    prepared.tools = tools;
    if (target.nativeResume && frozen) {
      const connectorTools = accepted.map(t => t.definition);
      target.nativeResume.connectorTools = connectorTools;
      prepared.extended = { ...frozen,
        request: { ...frozen.request, tools: [...frozen.request.tools ?? [], ...connectorTools] },
        toolBindings: { ...frozen.toolBindings, ...Object.fromEntries(accepted.map(t => [t.definition.name, t.binding!])) } };
    }
    return accepted.map(t => t.definition.name);
  }

  private async continueTools(run: ClaimedRun, pause: ToolPause, control: AbortSignal, target: ExecutionTarget,
                             enterExecution: () => void): Promise<ExecutionResult | undefined> {
    if (!this.runtime.resume) throw new ContinuationUnavailable();
    this.requirePreparedContext(run);
    let waiting = false;
    const calls = this.store.tools.calls(pause);
    // Each personal turn has one send. Choosing the first call would silently
    // write to a project before the coordinator can resolve the conflict.
    const privateSend = (call: ToolCallRecord) => call.name === "send_bot_message" && call.binding === "peer:send";
    const conflicting = !run.groupId && calls.filter(privateSend).length > 1;
    for (const call of calls) {
      control.throwIfAborted();
      if (call.hostWait && !this.matchingTool(run, call)) throw new ContinuationUnavailable();
      if (call.status === "ready") {
        // Do not start a non-concurrency-safe call while concurrency-safe host waits are open.
        if (waiting && !this.isConcurrencySafeHostTool(run, call)) return undefined;
        if (this.runtime.validateContinuation) {
          await withDeadline(this.runtime.validateContinuation(run.id, pause.continuation, target.workerId,
            target.nativeResume ? target : undefined), control);
        }
        control.throwIfAborted();
        this.requirePreparedContext(run);
        if (conflicting && privateSend(call)) {
          if (!this.store.tools.denyUnstartedCall(call.id, JSON.stringify({
            error: "conflicting_private_sends", dispatched: false,
            next: "Choose one send for this turn. For a different Bot use independent=true. Use read_bot_reply for earlier results.",
          }))) throw new Error("Tool was already claimed");
          continue;
        }
        const disposition = await this.executeTool(run, call, control);
        if (disposition === "waiting") {
          if (!this.isConcurrencySafeHostTool(run, call)) return undefined;
          waiting = true;
          continue;
        }
        if (disposition === "delegated") {
          await this.discard(run.id, pause.continuation, target.workerId);
          return undefined;
        }
      }
    }
    if (waiting) return undefined;
    const prepared = this.offered.get(run.id);
    const canPage = !!prepared?.tools.has("read_tool_result") && !prepared.hooks?.deniedTools.includes("read_tool_result");
    const toolResultLimits = this.store.hostExecutionRequest?.(run.id)?.toolResultLimits;
    const completed = this.store.tools.calls(pause);
    const replies = completed.map(call => ({
      interruptId: call.interruptId, ok: call.status === "complete", content: toolReply(call, canPage, toolResultLimits),
      ...(call.imageRef ? { imageRef: call.imageRef } : {}),
    }));
    if (this.isContinuationEligible(run) && replies.length) {
      // Acknowledgments can change on every report even when the work is stuck.
      // Still check report-only batches for repeated identical reports.
      const work = completed.flatMap((call, i) => call.binding === runProgressBinding ? [] : [i]);
      const recent = this.store.recentToolFingerprints(run.id, run.attempt ?? 0, undefined, work.length ? "work" : "all");
      const cycleCalls = work.length ? recent : recent.slice(recent.findLastIndex(call => call.name !== "report_progress") + 1);
      const cycle = detectToolCycle(cycleCalls, this.continuationPolicy);
      if (cycle.status === "ok" && prepared?.tools.has("report_progress")
          && !prepared.hooks?.deniedTools.includes("report_progress")) {
        for (const [index, call] of completed.entries()) {
          if (call.name !== "web_search" || call.status !== "complete") continue;
          const blocker = searchAccessBlocker(run.input, replies[index]!.content);
          if (blocker) {
            this.store.recordRunProgress(run.id, { kind: "blocker", text: blocker, dedupeKey: "search-access" }, this.progressPolicy);
            break;
          }
        }
        const text = firstReadCheckin(recent, work.length, run.input, this.progressPolicy);
        if (text && this.store.replyOptions?.(run.id)?.progress?.checkinIntervalMs !== 0 && !this.store.getRun(run.id)?.progressUpdates?.length) {
          this.store.recordRunProgress(run.id, { kind: "checkin", text, dedupeKey: "first-reads" }, this.progressPolicy);
        }
      }
      if (cycle.status === "warn") {
        const last = replies[work.at(-1) ?? replies.length - 1]!;
        last.content = `${last.content}\n[Loop warning: repeated identical ${cycle.tool} call returned unchanged results (${cycle.repeats}x). Change approach, use a different tool, or report the blocker.]`;
      } else if (cycle.status === "stop") {
        const blockerText = formatCycleBlockerText(cycle.tool, cycle.repeats, run.input);
        this.store.recordRunProgress(run.id, { kind: "blocker", text: blockerText, dedupeKey: `cycle:${cycle.tool}` }, this.progressPolicy);
        await this.discard(run.id, pause.continuation, target.workerId);
        this.store.tools.clearPause(run.id);
        return { protocol: 1, runId: run.id, output: blockerText };
      }
    }
    control.throwIfAborted();
    if (!this.store.canExecute(run.id)) throw new ContinuationUnavailable();
    this.requirePreparedContext(run);
    this.resumeComputerWait(run);
    enterExecution();
    const unlocked = this.refreshConnections(run, completed, target);
    if (unlocked) {
      const i = completed.findIndex(c => c.name === requestConnectorTool && c.content === "Connected");
      replies[i]!.content += "\nNewly available tools: " + unlocked.join(", ");
    }
    return withDeadline(this.runtime.resume(run.id, pause.continuation, replies, target), control);
  }

  private matchingTool(run: Run, call: ToolCallRecord): ToolOffer | undefined {
    const prepared = this.offered.get(run.id);
    if (prepared?.hooks?.deniedTools.includes(call.name)) return undefined;
    const eager = prepared?.tools.get(call.name);
    const original = eager ?? this.resolveCatalogTool(this.store.toolScope(run.id), prepared?.catalog, call.name);
    if (!original || original.definition.version !== call.version
      || (call.effect !== null && invocationDefinition(original, call.parameters, run.id).effect !== call.effect)
      || (original.binding ?? null) !== call.binding) return undefined;
    const current = eager ? this.currentTools(run).find(({ definition, binding }) =>
      sameToolContract(original.definition, definition) && binding === original.binding) : original;
    if (!current || (call.hostApproval && (current.kind !== "scoped" || !current.provider.prepareHostApproval))) return undefined;
    const definition = invocationDefinition(current, call.parameters, run.id);
    return call.effect === null || definition.effect === call.effect ? { ...current, definition } : undefined;
  }

  private async executeTool(run: ClaimedRun, call: ToolCallRecord, control: AbortSignal, inner = false): Promise<"complete" | "delegated" | "waiting"> {
    let offer = this.matchingTool(run, call);
    let preparationFailure: string | undefined;
    if (this.desktopTools && offer?.provider === this.desktopTools && offer.definition.effect !== "user_input"
      && this.registry.valid(offer, call.parameters)) {
      const scope = this.store.toolScope(run.id);
      if (scope) {
        const preparing = AbortSignal.any([control, AbortSignal.timeout(65_000)]);
        preparationFailure = await withDeadline(this.desktopTools.prepare(call.name, scope, preparing), preparing);
      }
      offer = this.matchingTool(run, call);
    }
    control.throwIfAborted();
    this.requirePreparedContext(run);
    this.resumeComputerWait(run);
    const timeout = offer?.provider.timeoutMs?.(call.name, call.parameters, run.id) ?? 25_000;
    const signal = AbortSignal.any([control, AbortSignal.timeout(timeout)]);
    const context = this.store.toolContext(run.id, call.id, signal);
    const prepareApproval = offer?.kind === "scoped" && offer.provider.prepareHostApproval?.bind(offer.provider);
    if (!context || !offer || offer.definition.effect === "user_input" || !this.registry.valid(offer, call.parameters) || preparationFailure
      || (call.hostApproval && (!prepareApproval || !this.store.parkHostTool || !context.hostExecution))) {
      if (!this.store.tools.denyUnstartedCall(call.id, JSON.stringify(preparationFailure
        ? { error: "desktop_unavailable", message: preparationFailure, next: "Use a non-desktop tool if available." }
        : { error: "tool_unavailable", next: "Check the current tools and arguments. Request access through an available authorization tool if needed." }))) {
        throw new Error("Tool was already claimed");
      }
      return "complete";
    }
    if (!inner && call.name === "read_bot_reply" && offer.provider instanceof HandoffTools
        && this.store.joinPrivateReply && typeof call.parameters.receipt === "string" && call.parameters.receipt.includes(":")) {
      return this.store.joinPrivateReply(run, call.id, call.parameters);
    }
    if (!this.store.tools.beginCall(call.id)) throw new Error("Tool was already claimed");
    try {
      if (call.hostApproval && offer.kind === "scoped" && prepareApproval) {
        const approval = await withDeadline(prepareApproval({ definition: offer.definition, binding: offer.originalBinding ?? offer.binding },
          call.parameters, context), signal);
        signal.throwIfAborted();
        this.store.parkHostTool!(run, call.id, parseHostWait({ ...approval, kind: "approval" }));
        return "waiting";
      }
      if (offer.kind === "scoped" && offer.provider.isolatedWorkspace && this.store.botHarness(run.botId)) {
        context.workspaceGeneration = this.offered.get(run.id)?.harnessWorkspace ?? run.id;
      }
      const result = await withDeadline(this.registry.execute(offer, call.parameters, context), signal);
      signal.throwIfAborted();
      if (!this.store.toolContext(run.id, call.id, signal)) throw new Error("Run permission was removed");
      if (inner && (result.readProgram || result.subagent || result.wait || result.delegation || result.artifact || result.image)) {
        throw new Error("Only text reads are supported in programs");
      }
      if (result.readProgram) {
        let index = 0;
        result.content = await result.readProgram(async (name, parameters) => {
          signal.throwIfAborted();
          if (++index > 8 || name === call.name || JSON.stringify(parameters).length > 32_000) throw new Error("Invalid read");
          const key = `program:${call.id}:${index}`;
          const [step] = this.prepareToolCalls(run, [{ name, parameters, interruptId: key, callId: key }]);
          const original = this.offered.get(run.id)?.tools.get(name);
          if (original?.definition.effect !== "read") step.definition = undefined;
          const child = this.store.tools.programRead(call, step);
          await this.executeTool(run, child, signal, true);
          const value = this.store.tools.completedResult(run.id, child.id);
          if (value === undefined || value.length > 32_000) throw new Error("Read unavailable or too large");
          return value;
        });
        signal.throwIfAborted();
      }
      if (result.subagent) {
        const outcome = this.store.applySubagent(run, call.id, result.subagent, child => this.canSteerConversation(child));
        if (result.subagent.action === "start") this.wake();
        if ("stopped" in outcome && outcome.stopped) this.cancel(outcome.stopped.id, outcome.stopped.pause);
        return outcome.waiting ? "waiting" : "complete";
      }
      if (result.wait) {
        if (!context.hostExecution || !this.store.parkHostTool) throw new Error("Host tool waits require a trusted execution");
        this.store.parkHostTool(run, call.id, parseHostWait(result.wait));
        return "waiting";
      }
      if (call.name === "amend_bot_task" && offer.provider instanceof HandoffTools) {
        if (inner || !this.store.amendPrivateAssignment || offer.definition.effect !== "handoff")
          throw new Error("Private steering unavailable");
        this.store.amendPrivateAssignment(run,call.id,call.parameters.receipt as string,
          call.parameters.instruction as string,child => this.canSteerConversation(child));
        return "complete";
      }
      if (result.delegation && offer.definition.effect === "handoff" && call.name === "send_bot_message"
          && offer.provider instanceof HandoffTools && this.store.sendPrivateBotMessage) {
        const disposition = this.store.sendPrivateBotMessage(run, call.id, result.delegation);
        this.wake();
        return disposition === "waiting" ? "waiting" : "complete";
      }
      if (call.name === "invite_speakers" && offer.provider instanceof HandoffTools) {
        if (inner || !this.store.completeInvitation || offer.definition.effect !== "handoff") throw Error("Invitation unavailable");
        return this.store.completeInvitation(run.id, call.id) ? "delegated" : "complete";
      }
      if (result.delegation && offer.definition.effect === "handoff" && call.name === "delegate") {
        return this.store.completeDelegation(run.id, call.id, result.delegation) ? "delegated" : "complete";
      }
      const artifact = result.artifact && this.saveArtifact(run, call.id, result.artifact);
      let content = artifact ? `Artifact ID: ${artifact.id}\n${result.content}` : result.content;
      const attachmentImage = (call.name === "read_artifact" || call.name === hostedAttachmentToolName) && result.image;
      const textOnly = (this.store.runModel(run.id)?.acceptsImages ?? this.runtime.acceptsImages?.(run.workerId)) === false;
      if (attachmentImage && textOnly) content = result.imageFallbackContent
        ?? "The selected model cannot see this image. Tell the user to select a model that supports images or provide a text description.";
      const image = result.image && (attachmentImage
        ? !textOnly && result.image.byteLength <= maxUploadBytes && imageMediaType(result.image)
        : !textOnly && validComputerFrame(result.image))
        ? Buffer.from(result.image).toString("base64") : undefined;
      if (content.length > maxStoredToolResult) {
        const suffix = "\n[Provider output exceeded the retained result limit.]";
        content = content.slice(0, maxStoredToolResult - suffix.length).toWellFormed() + suffix;
      }
      let references = result.memoryReferences;
      if (!context.hostExecution && call.name === "search_bot_memory" && !references) {
        references = JSON.parse(result.content).matches;
        if (!Array.isArray(references)) throw new Error("Missing Bot memory references");
      }
      if (references && (!Array.isArray(references) || !references.every(note => note && typeof note.id === "string"
        && Number.isInteger(note.version) && note.version > 0 && typeof note.text === "string"))) {
        throw new Error("Invalid Bot memory references");
      }
      this.store.finishTool(call.id, "complete", content.toWellFormed(), artifact, image, references);
    } catch (error) {
      // Startup recovery classifies an executing tool as an unknown outcome.
      if (this.stopping && control.aborted) throw error;
      if (error instanceof ToolNotDispatched) {
        this.store.finishTool(call.id, "failed", error.message.slice(0, 8192).toWellFormed());
        return "complete";
      }
      if (error instanceof ComputerBackendChanged) {
        this.store.finishTool(call.id, "failed", "The desktop backend changed before this tool executed.");
        throw error;
      }
      if (offer.definition.effect === "write" || offer.definition.effect === "desktop") {
        if (error instanceof ConnectorFailure) this.report(error, run.id, error.diagnostic, "tool");
        this.store.finishTool(call.id, "unknown", "The tool outcome is unknown. Do not retry automatically.");
        throw new UnknownToolOutcome();
      }
      if (error instanceof ArtifactOutOfScope) {
        this.store.finishTool(call.id, "failed", JSON.stringify({
          error: "artifact_out_of_scope", message: "This ID is not available in the current task.",
          next: "Use a current task file or ask the user to attach it again with Reference. Do not search the host filesystem.",
        }));
        return "complete";
      }
      this.report(error, run.id, error instanceof ConnectorFailure ? error.diagnostic : "tool_execution_failed", "tool");
      this.store.finishTool(call.id, "failed", JSON.stringify({
        error: "tool_read_failed", message: "The tool could not complete.", next: "Try an alternate granted tool or a more specific query. Explain any remaining blocker.",
        ...(error instanceof ToolReadFailed && {
          ...(error.upstreamReason && { upstream_reason: error.upstreamReason }),
          ...(error.upstreamCode && { upstream_code: error.upstreamCode }),
        }),
      }));
    }
    return "complete";
  }

  private resumeComputerWait(run: ClaimedRun): void {
    if (!run.resumingComputerWait) return;
    this.store.resumeFromComputerWait(run);
    delete run.resumingComputerWait;
  }

  private saveArtifact(run: Run, id: string, value: NonNullable<ToolResult["artifact"]>): SavedArtifact {
    const name = value.name.trim();
    const bytes = value.bytes ?? Buffer.from(value.text, "utf8");
    const svg = isSvgArtifact(name, bytes);
    const validType = value.mediaType === "image/svg+xml" ? svg
      : isArtifactImage(value.mediaType) ? imageMediaType(bytes) === value.mediaType
      : ["text/plain", "text/markdown", "application/octet-stream"].includes(value.mediaType);
    if (!name || name.length > 120 || /[\/\\\x00-\x1f\x7f]/.test(name) || !validType) {
      throw new Error("Invalid artifact metadata");
    }
    if (bytes.byteLength > (value.bytes ? maxDownloadedArtifactBytes : 100_000)) throw new Error("Artifact is too large");
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    this.artifacts.put(id, bytes);
    return { id, runId: run.id, groupId: run.groupId, name, mediaType: svg ? "image/svg+xml" : value.mediaType, size: bytes.byteLength, sha256, intermediate: value.intermediate,
      createdAt: new Date().toISOString(), published: false };
  }

  private async discard(id: string, continuation?: string, workerId?: string): Promise<void> {
    if (!continuation || !this.runtime.discard) return;
    try {
      await this.runtime.discard(id, continuation, workerId);
    } catch (error) {
      this.report(error, id);
    }
  }
}
