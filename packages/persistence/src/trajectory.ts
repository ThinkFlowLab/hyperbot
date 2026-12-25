import {
  isTerminal,
  type HarnessPhase,
  type RunState,
  type TrajectoryActiveStep,
  type TrajectoryCategorySummary,
  type TrajectoryQuery,
  type TrajectoryReport,
  type TrajectoryRun,
  type TrajectorySpan,
  type TrajectorySpanKind,
  type TrajectoryTokens,
} from "@hyperbot/contracts";
import { connectorFields, connectorJoins, connectorUse, type ConnectorRow } from "./connector-use.js";
import type { Sqlite } from "./database.js";

const phaseLabels: Record<HarnessPhase, string> = {
  context: "Preparing context", starting: "Starting session", resuming: "Resuming session",
  working: "Waiting for response", thinking: "Thinking", planning: "Planning", searching: "Searching the web",
  command: "Running a command", retrying: "Retrying", writing: "Writing reply", files: "Preparing files",
  tool: "Using tool",
};

const SENSITIVE_KEY = /(?:secret|token|password|passphrase|passwd|api[_-]?key|access[_-]?key|auth|authorization|cookie|credential|private[_-]?key|bearer|session|signature|x-api-key)/i;
const PEM_BLOCK = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g;
const AUTH_SCHEME = /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{6,}/gi;
const URL_CREDS = /([a-z][a-z0-9+.-]*:\/\/)([^\s/@:]+:[^\s/@]+)@/gi;
const KNOWN_SECRET_TOKEN = /\b(?:sk-[A-Za-z0-9_-]{8,}|gh[pousr]_[A-Za-z0-9_]{8,}|ak_[A-Za-z0-9_-]{8,}|xox[baprs]-[A-Za-z0-9-]{8,}|AIza[0-9A-Za-z_-]{16,}|AKIA[0-9A-Z]{16}|eyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,})\b/g;
const INLINE_KV_SECRET = /\b([a-z0-9_.-]*(?:secret|token|password|passphrase|passwd|api[_-]?key|access[_-]?key|authorization|cookie|credential|private[_-]?key))(\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,;]+)/gi;

export function redactSensitiveText(text: string, maxLength = 180): string {
  const cleaned = text
    .replace(PEM_BLOCK, "[REDACTED]")
    .replace(URL_CREDS, "$1[REDACTED]@")
    .replace(AUTH_SCHEME, "$1 [REDACTED]")
    .replace(KNOWN_SECRET_TOKEN, "[REDACTED]")
    .replace(INLINE_KV_SECRET, "$1$2[REDACTED]")
    .replace(/\s+/g, " ")
    .trim();
  if (cleaned.length <= maxLength) return cleaned;
  return cleaned.slice(0, Math.max(1, maxLength - 1)).trimEnd() + "…";
}

function formatParamValue(value: unknown, depth = 0): string {
  if (value === null || value === undefined) return String(value);
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  if (typeof value === "string") return JSON.stringify(redactSensitiveText(value, 64));
  if (Array.isArray(value)) {
    if (depth >= 1 || value.length > 3) return `[${value.length} items]`;
    return "[" + value.map((item) => formatParamValue(item, depth + 1)).join(", ") + "]";
  }
  if (typeof value === "object") {
    if (depth >= 1) return "{…}";
    const entries = Object.entries(value as Record<string, unknown>);
    if (!entries.length) return "{}";
    return "{" + entries.slice(0, 4).map(([k, v]) =>
      `${k}: ${SENSITIVE_KEY.test(k) ? '"[REDACTED]"' : formatParamValue(v, depth + 1)}`
    ).join(", ") + (entries.length > 4 ? ", …" : "") + "}";
  }
  return "[value]";
}

export function summarizeToolParameters(raw: string, maxLength = 180): string | null {
  const trimmed = raw.trim();
  if (!trimmed || trimmed === "{}") return null;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      const entries = Object.entries(parsed as Record<string, unknown>);
      if (!entries.length) return null;
      const parts = entries.slice(0, 6).map(([k, v]) =>
        `${k}=${SENSITIVE_KEY.test(k) ? "[REDACTED]" : formatParamValue(v)}`
      );
      if (entries.length > 6) parts.push(`+${entries.length - 6} more`);
      const joined = parts.join(", ");
      return joined.length <= maxLength ? joined : joined.slice(0, maxLength - 1).trimEnd() + "…";
    }
    return redactSensitiveText(String(parsed), maxLength);
  } catch {
    return redactSensitiveText(trimmed, maxLength);
  }
}

