import type { ApplicationRegistration, Artifact, Bot, BotComputer, BotShare, Group, WorkspaceMember } from "@hyperbot/contracts";
import { $, api, avatar, controls, errorMessage, h, noticeError, segment, time } from "@hyperbot/local-app/view";
import type { automations } from "./automation-settings.js";
import { navIcon } from "./navigation.js";

function botAvatarUrl(bot?: Pick<Bot, "id" | "hasAvatar" | "profileVersion">) {
  return bot?.hasAvatar ? `/api/bots/${segment(bot.id)}/avatar?v=${bot.profileVersion ?? 1}` : undefined;
}

export interface InspectorHost {
  bot(): Bot | undefined;
  features: readonly string[];
  bots(): Bot[];
  groups(): Group[];
  automationActions(): Parameters<typeof automations>[3];
  canConnect(): boolean;
  fileLink(file: Artifact): string;
  reference(file: Artifact): void;
  saved(bot: Bot): void;
}

const key = "hyperbot.chat.bot-inspector";
const read = (name: string) => { try { return JSON.parse(localStorage.getItem(name) ?? "null"); } catch { return null; } };
const write = (name: string, value: unknown) => { try { localStorage.setItem(name, JSON.stringify(value)); } catch { /* Preferences are optional. */ } };
const narrow = () => matchMedia("(max-width: 900px)").matches;
if (typeof matchMedia !== "undefined") matchMedia("(max-width: 900px)").addEventListener("change", event => {
  // A docked panel becomes a full-screen overlay at phone widths.
  if (event.matches && open) setOpen(false, false);
});
const status = (error: unknown) => (error as { status?: number })?.status;
let host: InspectorHost;
let open = false;
let tab: "activity" | "library" = "activity";
let shownBot = "";
let version = 0;
const INSPECTOR_CACHE_TTL_MS = 15_000;
const computerCache = new Map<string, { at: number; value: BotComputer }>();
const recentWorkCache = new Map<string, { at: number; value: { id: string; state: string; title: string; open: boolean }[] }>();

export function clearInspectorCaches() {
  computerCache.clear();
  recentWorkCache.clear();
}

export const inspectorWanted = () => { const saved = read(key); return typeof saved === "boolean" ? saved : !narrow(); };

export function inspectorButton(shared: boolean) {
  return shared ? "" : `<button type="button" data-inspector-toggle aria-controls="bot-inspector" aria-expanded="${open}"
    title="Bot details" aria-label="Bot details">${navIcon("M15 4v16 M4 5a1 1 0 0 1 1-1h14a1 1 0 0 1 1 1v14a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V5z")}<span class="ctrl-label">${open ? "Hide details" : "Details"}</span></button>`;
}

function setOpen(next: boolean, persist = true) {
  open = next;
  if (persist) write(key, next);
  const panel = document.querySelector<HTMLElement>("#bot-inspector");
  if (panel) panel.hidden = !next;
  for (const button of document.querySelectorAll("[data-inspector-toggle]")) {
    button.setAttribute("aria-expanded", String(next));
    const label = button.querySelector(".ctrl-label");
    if (label) label.textContent = next ? "Hide details" : "Details";
    else button.textContent = next ? "Hide details" : "Details";
  }
  if (next) void load();
}

export const toggleInspector = () => setOpen(!open);

const computerLabels: Record<BotComputer["state"], string> = {
  disabled: "Desktop disabled", sleeping: "Sleeping", starting: "Starting", ready: "Ready",
  agent: "Bot in control", takeover: "Human takeover", fault: "Temporarily unavailable",
};

export function mountInspector(next: InspectorHost, botId: string | undefined) {
  host = next;
  if (!botId) { open = false; return; }
  const workspace = $("#workspace");
  const body = document.createElement("div");
  body.className = "workspace-body";
  while (workspace.firstChild) body.append(workspace.firstChild);
  workspace.append(body);
  const panel = document.createElement("aside");
  panel.id = "bot-inspector";
  panel.setAttribute("aria-label", "Bot details");
  body.append(panel);
  panel.addEventListener("click", (event) => void onClick(event));
  if (shownBot !== botId) { tab = "activity"; shownBot = botId; }
  setOpen(inspectorWanted(), false);
}

