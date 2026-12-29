import { randomUUID } from "node:crypto";
import type { SandboxResult } from "./index.js";

export interface TaskWorkspace {
  runId: string;
  attempt: number;
  artifactIds: string[];
  workspaceZip?: number;
  active(): boolean;
}

interface Lease {
  name: string;
  fingerprint: string;
  selection: Pick<TaskWorkspace, "attempt" | "artifactIds" | "workspaceZip">;
  active(): boolean;
  lastUsed: number;
  busy: boolean;
}

// One disposable tmpfs per active task. A lease is local to this runner and
// cannot be attached by a model-supplied container name or filesystem path.
export class Workspaces {
  private readonly queues = new Map<string, Promise<void>>();
  private readonly leases = new Map<string, Lease>();
  private timer?: NodeJS.Timeout;
  private closed = false;

  constructor(private readonly remove: (name: string) => Promise<void>) {}

  selection(runId: string, attempt: number) {
    const lease = this.leases.get(runId);
    if (!lease || lease.selection.attempt !== attempt || !lease.active() || Date.now() - lease.lastUsed >= 300_000) return;
    return { artifactIds: [...lease.selection.artifactIds], workspaceZip: lease.selection.workspaceZip };
  }

  private async discard(runId: string, lease: Lease) {
    if (this.leases.get(runId) !== lease) return;
    this.leases.delete(runId);
    if (!this.leases.size) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
    await this.remove(lease.name);
  }

  private sweep() {
    for (const [runId, lease] of this.leases) {
      if (lease.busy) continue;
      try {
        if (Date.now() - lease.lastUsed < 300_000 && lease.active()) continue;
      } catch { /* Reclaim when the authorization store is unavailable. */ }
      void this.discard(runId, lease);
    }
  }

  async execute(scope: TaskWorkspace, fingerprint: string, signal: AbortSignal,
    run: (name: string, resume: boolean) => Promise<SandboxResult>): Promise<SandboxResult> {
    const previous = this.queues.get(scope.runId);
    const ready = Promise.withResolvers<void>();
    this.queues.set(scope.runId, ready.promise);
    try {
      if (previous) await previous;
      return await this.use(scope, fingerprint, signal, run);
    } finally {
      if (this.queues.get(scope.runId) === ready.promise) this.queues.delete(scope.runId);
      ready.resolve();
    }
  }

  private async use(scope: TaskWorkspace, fingerprint: string, signal: AbortSignal,
    run: (name: string, resume: boolean) => Promise<SandboxResult>): Promise<SandboxResult> {
    signal.throwIfAborted();
    if (this.closed || !scope.runId || !scope.active()) throw new Error("Inactive sandbox task");
    const prior = this.leases.get(scope.runId);
    const resume = prior !== undefined && prior.fingerprint === fingerprint && Date.now() - prior.lastUsed < 300_000;
    if (!prior && this.leases.size >= 4) throw new Error("Workspace capacity exceeded");
    const lease = resume ? prior : {
      name: "hyperbot-sandbox-" + randomUUID(), active: scope.active, fingerprint,
      selection: { attempt: scope.attempt, artifactIds: [...scope.artifactIds], workspaceZip: scope.workspaceZip },
      lastUsed: Date.now(), busy: false,
    };
    lease.busy = true;
    this.leases.set(scope.runId, lease);
    this.timer ??= setInterval(() => this.sweep(), 5_000).unref();
    try {
      if (prior && !resume) await this.remove(prior.name);
      signal.throwIfAborted();
      if (this.closed) throw new Error("Workspace closed");
      const reply = await run(lease.name, resume);
      signal.throwIfAborted();
      if (reply.status !== "completed" || !reply.workspace || this.closed || !scope.active()) {
        await this.discard(scope.runId, lease);
        return { ...reply, workspace: "discarded" };
      }
      lease.lastUsed = Date.now();
      return { ...reply, workspace: resume ? "resumed" : "created" };
    } catch (error) {
      await this.discard(scope.runId, lease);
      throw error;
    } finally {
      lease.busy = false;
    }
  }

  async close() {
    this.closed = true;
    await Promise.all([...this.leases].filter(([, lease]) => !lease.busy)
      .map(([id, lease]) => this.discard(id, lease)));
    await Promise.all(this.queues.values());
  }
}
