import type {
  TrajectoryActiveStep,
  TrajectoryReport,
  TrajectoryRun,
  TrajectorySpan,
} from "@hyperbot/contracts";
import { connectorTitle } from "@hyperbot/local-app/actions";
import { api, controls, h, labels, segment } from "@hyperbot/local-app/view";

export type TrajectoryFilterId = "slow" | "loops" | "compaction" | "steering" | "subagents";

const FILTERS: { id: TrajectoryFilterId; label: string; test: (run: TrajectoryRun) => boolean }[] = [
  { id: "slow", label: "Slow (>10s)", test: (run) => run.durationMs > 10_000 },
  { id: "loops", label: "Loops (>6 tools)", test: (run) => run.toolCalls > 6 },
  { id: "compaction", label: "Compaction", test: (run) => run.compactionCalls > 0 },
  { id: "steering", label: "Steering", test: (run) => run.steeringCount > 0 },
  { id: "subagents", label: "Runs with subagents", test: (run) => run.subagentCount > 0 || run.parentRunId !== null },
];

const numFmt = new Intl.NumberFormat("en-US");

// ttftMs is measured from the run starting until its first visible reply, so it includes
// model turns, tool calls and waits for the user; it is not the model's time to first token.
const FIRST_OUTPUT_HINT = "Time from the run starting until its first visible reply, including model turns, tool calls and waits for you. Not the model's time to first token.";

export function formatDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return "0ms";
  if (ms < 1_000) return `${Math.round(ms)}ms`;
  if (ms < 60_000) return `${(ms / 1_000).toFixed(ms < 10_000 ? 2 : 1)}s`;
  const mins = Math.floor(ms / 60_000);
  const secs = ((ms % 60_000) / 1_000).toFixed(1);
  return `${mins}m ${secs}s`;
}

function toolLabel(name: string) {
  if (name === "ask_user") return "Ask for clarification";
  if (name === "read_tool_result") return "Read more results";
  return name.replace(/^mcp_/, "").replace(/_+/g, " ").trim();
}

export function formatActiveStepBadge(step?: TrajectoryActiveStep): string {
  if (step?.kind === "harness") return step.label + "…";
  if (step?.kind === "model" && step.status === "running")
    return step.category === "context_compaction" ? "Summarizing context…" : "Thinking…";
  if (step?.kind === "tool" && !["executing", "ready", "pending"].includes(step.status)) return "Working…";
  if (step?.connector) return connectorTitle(step.connector);
  switch (step?.category) {
    case "web_search": return "Searching the web…";
    case "fetch_webpage": return "Reading a page…";
    case "save_text_artifact": return "Saving a file…";
    case "local_bash": return "Running a command…";
    case "local_apply_patch": return "Editing workspace files…";
    case "export_local_file": return "Exporting a file…";
    default: return step?.kind === "tool" ? "Using " + toolLabel(step.category) + "…" : "Working…";
  }
}

export function stepStats(run?: TrajectoryRun) {
  if (!run) return "";
  const tools = run.toolCalls;
  return [formatDuration(run.durationMs), ...(tools ? [tools + (tools === 1 ? " tool" : " tools")] : [])].join(" · ");
}

// Inline activity stays metadata-only. The full waterfall is an explicit opt-in.
export function stepList(run: TrajectoryRun) {
  if (!run.spans.length) return run.state === "running" ? "Waiting for the first step…" : "No recorded steps.";
  return `<ol>${run.spans.map(span => {
    const live = ["running", "executing", "pending", "ready"].includes(span.status);
    const ok = ["complete", "succeeded", "received"].includes(span.status);
    const label = span.category === "ask_user" && ok ? "Answer received"
      : span.kind === "tool" ? toolLabel(span.category) : span.label;
    const status = span.status === "pending" ? (span.effect === "user_input" ? "Awaiting answer" : "Awaiting approval")
      : span.status === "ready" ? "Queued" : span.status;
    return `<li data-step-state="${live ? "live" : ok ? "done" : "other"}">
      <span>${h(label)}${span.connector ? `<small class="step-source">${h(connectorTitle(span.connector))}</small>` : ""}</span><span class="${ok || live && span.status !== "pending" ? "sr-only" : "muted"}">${h(status)}</span>
      <time>${span.durationMs || span.kind !== "tool" ? h(formatDuration(span.durationMs)) : ""}</time></li>`;
  }).join("")}</ol>`;
}

