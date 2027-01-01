import { isDeepStrictEqual } from "node:util";
import { conversationCache } from "./conversation-cache.js";
import type { Run, UsageCounts, UsageDimension, UsageLimitStatus, UsageReport } from "@hyperbot/contracts";
import type { Principal } from "./access.js";
import type { ModelUsageLimit, ModelUsagePolicy, ModelUsageScope } from "@hyperbot/core";
import { AgentStateConflict } from "./agent-state.js";
import type { Sqlite } from "./database.js";

const counters = `
  COUNT(CASE WHEN denied = 0 THEN 1 END) AS calls,
  COUNT(CASE WHEN json_extract(usage, '$.status') = 'known' THEN 1 END) AS measuredCalls,
  COUNT(CASE WHEN json_extract(usage, '$.status') = 'unknown' THEN 1 END) AS unknownCalls,
  COUNT(CASE WHEN denied = 0 AND usage IS NULL THEN 1 END) AS unreportedCalls,
  COUNT(CASE WHEN denied = 1 THEN 1 END) AS deniedCalls,
  CASE WHEN COUNT(CASE WHEN denied = 0 THEN 1 END) = COUNT(json_extract(usage, '$.cached_input_tokens'))
    THEN COALESCE(SUM(json_extract(usage, '$.cached_input_tokens')), 0) END AS cachedInputTokens,
  COALESCE(SUM(json_extract(usage, '$.input_tokens')), 0) AS inputTokens,
  COALESCE(SUM(json_extract(usage, '$.output_tokens')), 0) AS outputTokens`;
// Join a short list of participant IDs to the indexed call records.
const participants = `JOIN (SELECT ? AS id, NULL AS attempt UNION ALL
  SELECT child_id, attempt FROM subagent_tasks WHERE root_id = ?) s ON s.id = c.run_id
  WHERE (? IS NULL OR COALESCE(s.attempt, c.attempt) = ?)`;
const dimensions = {
  source: `CASE WHEN root.trigger_source IS NOT NULL THEN 'routine'
    WHEN root.chat_group IS NOT NULL THEN 'group' WHEN root.origin_message_id IS NOT NULL THEN 'user' ELSE 'task' END`,
  routine: `root.trigger_source || ':' || COALESCE(
    (SELECT schedule_id FROM schedule_occurrences WHERE run_id = root.id),
    (SELECT webhook_id FROM webhook_deliveries WHERE run_id = root.id),
    (SELECT trigger_id FROM connector_trigger_deliveries WHERE run_id = root.id),
    'deleted:' || COALESCE(root.trigger_name, root.id))`,
  bot: "runs.bot_id",
  model: "c.model_id",
  purpose: "c.purpose",
  day: "date(c.started_at / 1000, 'unixepoch')",
} satisfies Record<UsageDimension, string>;
const positive = (value: number | undefined) => value === undefined || (Number.isSafeInteger(value) && value >= 0);

function capWindow(period: "day" | "week" | "month", now: number) {
  const time = new Date(now);
  const year = time.getUTCFullYear(), month = time.getUTCMonth();
  if (period === "month") return { start: Date.UTC(year, month, 1), end: Date.UTC(year, month + 1, 1) };
  const offset = period === "week" ? (time.getUTCDay() + 6) % 7 : 0;
  const start = Date.UTC(year, month, time.getUTCDate() - offset);
  return { start, end: start + (period === "week" ? 7 : 1) * 86_400_000 };
}

function emptyCounts(): UsageCounts {
  return { calls: 0, measuredCalls: 0, unknownCalls: 0, unreportedCalls: 0, deniedCalls: 0, cachedInputTokens: 0, inputTokens: 0, outputTokens: 0 };
}

function addCounts(target: UsageCounts, src: UsageCounts): void {
  target.calls += src.calls;
  target.measuredCalls += src.measuredCalls;
  target.unknownCalls += src.unknownCalls;
  target.unreportedCalls += src.unreportedCalls;
  target.deniedCalls += src.deniedCalls;
  target.cachedInputTokens = target.cachedInputTokens == null || src.cachedInputTokens == null
    ? null : target.cachedInputTokens + src.cachedInputTokens;
  target.inputTokens += src.inputTokens;
  target.outputTokens += src.outputTokens;
}