async function load() {
  const bot = host.bot();
  const panel = document.querySelector<HTMLElement>("#bot-inspector");
  if (!bot || !panel || panel.hidden) return;
  const current = ++version;
  panel.innerHTML = `<header class="inspector-heading">${avatar(bot.name, "bot", botAvatarUrl(bot))}<h2 title="${h(bot.name)}">${h(bot.name)}</h2>
      <button type="button" class="icon-button" data-cmd="bot-settings" aria-label="Bot settings" title="Bot settings">⚙</button>
      <button type="button" class="icon-button" data-inspector-close aria-label="Close Bot details">×</button></header>
    <section class="inspector-section"><h3>About</h3><p class="inspector-about" data-about>${h(bot.instructions) || '<span class="muted">No description yet.</span>'}</p>
      <button type="button" data-about-edit aria-label="Edit about">Edit</button>
      ${bot.autoAbout === undefined ? "" : `
        ${bot.learnedAbout ? `<details open><summary>From private chats${bot.autoAbout ? "" : " (paused)"}</summary>
          <p class="inspector-about">${h(bot.learnedAbout)}</p></details>` : ""}
        <button type="button" data-about-toggle>${bot.autoAbout ? "Pause" : "Enable"} chat updates</button>
        <button type="button" data-about-history>About history</button>
        <div data-about-revisions></div><p role="alert" data-about-error hidden></p>`}</section>
    <section class="inspector-section" data-suggested></section>
    ${!bot.harnessId && host.features.includes("bot-computer") ? '<section class="inspector-section" data-computer><h3>Computer</h3><p class="muted">Checking status…</p></section>' : ""}
    <div class="inspector-tabs" role="tablist"><button type="button" role="tab" data-tab="activity">Activity</button>
      <button type="button" role="tab" data-tab="library">Library</button></div>
    <div class="inspector-tab" data-tab-body role="tabpanel"><p class="muted">Loading…</p></div>`;
  drawSuggested(panel, bot);
  if (!bot.harnessId && host.features.includes("bot-computer")) void loadComputer(panel, bot, current);
  await loadTab(panel, bot, current);
}

function drawSuggested(panel: HTMLElement, bot: Bot) {
  const box = $("[data-suggested]", panel);
  const hidden: string[] = read(`${key}.hidden.${bot.id}`) ?? [];
  const cards = [
    ...(!bot.harnessId && (host.features.includes("schedules") || host.features.includes("webhooks")) ? [["routine", "Create a routine", "Schedule recurring work for this Bot."]] : []),
    ...(host.canConnect() ? [["connect", "Connect an app", "Let this Bot use your connected apps."]] : []),
  ].filter(([id]) => !hidden.includes(id!));
  box.hidden = !cards.length;
  box.innerHTML = cards.length ? `<h3>Suggested</h3>${cards.map(([id, title, text]) => `<div class="inspector-card">
    <strong>${title}</strong><p class="muted">${text}</p><div class="actions"><button type="button" data-suggest-open="${id}">Open</button>
    <button type="button" data-suggest-hide="${id}" aria-label="Hide ${title}">Hide</button></div></div>`).join("")}` : "";
}

async function loadComputer(panel: HTMLElement, bot: Bot, current: number, force = false) {
  const box = panel.querySelector<HTMLElement>("[data-computer]");
  if (!box) return;
  try {
    const cached = !force ? computerCache.get(bot.id) : undefined;
    const computer = cached && performance.now() - cached.at < INSPECTOR_CACHE_TTL_MS
      ? cached.value
      : await api<BotComputer>(`/api/bots/${segment(bot.id)}/computer`);
    computerCache.set(bot.id, { at: performance.now(), value: computer });
    if (current !== version || !box.isConnected) return;
    const live = ["ready", "agent", "takeover"].includes(computer.state) && !computer.requiresLeaseForFrame;
    box.innerHTML = `<h3>Computer</h3><button type="button" class="inspector-computer" data-cmd="desktop" data-id="${h(bot.id)}" data-name="${h(bot.name)}">
      ${live ? `<img src="/api/bots/${segment(bot.id)}/computer/frame" alt="" loading="lazy">` : '<span class="inspector-asleep" aria-hidden="true">☾</span>'}
      <span>${h(computerLabels[computer.state] ?? computer.state)}</span></button>`;
    const image = box.querySelector("img");
    if (image) image.onerror = () => { image.outerHTML = '<span class="inspector-asleep" aria-hidden="true">▣</span>'; };
  } catch (error) {
    if (current === version && box.isConnected) box.innerHTML = `<h3>Computer</h3><p class="muted">${h(errorMessage(error))}</p>`;
  }
}

let refreshTimer: ReturnType<typeof setTimeout> | undefined;
export function refreshInspectorActivity(botId: string) {
  recentWorkCache.delete(botId);
  if (!open || tab !== "activity") return;
  clearTimeout(refreshTimer);
  refreshTimer = setTimeout(() => {
    const panel = document.querySelector<HTMLElement>("#bot-inspector");
    const bot = host.bot();
    if (panel && !panel.hidden && tab === "activity" && bot?.id === botId)
      void loadTab(panel, bot, version, true);
  }, 120);
}