function parseTokens(usageJson: string | null): TrajectoryTokens {
  if (!usageJson) return { status: "unreported" };
  try {
    const parsed = JSON.parse(usageJson) as { status?: string; input_tokens?: unknown; output_tokens?: unknown };
    if (parsed.status === "known") {
      const inputTokens = typeof parsed.input_tokens === "number" && Number.isFinite(parsed.input_tokens) ? parsed.input_tokens : 0;
      const outputTokens = typeof parsed.output_tokens === "number" && Number.isFinite(parsed.output_tokens) ? parsed.output_tokens : 0;
      return { status: "known", inputTokens, outputTokens, totalTokens: inputTokens + outputTokens };
    }
    return { status: "unknown" };
  } catch {
    return { status: "unknown" };
  }
}

function modelLabel(purpose: string): string {
  switch (purpose) {
    case "agent": return "Model (agent)";
    case "context_compaction": return "Context compaction";
    case "reply_opening": return "Reply opening";
    case "memory_consolidation": return "Memory consolidation";
    case "memory_capture": return "Memory capture";
    default: return `Model (${purpose})`;
  }
}

function parseTimeMs(iso: string | null | undefined): number | null {
  if (!iso) return null;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : null;
}

type RunRow = {
  harnessId: string | null;
  id: string;
  botId: string;
  botName: string | null;
  conversationId: string | null;
  groupId: string | null;
  parentRunId: string | null;
  state: RunState;
  attempt: number;
  input: string;
};

type EventRow = {
  id: number;
  state: string;
  kind: string;
  at: string;
};

type ModelCallRow = {
  executionId: string;
  callId: string;
  purpose: string;
  modelId: string | null;
  usage: string | null;
  startedAt: number | null;
  denied: number;
  timingStart: number | null;
  timingEnd: number | null;
};

type ToolCallRow = ConnectorRow & {
  childId: string | null;
  id: string;
  name: string;
  parameters: string;
  status: string;
  effect: TrajectorySpan["effect"];
  timingStart: number | null;
  timingEnd: number | null;
};

type ReconnectRow = {
  stepId: string;
  startedMs: number;
  finishedMs: number | null;
};

type SteeringRow = {
  id: string;
  text: string;
  createdAt: string;
  offeredAt: string | null;
  receivedAt: string | null;
};

type ChildRunRow = {
  id: string;
  botName: string | null;
  state: RunState;
  input: string;
  firstAt: string | null;
  lastAt: string | null;
};

const SLOW_RUN_MS = 10_000;
const LOOP_TOOL_THRESHOLD = 6;

export class TrajectoryStore {
  constructor(private readonly db: Sqlite) {}

  forRun(runId: string, attempt?: number, nowMs = Date.now()): TrajectoryRun | undefined {
    const run = this.db.get<RunRow>(`
      SELECT r.id, r.bot_id AS botId, b.name AS botName, b.harness_id AS harnessId, r.conversation_id AS conversationId,
             r.group_id AS groupId, COALESCE(r.parent_run_id, (SELECT root_id FROM subagent_tasks WHERE child_id = r.id)) AS parentRunId, r.state,
             r.execution_attempt AS attempt, r.input
      FROM runs r
      LEFT JOIN bots b ON b.id = r.bot_id
      WHERE r.id = ?
    `, runId);
    if (!run) return undefined;
    return this.buildRunTrajectory(run, attempt ?? run.attempt, nowMs);
  }