function compareKeys(a: string | null, b: string | null): number {
  return a === b ? 0 : a === null ? -1 : b === null ? 1 : a < b ? -1 : 1;
}

// Agent Core can surface a failed tool-free final call as an iteration limit.
// Preserve the underlying bounded reason for the owner on every read path.
function canShowModelFailure(run: Pick<Run, "state" | "error">): boolean {
  return run.state === "failed" && (run.error === "execution_failed" || run.error === "agent_iteration_limit");
}

function classifyModelFailure(call: { denied: number; status: string | null; reason: string | null } | undefined): Run["lastModelFailure"] | undefined {
  if (!call || call.denied || typeof call.reason !== "string") return undefined;
  if (call.reason === "output_truncated" && (call.status === "known" || call.status === "unknown")) return call.reason;
  if (call.status !== "unknown") return undefined;
  switch (call.reason) {
    case "model_http_401": case "model_http_402": case "model_http_403": case "model_http_429":
    case "model_context_overflow": case "model_timeout": case "model_transport": return call.reason;
    default: return /^model_http_5[0-9]{2}$/.test(call.reason) ? "model_http_5xx" : undefined;
  }
}

function validModelUsageLimit(limit: ModelUsageLimit): boolean {
  return !!limit && ["server", "bot", "model", "user"].includes(limit.scope) && ["attempt", "task", "day", "week", "month"].includes(limit.period)
    && (limit.calls !== undefined || limit.tokens !== undefined) && positive(limit.calls) && positive(limit.tokens);
}

export class ModelUsageStore {
  constructor(private db: Sqlite, private policy?: ModelUsagePolicy) {}

  withFailure(run: Run, principal?: Principal): Run {
    if (!principal || !canShowModelFailure(run)) return run;
    // Inspect the latest call first. An older rejection can precede a successful retry.
    const call = this.db.get<{ denied: number; status: string | null; reason: string | null }>(`
      SELECT c.denied,
        CASE WHEN json_valid(c.usage) THEN json_extract(c.usage, '$.status') END AS status,
        CASE WHEN json_valid(c.usage) THEN json_extract(c.usage, '$.reason') END AS reason
      FROM agent_model_calls c JOIN runs r ON r.id = c.run_id AND c.attempt = r.execution_attempt
      WHERE c.run_id = ? AND c.attempt = ? AND c.purpose = 'agent' AND r.owner_id = ? AND r.application_id IS ?
      ORDER BY c.rowid DESC LIMIT 1`, run.id, run.attempt ?? 0, principal.userId, principal.appId);
    const failure = classifyModelFailure(call);
    return failure ? { ...run, lastModelFailure: failure } : run;
  }

  withFailuresBatch(runs: readonly Pick<Run, "id" | "state" | "error" | "attempt">[], principal?: Principal): Map<string, NonNullable<Run["lastModelFailure"]>> {
    const result = new Map<string, NonNullable<Run["lastModelFailure"]>>();
    if (!principal) return result;
    const eligible = runs.filter(canShowModelFailure);
    if (!eligible.length) return result;
    const rows = this.db.all<{ runId: string; call: string | null }>(`
      SELECT r.id AS runId,
        (SELECT json_object(
          'denied', c.denied,
          'status', CASE WHEN json_valid(c.usage) THEN json_extract(c.usage, '$.status') END,
          'reason', CASE WHEN json_valid(c.usage) THEN json_extract(c.usage, '$.reason') END
        ) FROM agent_model_calls c
          WHERE c.run_id = r.id AND c.attempt = r.execution_attempt AND c.purpose = 'agent'
          ORDER BY c.rowid DESC LIMIT 1) AS call
      FROM json_each(?) j
      CROSS JOIN runs r ON r.id = json_extract(j.value, '$.id')
        AND r.execution_attempt = json_extract(j.value, '$.attempt')
        AND r.owner_id = ? AND r.application_id IS ?
    `, JSON.stringify(eligible.map(({ id, attempt }) => ({ id, attempt: attempt ?? 0 }))), principal.userId, principal.appId);
    for (const row of rows) {
      if (!row.call) continue;
      const failure = classifyModelFailure(JSON.parse(row.call) as { denied: number; status: string | null; reason: string | null });
      if (failure) result.set(row.runId, failure);
    }
    return result;
  }