const activityStateLabels: Record<string, string> = {
  succeeded: "Done",
  failed: "Failed",
  cancelled: "Cancelled",
  canceled: "Cancelled",
  interrupted: "Interrupted",
  queued: "Queued",
  running: "Running",
};
function activityStateLabel(task: { state: string; open: boolean }) {
  if (task.open) return task.state === "waiting_user" ? "Needs you" : "Unfinished";
  return activityStateLabels[task.state] ?? (task.state ? task.state[0]!.toUpperCase() + task.state.slice(1).replace(/_/g, " ") : "");
}

let tabRequest = 0;
async function loadTab(panel: HTMLElement, bot: Bot, current: number, refresh = false) {
  const request = ++tabRequest;
  for (const button of panel.querySelectorAll<HTMLElement>("[data-tab]")) button.setAttribute("aria-selected", String(button.dataset.tab === tab));
  const body = $("[data-tab-body]", panel);
  if (!refresh) body.innerHTML = '<p class="muted">Loading…</p>';
  try {
    if (tab === "activity") {
      const cached = !refresh ? recentWorkCache.get(bot.id) : undefined;
      const tasks = cached && performance.now() - cached.at < INSPECTOR_CACHE_TTL_MS
        ? cached.value
        : await api<{ id: string; state: string; title: string; open: boolean }[]>(`/api/bots/${segment(bot.id)}/recent-work`);
      recentWorkCache.set(bot.id, { at: performance.now(), value: tasks });
      if (request !== tabRequest || current !== version || !body.isConnected) return;
      body.innerHTML = tasks.length ? `<ul class="inspector-list">${tasks.map((task) => `<li><button type="button" data-cmd="open-action" data-id="${h(task.id)}">
        <span class="status">${h(activityStateLabel(task))}</span> ${h(task.title)}</button></li>`).join("")}</ul>`
        : '<p class="panel-empty">No recent activity yet.</p>';
    } else {
      const files = await api<Artifact[]>(`/api/bots/${segment(bot.id)}/artifacts`);
      if (request !== tabRequest || current !== version || !body.isConnected) return;
      body.innerHTML = files.length ? `<ul class="inspector-list">${files.map((file) => `<li>${host.fileLink(file)}
        <small class="muted">${h(time(file.createdAt))}</small></li>`).join("")}</ul>` : '<p class="panel-empty">No files in this Bot\'s private chats yet.</p>';
      body.dataset.files = JSON.stringify(files);
    }
  } catch (error) {
    if (request === tabRequest && current === version && body.isConnected) body.innerHTML = `<p class="panel-empty">${h(errorMessage(error))}</p>`;
  }
}

function editAbout(panel: HTMLElement, bot: Bot) {
  const section = panel.querySelector<HTMLElement>("[data-about]")!.parentElement!;
  section.innerHTML = `<h3>About</h3><form data-about-form><textarea name="instructions" rows="5" maxlength="4000" aria-label="About this Bot">${h(bot.instructions)}</textarea>
    <div class="actions"><button class="primary" type="submit">Save</button><button type="button" data-about-cancel>Cancel</button></div>
    <p class="inspector-error" role="alert" hidden></p></form>`;
  const form = $("form", section);
  $<HTMLTextAreaElement>("textarea", form).focus();
  form.querySelector<HTMLButtonElement>("[data-about-cancel]")!.onclick = () => void load();
  form.onsubmit = async (event) => {
    event.preventDefault();
    const instructions = $<HTMLTextAreaElement>("textarea", form).value.trim();
    const error = $(".inspector-error", form);
    error.hidden = true;
    if (!instructions) { error.hidden = false; error.textContent = "About cannot be empty."; return; }
    try {
      host.saved(await api<Bot>(`/api/bots/${segment(bot.id)}`, { instructions, expectedVersion: bot.profileVersion }, "PATCH"));
      if (host.bot()?.id === bot.id) void load();
    } catch (failure) {
      error.hidden = false;
      error.textContent = status(failure) === 409 ? "This Bot changed elsewhere. Reload the details and try again." : errorMessage(failure);
      if (status(failure) === 409) {
        try { host.saved(await api<Bot>(`/api/bots/${segment(bot.id)}`)); } catch { /* Keep the conflict message. */ }
      }
    }
  };
}