  forOwner(
    userId: string,
    appId: string | null,
    query: TrajectoryQuery,
    visibility: { where: string; bindings: (string | number | null)[] },
    nowMs = Date.now(),
  ): TrajectoryReport {
    const limit = Math.max(1, Math.min(100, query.limit ?? 50));
    const filters: string[] = [
      "runs.owner_id = ?",
      "runs.application_id IS ?",
      visibility.where,
    ];
    const bindings: (string | number | null)[] = [userId, appId, ...visibility.bindings];
    if (query.conversationId) {
      filters.push("runs.conversation_id = ?");
      bindings.push(query.conversationId);
    }
    if (query.groupId) {
      filters.push("runs.group_id = ?");
      bindings.push(query.groupId);
    }
    if (query.botId) {
      filters.push("runs.bot_id = ?");
      bindings.push(query.botId);
    }
    const rows = this.db.all<RunRow>(`
      SELECT runs.id, runs.bot_id AS botId, b.name AS botName, b.harness_id AS harnessId, runs.conversation_id AS conversationId,
             runs.group_id AS groupId, COALESCE(runs.parent_run_id, (SELECT root_id FROM subagent_tasks WHERE child_id = runs.id)) AS parentRunId, runs.state,
             runs.execution_attempt AS attempt, runs.input
      FROM runs
      LEFT JOIN bots b ON b.id = runs.bot_id
      WHERE ${filters.join(" AND ")}
      ORDER BY COALESCE((SELECT MAX(id) FROM events WHERE events.run_id = runs.id), 0) DESC, runs.rowid DESC
      LIMIT ?
    `, ...bindings, limit);

    const runs = rows.map((row) => this.buildRunTrajectory(row, row.attempt, nowMs));
    return {
      summary: this.summarize(runs),
      runs,
    };
  }

