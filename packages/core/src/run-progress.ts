import type { RunProgressKind, RunState } from "@hyperbot/contracts";
import type { ToolCallFingerprint } from "./run-continuation.js";

export const runProgressBinding = "hyperbot:run-progress:v1";
export const defaultProgressCheckinMs = 90_000;
export const defaultProgressThrottleMs = 0;
export const defaultMaxProgressUpdates = 24;
export const maxProgressTextLength = 280;

export interface ProgressPolicy {
  checkinIntervalMs?: number;
  minIntervalMs?: number;
  maxUpdates?: number;
}

export interface StoredProgressEntry {
  sequence: number;
  kind: RunProgressKind;
  text: string;
  dedupeKey: string;
  at: string;
}

export type ProgressRejectReason =
  | "terminal"
  | "waiting_user"
  | "empty"
  | "cap_reached"
  | "duplicate"
  | "throttled";

export type ProgressDecision =
  | { accept: true; text: string; dedupeKey: string; replaceSequence?: number; evictSequence?: number }
  | { accept: false; reason: ProgressRejectReason };

export type ProgressLocale = "zh" | "en";

const terminalStates = new Set<RunState>(["succeeded", "failed", "interrupted", "cancelled"]);
const checkinStates = new Set<RunState>(["running", "waiting_child", "waiting_computer"]);
const criticalKinds = new Set<RunProgressKind>(["blocker", "plan_change"]);