export function formatActiveStepMeta(step: TrajectoryActiveStep): string {
  const name = step.kind === "tool" ? step.category : step.label;
  const parts = [`${name} (${formatDuration(step.elapsedMs)})`];
  if (step.connector) parts.push(connectorTitle(step.connector));
  if (step.modelCalls > 0) parts.push(`${step.modelCalls} model`);
  if (step.toolCount > 0) parts.push(`${step.toolCount} ${step.toolCount === 1 ? "tool" : "tools"}`);
  if (step.summary) parts.push(step.summary.length > 64 ? step.summary.slice(0, 63).trimEnd() + "…" : step.summary);
  return parts.join(" · ");
}

function spanTone(span: Pick<TrajectorySpan, "kind" | "category">): string {
  if (span.kind === "model" && span.category === "context_compaction") return "compaction";
  if (span.kind === "model" && span.category === "reply_opening") return "opening";
  return span.kind;
}

function runFlags(run: TrajectoryRun): string[] {
  const flags: string[] = [];
  if (run.durationMs > 10_000) flags.push("Slow");
  if (run.toolCalls > 6) flags.push("Loop");
  if (run.compactionCalls > 0) flags.push("Compaction");
  if (run.steeringCount > 0) flags.push("Steering");
  if (run.subagentCount > 0 || run.parentRunId !== null) flags.push("Subagent");
  return flags;
}

function renderInspector(span: TrajectorySpan | undefined): string {
  if (!span) {
    return `<div class="trajectory-inspector empty-inspector"><p class="muted">Click any span in the waterfall to inspect its timing, status, tokens, and redacted summary.</p></div>`;
  }
  const tokenText = span.tokens
    ? span.tokens.status === "known"
      ? `${numFmt.format(span.tokens.inputTokens ?? 0)} in / ${numFmt.format(span.tokens.outputTokens ?? 0)} out (${numFmt.format(span.tokens.totalTokens ?? 0)} total)`
      : span.tokens.status
    : null;
  return `<div class="trajectory-inspector" data-inspected-span="${h(span.id)}">
    <div class="inspector-head">
      <strong>${h(span.label)}</strong>
      <span class="wf-pill" data-tone="${h(spanTone(span))}">${h(span.category)}</span>
      <span class="muted">${h(span.status)}</span>
    </div>
    <dl class="inspector-grid">
      <div><dt>Kind</dt><dd>${h(span.kind)}</dd></div>
      <div><dt>Start offset</dt><dd>+${h(formatDuration(span.startOffsetMs))}</dd></div>
      <div><dt>Duration</dt><dd>${h(formatDuration(span.durationMs))}</dd></div>
      ${span.modelId ? `<div><dt>Model</dt><dd>${h(span.modelId)}</dd></div>` : ""}
      ${tokenText ? `<div><dt>Tokens</dt><dd>${h(tokenText)}</dd></div>` : ""}
      ${span.effect ? `<div><dt>Effect</dt><dd>${h(span.effect)}</dd></div>` : ""}
      ${span.childRunId ? `<div><dt>Child run</dt><dd><code>${h(span.childRunId)}</code></dd></div>` : ""}
    </dl>
    ${span.connector ? `<p class="step-source">${h(connectorTitle(span.connector))}</p>` : ""}
    ${span.summary ? `<div class="inspector-summary"><span class="muted">Summary (redacted)</span><pre>${h(span.summary)}</pre></div>` : ""}
  </div>`;
}