async function onClick(event: Event) {
  const target = event.target instanceof Element ? event.target.closest<HTMLElement>("button") : null;
  const panel = document.querySelector<HTMLElement>("#bot-inspector");
  const bot = host.bot();
  if (!target || !panel || !bot) return;
  if (target.hasAttribute("data-inspector-close")) return setOpen(false);
  if (target.dataset.tab === "activity" || target.dataset.tab === "library") {
    tab = target.dataset.tab;
    return void loadTab(panel, bot, ++version);
  }
  if (target.hasAttribute("data-about-edit")) return editAbout(panel, bot);
  if (target.hasAttribute("data-about-history") || target.hasAttribute("data-about-toggle") || target.dataset.aboutRestore) {
    const path = `/api/bots/${segment(bot.id)}`;
    const error = $("[data-about-error]", panel);
    try {
      if (target.hasAttribute("data-about-history")) {
        const list = $("[data-about-revisions]", panel);
        const entries = await api<{ version: number; instructions: string; learnedAbout: string | null }[]>(path + "/about-history");
        list.innerHTML = entries.slice(1).map(r => `<details><summary>Version ${r.version}</summary>
          <p>${h(r.instructions)}</p><p>${h(r.learnedAbout ?? "")}</p>
          <button type="button" data-about-restore="${r.version}">Restore About</button></details>`).join("") || "No earlier versions.";
        return;
      }
      const edit = target.dataset.aboutRestore ? { restoreAboutVersion: Number(target.dataset.aboutRestore) } : { autoAbout: !bot.autoAbout };
      const saved = await api<Bot>(path, { ...edit, expectedVersion: bot.profileVersion }, "PATCH");
      if (host.bot()?.id === bot.id) { host.saved(saved); void load(); }
    } catch (failure) { error.hidden = false; error.textContent = errorMessage(failure); }
    return;
  }
  const hide = target.dataset.suggestHide;
  if (hide) {
    const name = `${key}.hidden.${bot.id}`;
    write(name, [...new Set([...(read(name) ?? []), hide])]);
    return drawSuggested(panel, bot);
  }
  const suggest = target.dataset.suggestOpen;
  if (suggest === "routine") return void import("./automation-settings.js").then(({ automations }) => automations(host.bots(), host.groups(), host.features, host.automationActions(), undefined, undefined, bot.id));
  if (suggest === "connect") return void import("./settings.js").then(({ connections }) => connections(host.bots(), host.groups(), bot.id, host.canConnect()));
  const reference = target.dataset.cmd === "reference-artifact" ? target.dataset.id : undefined;
  if (reference) {
    const files = JSON.parse($("[data-tab-body]", panel).dataset.files ?? "[]") as Artifact[];
    const file = files.find(({ id }) => id === reference);
    if (file) host.reference(file);
  }
}

export async function shareBot(bot: Bot) {
  const dialog = controls(`Share ${bot.name}`, '<div class="sheet-body" data-share-body><p role="status">Loading shares…</p></div>');
  const body = $("[data-share-body]", dialog);
  const path = `/api/bots/${segment(bot.id)}/shares`;
  try {
    const [shares, team] = await Promise.all([api<BotShare[]>(path),
      api<{ members: WorkspaceMember[]; apps: ApplicationRegistration[] }>("/api/workspace")]);
    const members = team.members.filter(({ kind }) => kind === "user");
    const name = (id: string) => members.find((member) => member.id === id)?.name ?? id;
    const app = (id: string) => team.apps.find((item) => item.id === id)?.name ?? id;
    body.innerHTML = `${shares.length ? `<ul class="settings-list panel-list">${shares.map((share) => `<li><span>${h(name(share.userId))} · ${h(app(share.applicationId))}</span>
        <button type="button" data-revoke="${h(share.id)}" aria-label="Revoke share with ${h(name(share.userId))}">Revoke</button></li>`).join("")}</ul>`
      : '<p class="panel-empty">This Bot is not shared yet.</p>'}
      <form id="share-bot" class="inline-form"><label>Person <select name="userId" required>${members.map((member) =>
        `<option value="${h(member.id)}">${h(member.name)}</option>`).join("")}</select></label>
        <label>App <select name="applicationId" required>${team.apps.map((item) => `<option value="${h(item.id)}">${h(item.name)}</option>`).join("")}</select></label>
        <button class="primary" type="submit" ${members.length && team.apps.length ? "" : "disabled"}>Share</button></form>
      <p class="inspector-error" role="alert" hidden></p>`;
    for (const button of body.querySelectorAll<HTMLButtonElement>("[data-revoke]")) button.onclick = async () => {
      button.disabled = true;
      try { await api(`${path}/${segment(button.dataset.revoke!)}`, undefined, "DELETE"); await shareBot(bot); }
      catch (error) { noticeError(error); button.disabled = false; }
    };
    $<HTMLFormElement>("form", body).onsubmit = async (event) => {
      event.preventDefault();
      const data = new FormData(event.target as HTMLFormElement);
      try {
        await api(path, { userId: String(data.get("userId")), applicationId: String(data.get("applicationId")) });
        dialog.close();
        await shareBot(bot);
      } catch (error) {
        const failure = $(".inspector-error", body);
        failure.hidden = false;
        failure.textContent = errorMessage(error);
      }
    };
  } catch (error) {
    body.innerHTML = `<p role="alert">${h(errorMessage(error))}</p>`;
  }
}