  private buildRunTrajectory(run: RunRow, attempt: number, nowMs: number): TrajectoryRun {
    const events = this.db.all<EventRow>(
      "SELECT id, state, kind, at FROM events WHERE run_id = ? ORDER BY id",
      run.id,
    );

    const stateEvents = events.filter((e) => e.kind === "run.state_changed");
    const firstRunning = stateEvents.find((e) => e.state === "running");
    const firstEvent = stateEvents[0] ?? events[0];
    const terminalEvent = [...stateEvents].reverse().find((e) =>
      e.state === "succeeded" || e.state === "failed" || e.state === "interrupted" || e.state === "cancelled"
    );
    if (run.state === "interrupted" && terminalEvent?.state === "cancelled") run.state = "cancelled";
    const firstOutput = events.find((e) => e.kind === "run.output_changed");

    const modelRows = this.db.all<ModelCallRow>(`
      SELECT c.execution_id AS executionId, c.call_id AS callId, c.purpose, c.model_id AS modelId,
             c.usage, c.started_at AS startedAt, c.denied,
             t.started_ms AS timingStart, t.finished_ms AS timingEnd
      FROM agent_model_calls c
      LEFT JOIN step_timing t
        ON t.run_id = c.run_id AND t.kind = 'model' AND t.step_id = c.execution_id || '/' || c.call_id
      WHERE c.run_id = ? AND COALESCE(c.attempt, 0) = ?
      ORDER BY COALESCE(t.started_ms, c.started_at, 0), c.rowid
    `, run.id, attempt);

    const toolRows = this.db.all<ToolCallRow>(`
      SELECT c.id, c.name, c.parameters, c.status, c.effect, ${connectorFields},
             CASE WHEN c.name = 'wait_agent' THEN (
               SELECT child_id FROM subagent_tasks s WHERE s.root_id = c.run_id AND s.attempt = c.attempt
               AND (s.wait_call = c.id OR (c.status = 'complete' AND json_valid(c.content)
                 AND json_extract(c.content, '$.id') = s.child_id))
             ) END AS childId,
             t.started_ms AS timingStart, t.finished_ms AS timingEnd
      FROM tool_calls c JOIN runs r ON r.id = c.run_id ${connectorJoins}
      LEFT JOIN step_timing t
        ON t.run_id = c.run_id AND t.kind = 'tool' AND t.step_id = c.id
      WHERE c.run_id = ? AND c.attempt = ?
      ORDER BY COALESCE(t.started_ms, 0), c.rowid
    `, run.id, attempt);

    const reconnectRows = this.db.all<ReconnectRow>(`
      SELECT step_id AS stepId, started_ms AS startedMs, finished_ms AS finishedMs
      FROM step_timing
      WHERE run_id = ? AND kind = 'worker_reconnect'
      ORDER BY started_ms
    `, run.id);

    const steeringRows = this.db.all<SteeringRow>(`
      SELECT id, text, created_at AS createdAt, offered_at AS offeredAt, received_at AS receivedAt
      FROM run_steering
      WHERE run_id = ? AND attempt = ?
      ORDER BY rowid
    `, run.id, attempt);

    const childRows = this.db.all<ChildRunRow>(`
      SELECT r.id, COALESCE(s.name, b.name) AS botName, r.state, r.input,
             (SELECT MIN(at) FROM events e WHERE e.run_id = r.id) AS firstAt,
             (SELECT MAX(at) FROM events e WHERE e.run_id = r.id) AS lastAt
      FROM runs r
      LEFT JOIN bots b ON b.id = r.bot_id
      LEFT JOIN subagent_tasks s ON s.child_id = r.id
      WHERE (r.parent_run_id = ? AND s.child_id IS NULL) OR r.id IN (
        SELECT child_id FROM subagent_tasks WHERE root_id = ? AND attempt = ?
      )
      ORDER BY r.rowid
    `, run.id, run.id, attempt);

    const candidateStarts: number[] = [];
    const runningStartMs = parseTimeMs(firstRunning?.at);
    const firstEventMs = parseTimeMs(firstEvent?.at);
    if (runningStartMs !== null) candidateStarts.push(runningStartMs);
    else if (firstEventMs !== null) candidateStarts.push(firstEventMs);
    for (const m of modelRows) {
      const s = m.timingStart ?? m.startedAt;
      if (typeof s === "number" && Number.isFinite(s)) candidateStarts.push(s);
    }
    for (const t of toolRows) {
      if (typeof t.timingStart === "number" && Number.isFinite(t.timingStart)) candidateStarts.push(t.timingStart);
    }
    for (const rc of reconnectRows) candidateStarts.push(rc.startedMs);

    const baseMs = runningStartMs ?? firstEventMs ?? (candidateStarts.length ? Math.min(...candidateStarts) : nowMs);
    const terminal = isTerminal(run.state);
    const endMs = parseTimeMs(terminalEvent?.at) ?? (terminal ? baseMs : nowMs);

    const firstOutputMs = parseTimeMs(firstOutput?.at);
    const ttftMs = firstOutputMs !== null ? Math.max(0, firstOutputMs - baseMs) : null;

    const spans: TrajectorySpan[] = [];
    let inputTokens = 0;
    let outputTokens = 0;
    let compactionCalls = 0;

    for (const m of modelRows) {
      const startMs = m.timingStart ?? m.startedAt ?? baseMs;
      const done = m.denied === 1 || m.usage !== null || m.timingEnd !== null;
      const finishMs = m.timingEnd ?? (done ? startMs : (terminal ? Math.max(startMs, endMs) : Math.max(startMs, nowMs)));
      const durationMs = Math.max(0, finishMs - startMs);
      const tokens = parseTokens(m.usage);
      if (tokens.status === "known") {
        inputTokens += tokens.inputTokens ?? 0;
        outputTokens += tokens.outputTokens ?? 0;
      }
      const category = m.purpose || "agent";
      if (category === "context_compaction") compactionCalls++;
      const status = m.denied === 1 ? "denied" : done ? "complete" : terminal ? "interrupted" : "running";
      const tokenPart = tokens.status === "known"
        ? ` · ${(tokens.inputTokens ?? 0).toLocaleString()} in / ${(tokens.outputTokens ?? 0).toLocaleString()} out`
        : "";
      spans.push({
        id: `model:${m.executionId}:${m.callId}`,
        runId: run.id,
        kind: "model",
        category,
        label: modelLabel(category),
        status,
        startOffsetMs: Math.max(0, startMs - baseMs),
        durationMs,
        tokens,
        modelId: m.modelId,
        summary: `${m.modelId ?? "model"} · ${category}${tokenPart}`,
      });
    }

    // A tool boundary ends the CLI interval. Its own receipt supplies the
    // authoritative status, so an MCP call never appears twice.
    const activity = !run.harnessId ? [] : this.db.all<{ id: number; at: string; phase: HarnessPhase | null; callId: string | null }>(`
      SELECT id, at, json_extract(detail, '$.phase') AS phase, json_extract(detail, '$.callId') AS callId
      FROM run_execution_events WHERE run_id = ? AND attempt = ?
        AND json_extract(detail, '$.type') IN ('harness.phase', 'tool.state_changed')
      ORDER BY id`, run.id, attempt);
    const order = new Map<string, number>();
    const offeredAt = new Map<string, number>();
    for (const { id, callId, at } of activity) {
      if (callId && !offeredAt.has(callId)) {
        order.set("tool:" + callId, id);
        offeredAt.set(callId, Date.parse(at));
      }
    }
    const phases = activity.filter(row => row.phase !== null);
    phases.forEach(({ id, at, phase }, index) => {
      if (!phase || phase === "tool" || !Object.hasOwn(phaseLabels, phase)) return;
      const next = phases[index + 1];
      const start = Date.parse(at);
      const status = next || run.state === "succeeded" ? "complete" : terminal ? run.state : "running";
      order.set("harness:" + id, id);
      spans.push({ id: `harness:${id}`, runId: run.id, kind: "harness", category: phase,
        label: phaseLabels[phase], status, startOffsetMs: Math.max(0, start - baseMs),
        durationMs: Math.max(0, (next ? Date.parse(next.at) : endMs) - start) });
    });

    for (const t of toolRows) {
      // step_timing only records a tool once it moves ready -> executing. A tool that is still
      // queued (ready/pending) or finished without executing has no start, so it gets no duration
      // instead of a fabricated duration. Use the offer time when available.
      const started = typeof t.timingStart === "number" && Number.isFinite(t.timingStart);
      const queued = !started && !terminal && (t.status === "ready" || t.status === "pending");
      const startMs = started ? t.timingStart! : offeredAt.get(t.id) ?? (queued ? Math.max(baseMs, nowMs) : baseMs);
      const executing = started && t.timingEnd === null && t.status === "executing" && !terminal;
      const finishMs = !started ? startMs : t.timingEnd ?? (executing ? Math.max(startMs, nowMs) : startMs);
      const durationMs = Math.max(0, finishMs - startMs);
      spans.push({
        id: `tool:${t.id}`,
        runId: run.id,
        kind: "tool",
        category: t.name,
        label: t.name,
        status: t.status,
        startOffsetMs: Math.max(0, startMs - baseMs),
        durationMs,
        effect: t.effect ?? null,
        ...connectorUse(t),
        ...(t.childId && { childRunId: t.childId }),
        summary: summarizeToolParameters(t.parameters),
      });
    }

    for (const rc of reconnectRows) {
      const finishMs = rc.finishedMs ?? (terminal ? Math.max(rc.startedMs, endMs) : Math.max(rc.startedMs, nowMs));
      spans.push({
        id: `reconnect:${rc.stepId}`,
        runId: run.id,
        kind: "worker_reconnect",
        category: "worker_reconnect",
        label: "Worker reconnect",
        status: rc.finishedMs !== null ? "complete" : "running",
        startOffsetMs: Math.max(0, rc.startedMs - baseMs),
        durationMs: Math.max(0, finishMs - rc.startedMs),
        summary: "Worker reconnected during execution",
      });
    }

    for (const s of steeringRows) {
      const createdMs = parseTimeMs(s.createdAt) ?? baseMs;
      const receivedMs = parseTimeMs(s.receivedAt);
      const durationMs = receivedMs !== null ? Math.max(0, receivedMs - createdMs) : 0;
      const status = s.receivedAt ? "received" : s.offeredAt ? "offered" : "queued";
      spans.push({
        id: `steering:${s.id}`,
        runId: run.id,
        kind: "steering",
        category: "steering",
        label: "User steering",
        status,
        startOffsetMs: Math.max(0, createdMs - baseMs),
        durationMs,
        summary: redactSensitiveText(s.text, 160),
      });
    }

    for (const child of childRows) {
      const childStartMs = parseTimeMs(child.firstAt) ?? baseMs;
      const childTerminal = isTerminal(child.state);
      const childEndMs = childTerminal
        ? (parseTimeMs(child.lastAt) ?? childStartMs)
        : Math.max(childStartMs, nowMs);
      spans.push({
        id: `subagent:${child.id}`,
        runId: run.id,
        kind: "subagent",
        category: "subagent",
        label: child.botName ? `Subagent: ${child.botName}` : "Subagent",
        status: child.state,
        startOffsetMs: Math.max(0, childStartMs - baseMs),
        durationMs: Math.max(0, childEndMs - childStartMs),
        childRunId: child.id,
        summary: redactSensitiveText(child.input, 120),
      });
    }

    // A fast CLI can emit several phases within one millisecond.
    spans.sort((a, b) => a.startOffsetMs - b.startOffsetMs || (phases.length
      ? (order.get(a.id) ?? 0) - (order.get(b.id) ?? 0) : b.durationMs - a.durationMs));

    const maxSpanEnd = spans.reduce((max, s) => Math.max(max, s.startOffsetMs + s.durationMs), 0);
    const durationMs = Math.max(0, endMs - baseMs, maxSpanEnd);

    const activeStep = this.computeActiveStep(run.state, spans, toolRows.length, modelRows.length);

    return {
      runId: run.id,
      botId: run.botId,
      ...(run.botName ? { botName: run.botName } : {}),
      conversationId: run.conversationId,
      groupId: run.groupId,
      parentRunId: run.parentRunId,
      state: run.state,
      attempt,
      inputPreview: redactSensitiveText(run.input, 120),
      startedAt: firstRunning?.at ?? firstEvent?.at ?? (candidateStarts.length ? new Date(baseMs).toISOString() : null),
      finishedAt: terminalEvent?.at ?? null,
      durationMs,
      ttftMs,
      modelCalls: modelRows.length,
      toolCalls: toolRows.length,
      compactionCalls,
      steeringCount: steeringRows.length,
      subagentCount: childRows.length,
      tokens: { inputTokens, outputTokens, totalTokens: inputTokens + outputTokens },
      childRunIds: childRows.map((c) => c.id),
      activeStep,
      spans,
    };
  }