function renderWaterfall(run: TrajectoryRun, selectedSpanId: string | null): string {
  const totalMs = Math.max(run.durationMs, 1);
  if (!run.spans.length) {
    return `<p class="muted">No spans recorded for this run yet.</p>`;
  }
  const selectedSpan = run.spans.find((s) => s.id === selectedSpanId) ?? run.spans[0];
  return `<div class="trajectory-waterfall" data-run-id="${h(run.runId)}">
    <div class="wf-axis">
      <span>0ms</span>
      <span>${h(formatDuration(totalMs / 2))}</span>
      <span>${h(formatDuration(totalMs))}</span>
    </div>
    <div class="wf-rows" role="listbox" aria-label="Run spans">
      ${run.spans.map((span) => {
        const leftPct = Math.min(98, Math.max(0, (span.startOffsetMs / totalMs) * 100));
        const rawWidthPct = (span.durationMs / totalMs) * 100;
        const widthPct = Math.min(100 - leftPct, Math.max(span.kind === "steering" ? 1.5 : 2, rawWidthPct));
        const selected = selectedSpan?.id === span.id;
        return `<button type="button" class="wf-row${selected ? " selected" : ""}" role="option"
          aria-selected="${selected ? "true" : "false"}" data-span-id="${h(span.id)}">
          <span class="wf-label" title="${h(span.label)}">
            <span class="wf-dot" data-tone="${h(spanTone(span))}"></span>
            <span class="wf-name">${h(span.label)}</span>
          </span>
          <span class="wf-track">
            <span class="wf-bar" data-tone="${h(spanTone(span))}" data-left="${leftPct.toFixed(2)}" data-width="${widthPct.toFixed(2)}"></span>
          </span>
          <span class="wf-dur">${h(formatDuration(span.durationMs))}</span>
        </button>`;
      }).join("")}
    </div>
  </div>`;
}

