import type { RunProgressKind, ToolDefinition } from "@hyperbot/contracts";
import { runProgressBinding } from "@hyperbot/core";
import type { BoundTool, ScopedToolProvider, ToolContext, ToolResult, ToolScope } from "@hyperbot/core";
import type { RuntimeStore } from "@hyperbot/persistence";

const progressKinds: readonly Exclude<RunProgressKind, "checkin">[] = ["result", "decision", "blocker", "plan_change"];

const definition: ToolDefinition = {
  name: "report_progress",
  version: "1",
  effect: "read",
  discovery: "eager",
  description: "Share a brief, natural progress update in the user's language only for a meaningful milestone (a completed step or finding, key decision, blocker, or changed plan). Never mention internal rounds, continuation, timers, bracket tags, or raw tool names.",
  parameters: {
    type: "object",
    additionalProperties: false,
    required: ["kind", "summary"],
    properties: {
      kind: { type: "string", enum: [...progressKinds] },
      summary: { type: "string", minLength: 1, maxLength: 280, pattern: "\\S" },
    },
  },
};

const boundTool: BoundTool = { definition, binding: runProgressBinding };

export class RunProgressTools implements ScopedToolProvider {
  constructor(private readonly store: RuntimeStore) {}

  definitions(scope: ToolScope): readonly BoundTool[] {
    if (!scope.conversationId || scope.groupId || scope.appId || scope.hostExecution || !scope.runId) return [];
    const run = this.store.getRun(scope.runId);
    if (!run || run.groupId || run.parentRunId || !run.conversationId) return [];
    if (this.store.replyOptions?.(scope.runId)?.progress?.mode === "off") return [];
    if (this.store.specialist(scope.runId) || this.store.privateBotSender?.(scope.runId)) return [];
    return [boundTool];
  }

  async execute(tool: BoundTool, parameters: Record<string, unknown>, context: ToolContext): Promise<ToolResult> {
    context.signal.throwIfAborted();
    if (tool.definition.name !== definition.name) throw new Error(`Unknown tool ${tool.definition.name}`);
    const kind = parameters.kind as Exclude<RunProgressKind, "checkin">;
    const summary = String(parameters.summary ?? "");
    const outcome = this.store.recordRunProgress(context.runId, { kind, text: summary });
    return {
      content: JSON.stringify(outcome.recorded
        ? { recorded: true, sequence: outcome.update.sequence, kind: outcome.update.kind }
        : { recorded: false, reason: outcome.reason }),
    };
  }
}