  admit(scope: ModelUsageScope, executionId: string, callId: string, now = Date.now(),
        auxiliary: boolean | "room_routing" = false, hostAttemptLimit?: number, privateCheckpoint = false): boolean {
    const identity = [scope.runId, executionId, callId] as const;
    const prior = this.db.get<{ denied: number }>(
      "SELECT denied FROM agent_model_calls WHERE run_id = ? AND execution_id = ? AND call_id = ?", ...identity);
    if (prior) return prior.denied === 0;
    // Preserve the Agent Core safety bound for one execution.
    const calls = this.db.get<{ count: number }>(`SELECT count(*) AS count FROM agent_model_calls
      WHERE run_id = ? AND execution_id = ? AND purpose = ? AND denied = 0`, scope.runId, executionId, scope.purpose)!.count;
    const limits = this.policy?.limits(Object.freeze({ ...scope })) ?? [];
    if (!Array.isArray(limits) || limits.length > 32 || limits.some((limit) => !validModelUsageLimit(limit))) {
      throw new Error("Model usage policy returned invalid limits");
    }
    const configuredLimitReached = hostAttemptLimit !== undefined && this.exceeded(scope,
      { scope: "bot", period: "attempt", calls: hostAttemptLimit }, now, auxiliary);
    // A finite history scan can need more batches than an interactive step.
    // The host chooses this mode. Provider requests cannot opt themselves in.
    const batching = privateCheckpoint && scope.purpose === "context_compaction" && hostAttemptLimit === undefined;
    const ceiling = batching ? 32 : auxiliary === "room_routing" ? 10 : auxiliary ? 11 : 12;
    const denied = calls >= ceiling || configuredLimitReached
      || limits.some(limit => this.exceeded(scope, limit, now, auxiliary, batching));
    if (auxiliary && denied) return false;
    this.db.cached(`INSERT INTO agent_model_calls
      (run_id, execution_id, call_id, attempt, purpose, model_id, started_at, denied)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(...identity, scope.attempt, auxiliary === true ? "reply_opening" : scope.purpose, scope.modelId, now, Number(denied));
    return !denied;
  }

  private exceeded(scope: ModelUsageScope, limit: ModelUsageLimit, now: number, auxiliary: boolean | "room_routing", batching = false): boolean {
    if (auxiliary && limit.tokens !== undefined) return true;
    let counts: UsageCounts;
    if (limit.period === "attempt") {
      counts = this.db.get<UsageCounts>(`SELECT ${counters} FROM agent_model_calls WHERE run_id = ? AND attempt = ?`,
        scope.runId, scope.attempt)!;
    } else if (limit.period === "task") {
      const parent = this.db.get<{ root: string; attempt: number }>(
        "SELECT root_id AS root, attempt FROM subagent_tasks WHERE child_id = ?", scope.runId);
      const root = parent?.root ?? scope.runId;
      const attempt = parent?.attempt ?? scope.attempt;
      counts = this.db.get<UsageCounts>(`SELECT ${counters} FROM agent_model_calls c ${participants}
        AND (? = 0 OR c.model_id IS ?)`,
        root, root, attempt, attempt, Number(limit.scope === "model"), scope.modelId)!;
    } else {
      const { start, end } = capWindow(limit.period, now);
      counts = this.db.get<UsageCounts>(`SELECT ${counters} FROM agent_model_calls c JOIN runs r ON r.id = c.run_id
        WHERE c.started_at >= ? AND c.started_at < ? AND (? IS NULL OR r.bot_id = ?) AND (? = 0 OR c.model_id IS ?)
          AND (? = 0 OR r.owner_id = ?)`,
        start, end, limit.scope === "bot" ? scope.botId : null, scope.botId, Number(limit.scope === "model"), scope.modelId,
        Number(limit.scope === "user"), scope.userId)!;
    }
    // A group still needs native participation and an answer after routing.
    const reserveReply = auxiliary === "room_routing" ? 2 : Number(auxiliary || (batching && limit.period === "attempt"));
    return (limit.calls !== undefined && counts.calls + reserveReply >= limit.calls)
      || (limit.tokens !== undefined && counts.inputTokens + counts.outputTokens >= limit.tokens);
  }

  report(runId: string, executionId: string, callId: string, usage: Record<string, unknown>): null {
    if (typeof usage.cached_input_tokens === "number" && usage.cached_input_tokens > Number(usage.input_tokens)) {
      throw new AgentStateConflict();
    }
    const identity = [runId, executionId, callId] as const;
    const prior = this.db.get<{ usage: string | null }>(`SELECT usage FROM agent_model_calls
      WHERE run_id = ? AND execution_id = ? AND call_id = ? AND denied = 0`, ...identity);
    if (!prior || (prior.usage !== null && !isDeepStrictEqual(JSON.parse(prior.usage), usage))) throw new AgentStateConflict();
    if (prior.usage === null) this.db.cached(`UPDATE agent_model_calls SET usage = ?
      WHERE run_id = ? AND execution_id = ? AND call_id = ?`).run(JSON.stringify(usage), ...identity);
    if (prior.usage === null) this.db.cached(`INSERT OR IGNORE INTO step_timing
      SELECT run_id, 'model', execution_id || '/' || call_id, started_at, ? FROM agent_model_calls
      WHERE run_id = ? AND execution_id = ? AND call_id = ?`).run(Date.now(), ...identity);
    return null;
  }

  denied(runId: string, executionId: string): boolean {
    return !!this.db.get(`SELECT 1 FROM agent_model_calls WHERE run_id = ? AND execution_id = ? AND purpose = 'agent' AND denied = 1`,
      runId, executionId);
  }

  forRun(runId: string, attempt?: number): UsageReport {
    const sql = `FROM agent_model_calls c ${participants}`;
    const params = [runId, runId, attempt ?? null, attempt ?? null];
    const byModel = this.db.all<UsageReport["buckets"][number]>(`SELECT c.model_id AS key, ${counters}
      ${sql} GROUP BY c.model_id ORDER BY c.model_id`, ...params);
    const byRun = this.db.all<NonNullable<UsageReport["byRun"]>[number]>(`SELECT c.run_id AS runId, ${counters}
      ${sql} GROUP BY c.run_id ORDER BY c.run_id`, ...params);
    const tools = this.db.all<NonNullable<UsageReport["tools"]>[number]>(`SELECT c.run_id AS runId, c.name,
      COUNT(*) AS requests, COUNT(t.started_ms) AS started, COUNT(t.finished_ms) AS finished,
      COALESCE(SUM(MAX(0, t.finished_ms - t.started_ms)), 0) AS elapsedMs
      FROM tool_calls c LEFT JOIN step_timing t ON t.run_id = c.run_id AND t.kind = 'tool' AND t.step_id = c.id
      ${participants} GROUP BY c.run_id, c.name ORDER BY c.run_id, c.name`, ...params);
    return { ...this.summarize(sql, params, "purpose"), byModel, byRun, tools };
  }

  forOwner(userId: string, appId: string | null, from: number, to: number, botId: string | undefined,
           groupBy: UsageDimension | undefined, visibility: { where: string; bindings: (string | number | null)[] }, conversationId?: string, series?: "day"): UsageReport {
    const visible = `runs.owner_id = ? AND runs.application_id IS ? AND (? IS NULL OR runs.bot_id = ?)
      AND ${visibility.where}`;
    const bindings = [userId, appId, botId ?? null, botId ?? null, ...visibility.bindings];
    const attribute = groupBy === "source" || groupBy === "routine";
    const sql = `FROM agent_model_calls c JOIN runs ON runs.id = c.run_id
      ${conversationId || attribute ? "LEFT JOIN subagent_tasks st ON st.child_id = runs.id" : ""}
      ${attribute ? `LEFT JOIN (SELECT id, owner_id, application_id, group_id AS chat_group, origin_message_id,
          trigger_source, trigger_name FROM runs) root
        ON root.id = COALESCE(st.root_id, runs.parent_run_id, runs.id)
        AND root.owner_id = runs.owner_id AND root.application_id IS runs.application_id` : ""}
      WHERE c.started_at >= ? AND c.started_at < ? AND ${visible}`;
    const params = [from, to, ...bindings];
    const filtered = groupBy === "routine" ? sql + " AND root.trigger_source IS NOT NULL" : sql;
    if (!conversationId) return this.summarize(filtered, params, groupBy, series);
    // Verify both the billed run and its coordinator. Apply the date range to calls only.
    const scoped = filtered + ` AND COALESCE(st.root_id, runs.id) IN (
      SELECT runs.id FROM runs WHERE runs.conversation_id = ? AND ${visible})`;
    params.push(conversationId, ...bindings);
    return { ...this.summarize(scoped, params, groupBy, series), cache: conversationCache(this.db, scoped, params) };
  }

  currentLimits(userId: string, appId: string | null, botId: string | undefined,
                visibility: { where: string; bindings: (string | number | null)[] }): UsageLimitStatus[] | undefined {
    if (!this.policy?.describe) return;
    const now = Date.now();
    const result: UsageLimitStatus[] = [];
    // Shared caps are enforced globally. Report only the caller's visible contribution.
    const windows = new Map<string, UsageReport>();
    for (const limit of this.policy.describe({ userId, appId, botId })) {
      const { period, scope, modelId, automatedOnly, calls, tokens } = limit;
      if (period === "attempt" || period === "task" || !validModelUsageLimit(limit)) continue;
      if ((scope === "bot" && !botId) || (scope === "model" && !modelId)) continue;
      const { start, end } = capWindow(period, now);
      const key = `${period}:${scope === "bot"}`;
      let report = windows.get(key);
      if (!report) {
        const sql = `FROM agent_model_calls c JOIN runs ON runs.id = c.run_id
          WHERE c.started_at >= ? AND c.started_at < ? AND runs.owner_id = ? AND runs.application_id IS ?
          AND (? IS NULL OR runs.bot_id = ?) AND ${visibility.where}`;
        const bot = scope === "bot" ? botId! : null;
        report = this.summarize(sql, [start, end, userId, appId, bot, bot, ...visibility.bindings], "model");
        windows.set(key, report);
      }
      const usage = scope === "model" ? report.buckets.find(b => b.key === modelId) : report.totals;
      result.push({ scope, period, ...(scope === "bot" && { botId }), ...(scope === "model" && { modelId }),
        ...(automatedOnly === true && { automatedOnly }), ...(calls !== undefined && { calls }),
        ...(tokens !== undefined && { tokens }), usedCalls: usage?.calls ?? 0,
        usedTokens: usage ? usage.inputTokens + usage.outputTokens : 0,
        windowStart: new Date(start).toISOString(), resetsAt: new Date(end).toISOString() });
    }
    return result;
  }

  private summarize(sql: string, params: (string | number | null)[], groupBy?: UsageDimension, series?: "day"): UsageReport {
    if (series) {
      const daily = this.db.all<NonNullable<UsageReport["series"]>[number]>(
        `SELECT ${dimensions.day} AS day, ${groupBy ? dimensions[groupBy] : "NULL"} AS key, ${counters}
         ${sql} GROUP BY day, key ORDER BY day, key`, ...params);
      const totals = emptyCounts();
      const byKey = groupBy ? new Map<string | null, UsageReport["buckets"][number]>() : undefined;
      for (const row of daily) {
        addCounts(totals, row);
        if (byKey) {
          let bucket = byKey.get(row.key);
          if (!bucket) { bucket = { key: row.key, ...emptyCounts() }; byKey.set(row.key, bucket); }
          addCounts(bucket, row);
        }
      }
      const buckets = byKey ? [...byKey.values()].sort((a, b) => compareKeys(a.key, b.key)) : [];
      return { totals, buckets, series: daily };
    }
    if (groupBy) {
      const buckets = this.db.all<UsageReport["buckets"][number]>(`SELECT ${dimensions[groupBy]} AS key, ${counters}
        ${sql} GROUP BY key ORDER BY key`, ...params);
      const totals = emptyCounts();
      for (const bucket of buckets) addCounts(totals, bucket);
      return { totals, buckets };
    }
    const totals = this.db.get<UsageCounts>(`SELECT ${counters} ${sql}`, ...params)!;
    return { totals, buckets: [] };
  }
}