export async function showTrajectory(options: {
  conversationId?: string;
  groupId?: string;
  focusRunId?: string;
  botNameOf?: (id: string) => string;
} = {}) {
  const hasScopedThread = Boolean(options.conversationId || options.groupId);
  let scope: "thread" | "all" = hasScopedThread ? "thread" : "all";
  const activeFilters = new Set<TrajectoryFilterId>();
  let selectedRunId: string | null = options.focusRunId ?? null;
  let selectedSpanId: string | null = null;
  let report: TrajectoryReport = {
    summary: {
      runCount: 0, totalDurationMs: 0, measuredSpanMs: 0, avgDurationMs: 0, avgTtftMs: null,
      totalModelCalls: 0, totalToolCalls: 0, totalCompactions: 0, totalSteering: 0,
      totalSubagents: 0, totalTokens: 0, slowRuns: 0, loopRuns: 0, categories: [],
    },
    runs: [],
  };

  const dialog = controls("Trajectory", '<div class="sheet-body trajectory-body"><p class="muted">Loading run trajectory…</p></div>');
  dialog.classList.add("trajectory-sheet");
  dialog.addEventListener("close", () => dialog.classList.remove("trajectory-sheet"), { once: true });

  async function load() {
    const query = new URLSearchParams({ limit: "50" });
    if (scope === "thread") {
      if (options.conversationId) query.set("conversationId", options.conversationId);
      else if (options.groupId) query.set("groupId", options.groupId);
    }
    report = await api<TrajectoryReport>(`/api/trajectory?${query}`);
    if (options.focusRunId && !report.runs.some((r) => r.runId === options.focusRunId)) {
      const focused = await api<TrajectoryRun>(`/api/runs/${segment(options.focusRunId)}/trajectory`).catch(() => undefined);
      if (focused) {
        report = { ...report, runs: [focused, ...report.runs] };
      }
    }
    if (!selectedRunId || !report.runs.some((r) => r.runId === selectedRunId)) {
      selectedRunId = report.runs[0]?.runId ?? null;
      selectedSpanId = null;
    }
    render();
  }

  function render() {
    const body = dialog.querySelector<HTMLElement>(".trajectory-body");
    if (!body) return;
    const { summary, runs } = report;
    const filteredRuns = runs.filter((run) =>
      [...activeFilters].every((id) => FILTERS.find((f) => f.id === id)?.test(run) ?? true)
    );
    const activeRun = filteredRuns.find((r) => r.runId === selectedRunId) ?? filteredRuns[0] ?? null;
    if (activeRun && activeRun.runId !== selectedRunId) {
      selectedRunId = activeRun.runId;
      selectedSpanId = activeRun.spans[0]?.id ?? null;
    }

    body.innerHTML = `
      <div class="trajectory-toolbar">
        ${hasScopedThread ? `<div class="trajectory-scope" role="group" aria-label="Trajectory scope">
          <button type="button" data-traj-scope="thread" aria-pressed="${scope === "thread"}">Current thread</button>
          <button type="button" data-traj-scope="all" aria-pressed="${scope === "all"}">All runs</button>
        </div>` : '<span class="muted">Recent runs</span>'}
        <button type="button" data-traj-refresh>Refresh</button>
      </div>

      <dl class="trajectory-kpis" aria-label="Trajectory summary">
        <div><dt>Runs</dt><dd>${h(numFmt.format(summary.runCount))}</dd></div>
        <div><dt>Total time</dt><dd>${h(formatDuration(summary.totalDurationMs))}</dd></div>
        <div title="${h(FIRST_OUTPUT_HINT)}"><dt>Avg first output</dt><dd>${h(summary.avgTtftMs !== null ? formatDuration(summary.avgTtftMs) : "—")}</dd></div>
        <div><dt>Model calls</dt><dd>${h(numFmt.format(summary.totalModelCalls))}</dd></div>
        <div><dt>Tool calls</dt><dd>${h(numFmt.format(summary.totalToolCalls))}</dd></div>
        <div><dt>Tokens</dt><dd>${h(numFmt.format(summary.totalTokens))}</dd></div>
      </dl>

      ${summary.categories.length ? `<section class="trajectory-section" aria-label="Cumulative step time by category">
        <h3>Cumulative step time by category</h3>
        <small class="muted">Parallel steps and waits overlap. Percentages use total step time.</small>
        <div class="trajectory-categories">
          ${summary.categories.slice(0, 8).map((cat) => {
            const pct = Math.max(0, Math.min(100, cat.share * 100));
            return `<div class="cat-row">
              <span class="cat-name"><span class="wf-dot" data-tone="${h(spanTone(cat))}"></span>${h(cat.category)}</span>
              <span class="cat-track"><span class="cat-fill" data-tone="${h(spanTone(cat))}" data-width="${Math.max(pct, 1).toFixed(1)}"></span></span>
              <span class="cat-meta">${h(formatDuration(cat.durationMs))} · ${cat.count}× · ${pct.toFixed(1)}%</span>
            </div>`;
          }).join("")}
        </div>
      </section>` : ""}

      <section class="trajectory-section" aria-label="Run filters">
        <div class="trajectory-filters" role="group" aria-label="Trajectory filters">
          ${FILTERS.map((f) => {
            const count = runs.filter(f.test).length;
            const pressed = activeFilters.has(f.id);
            return `<button type="button" class="filter-chip" data-traj-filter="${f.id}" aria-pressed="${pressed}">
              ${h(f.label)} <span class="chip-count">${count}</span>
            </button>`;
          }).join("")}
          ${activeFilters.size ? '<button type="button" class="filter-clear" data-traj-clear>Clear</button>' : ""}
        </div>
      </section>

      <div class="trajectory-split">
      <section class="trajectory-section trajectory-runs" aria-label="Runs waterfall">
        ${!filteredRuns.length
          ? `<p class="muted">${runs.length ? "No runs match the active filters." : "No runs recorded in this scope yet."}</p>`
          : `<div class="trajectory-run-list">
              ${filteredRuns.map((run) => {
                const expanded = activeRun?.runId === run.runId;
                const botLabel = run.botName ?? options.botNameOf?.(run.botId) ?? "Bot";
                const flags = runFlags(run);
                return `<article class="trajectory-run${expanded ? " expanded" : ""}" data-traj-run="${h(run.runId)}">
                  <button type="button" class="trajectory-run-head" data-select-run="${h(run.runId)}" aria-expanded="${expanded}">
                    <span class="status" data-state="${h(run.state)}">${h(labels[run.state])}</span>
                    <span class="traj-run-title">
                      <strong>${h(botLabel)}</strong>
                      <span class="muted">${h(run.inputPreview || "(no input)")}</span>
                    </span>
                    <span class="traj-run-stats">
                      <span>${h(formatDuration(run.durationMs))}</span>
                      ${run.ttftMs !== null ? `<span class="muted" title="${h(FIRST_OUTPUT_HINT)}">First output ${h(formatDuration(run.ttftMs))}</span>` : ""}
                      <span class="muted">${run.modelCalls}m · ${run.toolCalls}t</span>
                      ${flags.map((flag) => `<span class="traj-flag" data-flag="${h(flag.toLowerCase())}">${h(flag)}</span>`).join("")}
                    </span>
                  </button>
                  ${expanded ? renderWaterfall(run, selectedSpanId) : ""}
                </article>`;
              }).join("")}
            </div>`}
      </section>
      ${filteredRuns.length ? `<aside class="trajectory-inspector-pane" aria-label="Step details">
        <h3>Step details</h3>
        ${renderInspector(activeRun?.spans.find((span) => span.id === selectedSpanId) ?? activeRun?.spans[0])}
      </aside>` : ""}
      </div>
    `;

    // CSP blocks inline style attributes. Apply numeric percentages via CSSOM.
    for (const bar of body.querySelectorAll<HTMLElement>(".wf-bar, .cat-fill")) {
      bar.style.width = Number(bar.dataset.width) + "%";
      if (bar.dataset.left) bar.style.left = Number(bar.dataset.left) + "%";
    }
    for (const btn of body.querySelectorAll<HTMLButtonElement>("[data-traj-scope]")) {
      btn.onclick = () => {
        const next = btn.dataset.trajScope === "thread" ? "thread" : "all";
        if (next === scope) return;
        scope = next;
        selectedRunId = null;
        selectedSpanId = null;
        void load();
      };
    }
    const refreshBtn = body.querySelector<HTMLButtonElement>("[data-traj-refresh]");
    if (refreshBtn) refreshBtn.onclick = () => void load();
    for (const btn of body.querySelectorAll<HTMLButtonElement>("[data-traj-filter]")) {
      btn.onclick = () => {
        const id = btn.dataset.trajFilter as TrajectoryFilterId;
        if (activeFilters.has(id)) activeFilters.delete(id);
        else activeFilters.add(id);
        render();
      };
    }
    const clearBtn = body.querySelector<HTMLButtonElement>("[data-traj-clear]");
    if (clearBtn) clearBtn.onclick = () => { activeFilters.clear(); render(); };
    for (const btn of body.querySelectorAll<HTMLButtonElement>("[data-select-run]")) {
      btn.onclick = () => {
        const id = btn.dataset.selectRun!;
        selectedRunId = id;
        const target = report.runs.find((r) => r.runId === id);
        selectedSpanId = target?.spans[0]?.id ?? null;
        render();
      };
    }
    for (const btn of body.querySelectorAll<HTMLButtonElement>("[data-span-id]")) {
      btn.onclick = () => {
        const owner = btn.closest<HTMLElement>("[data-traj-run]")?.dataset.trajRun;
        if (!owner) return;
        selectedRunId = owner;
        selectedSpanId = btn.dataset.spanId!;
        render();
      };
    }
  }

  await load();
}
