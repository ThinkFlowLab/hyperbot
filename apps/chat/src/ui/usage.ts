import type { Bot, Schedule, UsageCounts, UsageReport } from "@hyperbot/contracts";
import { $, api, controls, errorMessage, h } from "@hyperbot/local-app/view";
import { bindPanelTabs, panelTabBar } from "./panel-tabs.js";

const tabs = ["Bot", "Source", "Routine", "Model"].map(name => ({ id: "usage-" + name.toLowerCase(), label: "By " + name }));
const colors = ["user", "bot", "bot-mint", "bot-amber", "bot-rose", "muted"];
const color = (i: number) => `var(--${colors[i % colors.length]})`;
const number = (value: number) => h(value.toLocaleString("en-US"));
const tokens = (row: UsageCounts) => row.inputTokens + row.outputTokens;
const date = (ms: number) => new Date(ms).toISOString().slice(0, 10);

export function showModelUsage(bots: Bot[], schedulesEnabled: boolean) {
  const sheet = controls("Model usage", `<div class="sheet-body" id="usage-view">
    <label>Period <select><option value="month">This month (UTC)</option><option value="week">This week (UTC)</option>
      <option value="seven">Last 7 days</option></select></label>
    ${panelTabBar("Usage breakdown", tabs)}
    ${tabs.map(tab => `<section id="${tab.id}" aria-live="polite"></section>`).join("")}</div>`);
  const view = $("#usage-view", sheet);
  const period = $<HTMLSelectElement>("select", view);
  let request = 0;
  async function load(id: string) {
    const current = ++request;
    const panel = $("#" + id, view);
    panel.textContent = "Loading usage…";
    const groupBy = id.slice(6);
    const today = Date.parse(date(Date.now()));
    const days = period.value === "month" ? new Date(today).getUTCDate() : period.value === "week"
      ? (new Date(today).getUTCDay() + 6) % 7 + 1 : 7;
    const dates = Array.from({ length: days }, (_, i) => date(today - (days - i - 1) * 86400000));
    const query = new URLSearchParams({ groupBy, from: dates[0]!, to: date(today), series: "day" });
    try {
      const [report, schedules] = await Promise.all([api<UsageReport>("/api/usage?" + query),
        schedulesEnabled && groupBy === "routine" ? api<Schedule[]>("/api/schedules").catch(() => []) : []]);
      if (current !== request || !view.isConnected) return;
      const names = new Map<string, string>(groupBy === "source"
        ? Object.entries({ user: "You", group: "Group chats", routine: "Routines", task: "Tasks" })
        : groupBy === "bot" ? bots.map(bot => [bot.id, bot.name]) : []);
      for (const { id, name, check } of schedules) {
        const c = check?.configured;
        names.set("schedule:" + id, name + (c ? ` · ${c.checks} checks / ${c.wakes} wakes (lifetime)` : ""));
      }
      panel.innerHTML = render(report, dates, groupBy, key => key ? names.get(key) ?? key : "Default");
    } catch (error) {
      if (current === request) panel.textContent = errorMessage(error);
    }
  }
  period.onchange = () => void load(view.dataset.activePanel!);
  bindPanelTabs(view, undefined, load);
}

function render({ totals, buckets, limits, series = [] }: UsageReport, dates: string[], group: string,
                name: (key: string | null) => string) {
  const days = dates.map(date => series.filter(row => row.day === date));
  const sum = (rows: UsageCounts[]) => rows.reduce((n, row) => n + tokens(row), 0);
  const max = Math.max(1, ...days.map(sum));
  const indexes = new Map(buckets.map((row, i) => [row.key, i]));
  const bars = (rows: UsageReport["buckets"], index: number, peak: number) => {
    let y = 100;
    return rows.map(row => {
      const height = 100 * tokens(row) / peak;
      y -= height;
      return `<rect x="${index * 10}" y="${y}" width="9" height="${height}" fill="${color(indexes.get(row.key) ?? 0)}">
        <title>${h(name(row.key))}: ${number(tokens(row))}</title></rect>`;
    }).join("");
  };
  const missing = totals.unknownCalls + totals.unreportedCalls;
  return `<p class="muted">${dates[0]} – ${dates.at(-1)} UTC</p>
    <dl class="usage-totals">${[["Model calls", totals.calls], ["Reported tokens", tokens(totals)], ["Denied calls", totals.deniedCalls]]
      .map(([label, count]) => `<div><dt>${label}</dt><dd>${number(Number(count))}</dd></div>`).join("")}</dl>
    ${missing ? `<p>Token counts are unavailable for ${number(missing)} calls.</p>` : ""}
    ${(limits ?? []).map(l => (["calls", "tokens"] as const).map(unit => {
      const cap = l[unit], used = unit === "calls" ? l.usedCalls : l.usedTokens;
      return cap === undefined ? "" : `<label>${h(l.modelId ?? l.scope)} · ${h(l.period)} · ${number(used)} / ${number(cap)} ${unit}
        <progress value="${h(cap ? used : 1)}" max="${h(cap || 1)}"></progress> Resets ${h(l.resetsAt.slice(0, 10))} UTC</label>`;
    }).join("")).join("")}
    ${!buckets.length ? "<p>No usage for this period.</p>" : `
    <svg role="img" aria-label="Share of reported tokens" viewBox="0 0 100 9" width="100%" height="10" preserveAspectRatio="none">
      <g transform="translate(100 0) rotate(90)">${bars(buckets, 0, tokens(totals) || 1)}</g></svg>
    <table class="usage-table"><thead><tr><th>${h(group)}</th><th>Calls</th><th>Reported tokens</th><th>Denied</th><th>Cached input</th></tr></thead>
      <tbody>${buckets.map((r, i) => `<tr><th scope="row"><svg width="10" height="10" aria-hidden="true"><circle cx="5" cy="5" r="5" fill="${color(i)}"/></svg>
        ${h(name(r.key))}</th><td>${number(r.calls)}</td><td>${number(tokens(r))}</td><td>${number(r.deniedCalls)}</td>
        <td>${r.cachedInputTokens == null ? "—" : number(r.cachedInputTokens)}</td></tr>`).join("")}</tbody></table>
    ${!series.length ? "" : `<svg role="img" aria-label="Daily reported tokens" width="100%" height="100" preserveAspectRatio="none"
      viewBox="0 0 ${dates.length * 10} 100">${days.map((rows, i) => bars(rows, i, max)).join("")}</svg>
    <details><summary>Daily totals</summary>${days.map((rows, i) => `<p>${dates[i]} · ${number(sum(rows))} tokens</p>`).join("")}</details>`}`}`;
}