const secretPatterns: readonly [RegExp, string][] = [
  [/\b(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}\b/giu, "$1[REDACTED]"],
  [/\b(?:sk-[A-Za-z0-9_-]{12,}|gh[po]_[A-Za-z0-9]{12,}|github_pat_[A-Za-z0-9_]{12,}|xox[baprs]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{20,})\b/gu, "[REDACTED]"],
  [/\b((?:api[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|token|secret|password|passwd|authorization|cookie)\s*[:=]\s*)(?:"[^"]+"|'[^']+'|[^\s,;]{6,})/giu, "$1[REDACTED]"],
  [/(https?:\/\/)[^/\s:@]+:[^/\s@]+@/giu, "$1[REDACTED]@"],
];

export function detectProgressLocale(text?: string | null): ProgressLocale {
  return text && /[\u4e00-\u9fff]/u.test(text) ? "zh" : "en";
}

export function friendlyToolActivity(tool: string, locale: ProgressLocale = "en"): string {
  const zh: Record<string, string> = {
    web_search: "搜索网页",
    fetch_webpage: "读取网页内容",
    save_text_artifact: "保存文件",
    local_bash: "运行命令",
    sandbox_bash: "运行命令",
    computer_shell: "运行命令",
    local_apply_patch: "编辑工作区文件",
    export_local_file: "导出文件",
    read_artifact: "读取附件",
    read_hyperbot_artifact: "读取附件",
    ask_user: "等待确认",
    read_tool_result: "读取更多结果",
    delegate: "协调子任务",
  };
  const en: Record<string, string> = {
    web_search: "searching the web",
    fetch_webpage: "reading a webpage",
    save_text_artifact: "saving a file",
    local_bash: "running a command",
    sandbox_bash: "running a command",
    computer_shell: "running a command",
    local_apply_patch: "editing workspace files",
    export_local_file: "exporting a file",
    read_artifact: "reading attached files",
    read_hyperbot_artifact: "reading attached files",
    ask_user: "asking for clarification",
    read_tool_result: "reading more results",
    delegate: "coordinating a teammate",
  };
  if (locale === "zh") return zh[tool] ?? "处理下一步";
  return en[tool] ?? "working on the next step";
}

export function redactProgressText(input: string): string {
  let text = input.replace(/[\u0000-\u001f\u007f]+/gu, " ").replace(/\s+/gu, " ").trim();
  for (const [pattern, replacement] of secretPatterns) text = text.replace(pattern, replacement);
  if (text.length > maxProgressTextLength) {
    text = text.slice(0, maxProgressTextLength - 1).trimEnd().toWellFormed() + "…";
  }
  return text.toWellFormed();
}

export function normalizeProgressDedupeKey(kind: RunProgressKind, text: string, explicitKey?: string): string {
  const raw = explicitKey?.trim();
  if (raw) return raw.slice(0, 120).toWellFormed();
  const normalized = text.toLowerCase().replace(/[^a-z0-9\u4e00-\u9fff]+/gu, " ").trim();
  return `${kind}:${normalized.slice(0, 100)}`;
}

export function evaluateProgressUpdate(
  existing: readonly StoredProgressEntry[],
  candidate: { kind: RunProgressKind; text: string; dedupeKey?: string; atMs: number },
  runState: RunState,
  policy: ProgressPolicy = {},
): ProgressDecision {
  if (terminalStates.has(runState)) return { accept: false, reason: "terminal" };
  if (runState === "waiting_user") return { accept: false, reason: "waiting_user" };
  const text = redactProgressText(candidate.text);
  if (!text) return { accept: false, reason: "empty" };
  const dedupeKey = normalizeProgressDedupeKey(candidate.kind, text, candidate.dedupeKey);
  if (existing.some((entry) => entry.dedupeKey === dedupeKey)) {
    return { accept: false, reason: "duplicate" };
  }
  const isCritical = criticalKinds.has(candidate.kind);
  const maxUpdates = policy.maxUpdates ?? defaultMaxProgressUpdates;

  if (maxUpdates <= 0) return { accept: false, reason: "cap_reached" };
  if (!isCritical && candidate.kind !== "checkin") {
    const minIntervalMs = policy.minIntervalMs ?? defaultProgressThrottleMs;
    const lastNonCritical = [...existing].reverse().find((entry) => !criticalKinds.has(entry.kind) && entry.kind !== "checkin");
    if (lastNonCritical && minIntervalMs > 0) {
      const lastMs = Date.parse(lastNonCritical.at);
      if (Number.isFinite(lastMs) && candidate.atMs - lastMs < minIntervalMs) {
        return { accept: true, text, dedupeKey, replaceSequence: lastNonCritical.sequence };
      }
    }
  }

  const checkins = existing.filter((entry) => entry.kind === "checkin");
  if (candidate.kind === "checkin" && checkins.length >= 2) {
    return { accept: true, text, dedupeKey, evictSequence: checkins[0]!.sequence };
  }
  if (existing.length >= maxUpdates) {
    // Rotate old check-ins first, preserving blockers and plan changes.
    const victim = checkins[0]
      ?? existing.find((entry) => !criticalKinds.has(entry.kind))
      ?? (isCritical ? existing[0] : undefined);
    if (!victim) return { accept: false, reason: "cap_reached" };
    return { accept: true, text, dedupeKey, evictSequence: victim.sequence };
  }

  return { accept: true, text, dedupeKey };
}

function prefersFinalOnly(prompt: string) {
  return /只(?:需)?(?:输出|回复|返回)|不要(?:汇报|报告)|无需(?:汇报|报告)|(?:answer|result) only|no (?:updates|commentary)|only (?:return|output|reply)/iu.test(prompt);
}

// Use only trusted receipt fields. Never include the provider message, query
// or a source excerpt in an automatic user-visible update.
export function searchAccessBlocker(prompt: string, content: string): string | undefined {
  if (prefersFinalOnly(prompt)) return;
  let receipt;
  try { receipt = JSON.parse(content); } catch { return; }
  if (receipt?.status !== "unavailable" || ![401, 402, 403].includes(receipt.httpStatus)
      || !Array.isArray(receipt.untrustedSources) || receipt.untrustedSources.length) return;
  return detectProgressLocale(prompt) === "zh"
    ? `搜索服务拒绝了请求（HTTP ${receipt.httpStatus}）。我会检查现有资料，并注明还无法核实的内容。`
    : `The search service rejected the request (HTTP ${receipt.httpStatus}). I'll check the available evidence and flag any gaps.`;
}

// Count reads and action receipts separately. A successful dispatch can
// still return a task error, so never claim the underlying action succeeded.
export function firstReadCheckin(
  recent: readonly ToolCallFingerprint[], batchSize: number, prompt: string, policy: ProgressPolicy = {},
): string | undefined {
  if (recent.length < 4 || (policy.checkinIntervalMs ?? defaultProgressCheckinMs) <= 0) return;
  if (prefersFinalOnly(prompt)) return;
  const reads = new Set<string>(), actions = new Set<string>();
  for (const [index, call] of recent.entries()) {
    if (index === recent.length - batchSize && Math.max(reads.size, actions.size) >= 4) return;
    if (call.name === "report_progress") return;
    if (call.ok && call.read !== undefined) (call.read ? reads : actions).add(call.name + ":" + call.argsHash);
  }
  const zh = detectProgressLocale(prompt) === "zh";
  if (reads.size < 4) {
    if (actions.size < 4) return;
    return zh ? "已收到多个步骤的执行结果，正在核对。" : "Several steps have returned results. I'm checking them now.";
  }
  if (batchSize > recent.length) {
    return zh ? "已完成多次读取，正在继续处理。" : "Several reads have finished. I'm continuing with the task.";
  }
  return zh
    ? `已完成 ${reads.size} 次读取，正在继续处理。`
    : `Finished ${reads.size} reads. I'm continuing with the task.`;
}

export function isCheckinDue(input: {
  state: RunState;
  startedAtMs: number;
  lastVisibleUpdateAtMs: number | null;
  nowMs: number;
  existingCount: number;
  userPrompt?: string;
  policy?: ProgressPolicy;
}): boolean {
  if (!checkinStates.has(input.state) || prefersFinalOnly(input.userPrompt ?? "")) return false;
  const maxUpdates = input.policy?.maxUpdates ?? defaultMaxProgressUpdates;
  if (maxUpdates <= 0) return false;
  const intervalMs = input.policy?.checkinIntervalMs ?? defaultProgressCheckinMs;
  if (intervalMs <= 0) return false;
  const anchor = Math.max(input.startedAtMs, input.lastVisibleUpdateAtMs ?? 0);
  return Number.isFinite(anchor) && input.nowMs - anchor >= intervalMs;
}

export function formatCheckinText(input: {
  elapsedMs: number;
  state: RunState;
  activeTool?: string | null;
  activeChildren?: number;
  returnedSteps?: number;
  lastMilestone?: string | null;
  userPrompt?: string | null;
}): string {
  const locale = detectProgressLocale(input.userPrompt ?? input.lastMilestone);
  const milestone = input.lastMilestone ? redactProgressText(input.lastMilestone).slice(0, 120) : "";
  // While the model is silent, report only observable activity. A tool
  // returning data does not establish that its requested change succeeded.
  if (!milestone && !input.activeTool && input.state === "running" && input.returnedSteps) {
    const count = input.returnedSteps;
    return locale === "zh"
      ? `已收到 ${count} 个步骤的返回结果，任务仍在进行中。`
      : `${count} ${count === 1 ? "step has" : "steps have"} returned results. I'm still working on the task.`;
  }
  if (locale === "zh") {
    const stage = input.state === "waiting_child"
      ? "正在汇总子任务结果"
      : input.state === "waiting_computer"
        ? "正在等待环境响应"
        : input.activeTool
          ? `正在${friendlyToolActivity(input.activeTool, "zh")}`
          : "";
    const base = stage ? `还在处理中，${stage}，完成后马上发你。` : "还在处理中，完成后马上发你。";
    return redactProgressText(milestone ? `${base}最近进展：${milestone}` : base);
  }
  const stage = input.state === "waiting_child"
    ? "finishing a helper step"
    : input.state === "waiting_computer"
      ? "waiting for the environment"
      : input.activeTool
        ? friendlyToolActivity(input.activeTool, "en")
        : "";
  const base = stage ? `Still working on this (${stage}), will share once ready.` : "Still working on this, will share once ready.";
  return redactProgressText(milestone ? `${base} Latest: ${milestone}` : base);
}

export type ActiveFollowUpIntent = "cancel" | "status";

const cancelPhrasesZh = new Set([
  "停", "停下", "停一下", "停止", "暂停", "取消", "算了", "别做了", "不用做了", "不要做了",
  "不用继续了", "别继续了", "先停", "先停下", "先别做了", "不用了", "停止任务", "取消任务", "停掉",
]);

const cancelPhrasesEn = new Set([
  "stop", "cancel", "abort", "halt", "nevermind", "never mind",
  "stop it", "stop this", "cancel it", "cancel this", "stop now", "cancel now", "forget it",
]);

const statusPhrasesZh = new Set([
  "进展怎么样", "进度怎么样", "进度如何", "进展如何", "好了吗", "做好了吗", "搞定了吗",
  "完成没", "完成了吗", "到哪一步了", "到哪了", "现在到哪了", "现在怎么样了", "还在做吗",
  "还要多久", "有进展吗", "什么进度", "什么进展", "状态怎么样", "怎么样了", "做完了吗", "完事了吗",
]);

const statusPhrasesEn = new Set([
  "status", "progress", "update", "any update", "any updates", "how is it going", "how's it going",
  "are you done", "done yet", "almost done", "what's the status", "whats the status",
  "where are we", "what step are we on", "still working", "how far along", "any progress",
]);

export function classifyActiveFollowUp(input: string): ActiveFollowUpIntent | null {
  const trimmed = input.trim();
  if (!trimmed || trimmed.length > 48 || trimmed.includes("\n")) return null;
  const cleaned = trimmed
    .replace(/^[\s,，。！？.!?~～、]+|[\s,，。！？.!?~～、]+$/gu, "")
    .replace(/\s+/gu, " ");
  if (!cleaned) return null;

  const lower = cleaned.toLowerCase();
  const enTrimmed = lower.replace(/^(?:please\s+|pls\s+|hey\s+|um\s+)/u, "").replace(/(?:\s+please|\s+pls)$/u, "").trim();
  if (cancelPhrasesEn.has(enTrimmed)) return "cancel";
  if (statusPhrasesEn.has(enTrimmed)) return "status";

  const zhTrimmed = cleaned
    .replace(/^(?:请问|麻烦|帮我|请|现在|目前|这个|那个|喂|嗨|哈喽)+/u, "")
    .replace(/(?:吧|呀|啊|呢|哈|啦|哦|呗)+$/u, "")
    .trim();
  if (cancelPhrasesZh.has(cleaned) || cancelPhrasesZh.has(zhTrimmed)) return "cancel";
  if (statusPhrasesZh.has(cleaned) || statusPhrasesZh.has(zhTrimmed)) return "status";
  return null;
}

export function formatInstantStatusReply(input: {
  state: RunState;
  activeTool?: string | null;
  progressUpdates?: readonly { text: string; kind?: RunProgressKind }[];
  outputPreview?: string | null;
  userPrompt?: string | null;
  queryText?: string | null;
}): string {
  const locale = detectProgressLocale(input.queryText ?? input.userPrompt);
  if (input.state === "queued") {
    return locale === "zh" ? "已经收到了，马上开始处理。" : "Got it — starting on this right away.";
  }
  if (input.state === "waiting_user") {
    return locale === "zh"
      ? "这边在等你确认一下上面的问题，回复后我马上继续。"
      : "I'm waiting on your reply to the question above — I'll continue as soon as you answer.";
  }
  const latestUpdate = input.progressUpdates?.findLast((u) => u.kind !== "checkin")?.text.trim();
  const latest = latestUpdate ? redactProgressText(latestUpdate).slice(0, 140).replace(/[.。]+$/u, "") : "";
  if (locale === "zh") {
    if (latest) return redactProgressText(`还在处理中，最新进展：${latest}。完成后马上发你。`);
    const stage = input.state === "waiting_child"
      ? "正在汇总子任务结果"
      : input.state === "waiting_computer"
        ? "正在等待环境响应"
        : input.activeTool
          ? `正在${friendlyToolActivity(input.activeTool, "zh")}`
          : "";
    return redactProgressText(stage ? `还在处理中，${stage}，完成后马上发你。` : "还在处理中，完成后马上发你。");
  }
  if (latest) return redactProgressText(`Still working on this — latest: ${latest}. I'll share the result once ready.`);
  const stage = input.state === "waiting_child"
    ? "finishing a helper step"
    : input.state === "waiting_computer"
      ? "waiting for the environment"
      : input.activeTool
        ? friendlyToolActivity(input.activeTool, "en")
        : "";
  return redactProgressText(stage
    ? `Still working on this (${stage}) — I'll share the result once ready.`
    : "Still working on this — I'll share the result once ready.");
}

export function formatCancelConfirmation(queryText?: string | null): string {
  return detectProgressLocale(queryText) === "zh"
    ? "好的，已经停下来了。有需要随时告诉我。"
    : "Got it — stopped. Let me know whenever you want to pick this back up.";
}