  private computeActiveStep(
    state: RunState,
    spans: TrajectorySpan[],
    toolCount: number,
    modelCalls: number,
  ): TrajectoryActiveStep | null {
    if (isTerminal(state)) return null;
    // Prefer the tool that is actually executing over calls still queued behind it.
    const toolSpans = [...spans].reverse().filter((s) => s.kind === "tool");
    const activeTool = toolSpans.find((s) => s.status === "executing")
      ?? toolSpans.find((s) => s.status === "pending" || s.status === "ready");
    const activeSubagent = [...spans].reverse().find((s) =>
      s.kind === "subagent" && !isTerminal(s.status as RunState)
    );
    const activeModel = [...spans].reverse().find((s) =>
      (s.kind === "model" || s.kind === "harness") && s.status === "running"
    );
    const chosen = activeTool ?? activeSubagent ?? activeModel ?? spans.at(-1);
    if (!chosen) return null;
    return {
      kind: chosen.kind,
      category: chosen.category,
      label: chosen.label,
      ...(chosen.connector && { connector: chosen.connector }),
      status: chosen.status,
      elapsedMs: chosen.durationMs,
      toolCount,
      modelCalls,
      summary: chosen.summary ?? null,
    };
  }

  private summarize(runs: TrajectoryRun[]): TrajectoryReport["summary"] {
    let totalDurationMs = 0;
    let measuredSpanMs = 0;
    let ttftSum = 0;
    let ttftCount = 0;
    let totalModelCalls = 0;
    let totalToolCalls = 0;
    let totalCompactions = 0;
    let totalSteering = 0;
    let totalSubagents = 0;
    let totalTokens = 0;
    let slowRuns = 0;
    let loopRuns = 0;

    const categoryMap = new Map<string, { category: string; kind: TrajectorySpanKind; count: number; durationMs: number }>();

    for (const run of runs) {
      totalDurationMs += run.durationMs;
      if (run.ttftMs !== null) {
        ttftSum += run.ttftMs;
        ttftCount++;
      }
      totalModelCalls += run.modelCalls;
      totalToolCalls += run.toolCalls;
      totalCompactions += run.compactionCalls;
      totalSteering += run.steeringCount;
      totalSubagents += run.subagentCount;
      totalTokens += run.tokens.totalTokens;
      if (run.durationMs > SLOW_RUN_MS) slowRuns++;
      if (run.toolCalls > LOOP_TOOL_THRESHOLD) loopRuns++;

      for (const span of run.spans) {
        if (span.kind === "steering") continue;
        measuredSpanMs += span.durationMs;
        const key = `${span.kind}:${span.category}`;
        const entry = categoryMap.get(key) ?? { category: span.category, kind: span.kind, count: 0, durationMs: 0 };
        entry.count++;
        entry.durationMs += span.durationMs;
        categoryMap.set(key, entry);
      }
    }

    const categories: TrajectoryCategorySummary[] = [...categoryMap.values()]
      .sort((a, b) => b.durationMs - a.durationMs || b.count - a.count)
      .map((entry) => ({
        ...entry,
        share: measuredSpanMs > 0 ? entry.durationMs / measuredSpanMs : 0,
      }));

    return {
      runCount: runs.length,
      totalDurationMs,
      measuredSpanMs,
      avgDurationMs: runs.length > 0 ? Math.round(totalDurationMs / runs.length) : 0,
      avgTtftMs: ttftCount > 0 ? Math.round(ttftSum / ttftCount) : null,
      totalModelCalls,
      totalToolCalls,
      totalCompactions,
      totalSteering,
      totalSubagents,
      totalTokens,
      slowRuns,
      loopRuns,
      categories,
    };
  }
}
