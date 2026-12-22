import type { McpCallEntry, McpCalls } from "@hyperbot/contracts";
import type { McpCallReply, ToolScope } from "@hyperbot/core";

type Record = { userId: string; appId: string | null; entry: McpCallEntry };

export class McpLog {
  private sequence = 0;
  private readonly slots: Record[] = [];

  constructor(private readonly cap = 2000) {
    if (!Number.isSafeInteger(cap) || cap < 1 || cap > 2000) throw new RangeError("Invalid MCP log capacity");
  }

  async measure(scope: ToolScope, server: string, tool: string, args: object,
                invoke: () => Promise<McpCallReply>): Promise<McpCallReply> {
    const { userId, appId, botId, runId } = scope;
    const argKeys = Object.keys(args).filter(k => /^[a-zA-Z_][\w.-]{0,63}$/.test(k)).slice(0, 32);
    const argBytes = Buffer.byteLength(JSON.stringify(args));
    const startedAt = Date.now(), start = performance.now();
    let result: McpCallReply | undefined;
    try {
      result = await invoke();
      return result;
    } finally {
      const id = ++this.sequence;
      const status = result?.status === "completed" ? "ok" : result?.status === "failed" ? "tool-error" : "failed";
      const entry: McpCallEntry = { id, botId, runId, server, tool, startedAt, durationMs: Math.round(performance.now() - start),
        argKeys, argBytes, status, resultBytes: Buffer.byteLength(result?.content ?? ""),
        ...(status !== "ok" && { errorCode: result?.status ?? "transport" }) };
      this.slots[(id - 1) % this.cap] = { userId, appId, entry };
    }
  }

  read(userId: string, appId: string | null, afterId: number, visible: (runId: string) => boolean): McpCalls {
    const entries = this.slots.filter(r => r.userId === userId && r.appId === appId && r.entry.id > afterId)
      .map(r => r.entry).sort((a, b) => a.id - b.id).filter(r => visible(r.runId)).slice(0, 100);
    const times = entries.map(e => e.startedAt);
    return { entries: structuredClone(entries), oldestAt: times.length ? Math.min(...times) : null,
      newestAt: times.length ? Math.max(...times) : null };
  }
}
