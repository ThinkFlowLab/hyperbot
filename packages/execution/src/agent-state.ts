import { createHash, randomBytes } from "node:crypto";
import type { AddressInfo } from "node:net";
import type { ModelBudgetGrant, SteeringPolicy, ToolScope } from "@hyperbot/core";
import type { AuxiliaryModels, AgentHostGrant, ToolDefinition, WorkerToolCall } from "@hyperbot/contracts";
import type { PreparedCall } from "@hyperbot/persistence/tool-store";
import type { ClaimedRun, RuntimeStore } from "@hyperbot/persistence";

export const agentStateEndpoint = "/internal/v1/agent-state";
type BudgetTarget = Parameters<RuntimeStore["helperBudgetOperation"]>[0];
export type AgentStatePort = Pick<AgentStateBridge, "ready" | "open" | "openBudget">;

export function steeringRevision(policy: SteeringPolicy | undefined, scope: ToolScope | undefined): string | undefined {
  if (!policy || !scope) return undefined;
  try {
    if (policy.permits(scope)) return createHash("sha256").update(JSON.stringify([policy.id, policy.version])).digest("hex");
  } catch {
    // A failing extension cannot grant steering.
  }
  return undefined;
}

export class AgentStateBridge {
  private readonly grants = new Map<string, { run: ClaimedRun; prepare: (tools: WorkerToolCall[]) => PreparedCall[];
    steering?: string; toolSchemas?: (names: readonly string[]) => ToolDefinition[] }>();

  private readonly budgets = new Map<string, BudgetTarget>();

  constructor(private store: RuntimeStore, private address: () => AddressInfo | string | null, private steeringPolicy?: SteeringPolicy,
              private models?: AuxiliaryModels) {}

  private routes(runId: string) {
    return this.models && Object.keys(this.models).length && !this.store.hostExecutionRequest?.(runId)
      ? this.models : undefined;
  }

  ready(): boolean { return this.address() !== null; }

  openBudget(target: BudgetTarget): { grant: ModelBudgetGrant; close(): void } {
    const address = this.address();
    if (!address || typeof address === "string") throw new Error("Model budget requires a loopback listener");
    const token = randomBytes(32).toString("hex");
    this.budgets.set(token, target);
    const runId = "claim" in target ? target.claim.id : target.job.runId;
    const modelConnection = this.store.hostModelConnection?.(runId);
    const auxiliaryModels = this.routes(runId);
    return { grant: { ...(auxiliaryModels && { auxiliaryModels }), url: `http://127.0.0.1:${address.port}${agentStateEndpoint}`, token, ...(modelConnection && { modelConnection }) },
      close: () => { this.budgets.delete(token); } };
  }

  open(run: ClaimedRun, principalId: string, prepare: (tools: WorkerToolCall[]) => PreparedCall[],
       steering?: string, toolSchemas?: (names: readonly string[]) => ToolDefinition[]): { grant: AgentHostGrant; close(): void } {
    const address = this.address();
    if (!address || typeof address === "string") throw new Error("Agent state bridge requires a loopback listener");
    const principal = this.store.access.getUser(principalId);
    const receivedAt = this.store.runCreatedAt(run.id);
    if (!principal || !receivedAt) throw new Error("Agent source is unavailable");
    const token = randomBytes(32).toString("hex");
    this.grants.set(token, { run, prepare, steering, toolSchemas });
    const url = `http://127.0.0.1:${address.port}${agentStateEndpoint}`;
    const auxiliaryModels = this.routes(run.id);
    const grant = { ...(auxiliaryModels && { auxiliaryModels }), url, token, executionId: run.leaseId, sessionId: this.store.nativeAgentSessionId(run), principalId,
      principalName: principal.name, receivedAt,
      ...(run.groupId ? { groupId: run.groupId } : {}) };
    return { grant, close: () => { this.grants.delete(token); } };
  }

  hasExecutionGrant(authorization?: string): boolean {
    return !!authorization?.startsWith("Bearer ") && this.grants.has(authorization.slice(7));
  }

  // Instructions are append-only for the attempt. Subscribe synchronously after
  // the first authorized read, then recheck the lease and policy on every wake.
  async waitForSteering(authorization: string | undefined, body: unknown, signal: AbortSignal): Promise<unknown> {
    const current = this.apply(authorization, body);
    if (!authorization || !Array.isArray(current) || !body || typeof body !== "object"
        || Reflect.get(body, "operation") !== "steeringPull" || Reflect.get(body, "afterCount") !== current.length) return current;
    const grant = this.grants.get(authorization.slice(7));
    if (!grant) return;
    await this.store.eventUpdates.wait(`steering:${grant.run.id}`, signal, 2000, { unref: true });
    return signal.aborted ? undefined : this.apply(authorization, body);
  }

  apply(authorization: string | undefined, body: unknown): unknown {
    if (!authorization?.startsWith("Bearer ")) return;
    const token = authorization.slice(7);
    const budget = this.budgets.get(token);
    if (budget) return this.store.helperBudgetOperation(budget, body, this.models);
    const grant = this.grants.get(token);
    if (!grant) return;
    const operation: unknown = body && typeof body === "object" ? Reflect.get(body, "operation") : undefined;
    if (operation === "steeringPull" || operation === "steeringOffer" || operation === "steeringAck") {
      const scope = this.store.toolScope(grant.run.id);
      if (!grant.steering || steeringRevision(this.steeringPolicy, scope) !== grant.steering) return;
    }
    return this.store.agentStateOperation(grant.run, body, grant.prepare, !!grant.steering, grant.toolSchemas, this.models);
  }
}
