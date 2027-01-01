import { confirmDialog } from "./confirm.js";
import { dismissNavigationMenu, navigationMenu, showNavigationMenu } from "./navigation-menu.js";
import type { AppConnection, ActionInboxEvent, ActionInboxSnapshot, ActionRequest, Artifact, ArtifactReference, Bot, ExpiredApprovalSummary, Conversation, ConversationPage, ConversationRunSnapshot, ConversationSearchHit, Group, GroupChatPage, GroupDispatch,
  GroupDeliveryEvent, GroupEvent, GroupMember, GroupMembershipEvent, GroupSettings, GroupSettingsEvent, GroupMessage, GroupRunContext, LocalHarness, LocalUser, Message, MessageDispatch, MessageQuote, ResultDelivery, Run,
  RunSummary, ScheduleOccurrence, TrajectoryRun, WebhookCreation } from "@hyperbot/contracts";
import { parseChatCommand, groupAddressPlan, groupAddresses, roomMember, hostExecutionInputLimit } from "@hyperbot/contracts";
import { actionCard, artifactLink, artifactPreviewButton, artifactThumbnail, expiredApprovalCard, failure, failureStageName, openArtifactPreview,
  uploadAttachments } from "@hyperbot/local-app/actions";
import { groupPreview, navIcon } from "./navigation.js";
import { preferences, sendsImmediately, sendsMessage } from "./preferences.js";
import { renderMarkdown, renderStreamPreview, streamPreviewInterval, updateStreamPreview } from "./markdown.js";
import { needsOnboarding, onboardingCopy, onboardingOptions } from "./onboarding.js";
import { codeBlockText, copyText, showCopyFeedback } from "./copy.js";
import type { automations } from "./automation-settings.js";
let settingsModule: typeof import("./settings.js") | undefined;
function loadSettingsModule() {
  return settingsModule ? Promise.resolve(settingsModule) : import("./settings.js").then(m => (settingsModule = m));
}
let steeringModule: typeof import("./steering.js") | undefined;
function loadSteeringModule() {
  return steeringModule ? Promise.resolve(steeringModule) : import("./steering.js").then(m => (steeringModule = m));
}
function botAvatarUrl(bot?: Pick<Bot, "id" | "hasAvatar" | "profileVersion">) {
  return bot?.hasAvatar ? `/api/bots/${segment(bot.id)}/avatar?v=${bot.profileVersion ?? 1}` : undefined;
}
function desktopButton(botId: string, name: string, runId?: string, actionId?: string, attempt?: number) {
  const label = actionId ? "Open computer and take over" : "Computer";
  return `<button type="button" data-cmd="desktop" data-id="${h(botId)}" data-name="${h(name)}"
    data-run="${h(runId)}" data-action="${h(actionId)}" data-attempt="${h(runId ? attempt : undefined)}"
    title="${label}" aria-label="${label}">${actionId ? label : `${navIcon("M3 5a1 1 0 0 1 1-1h16a1 1 0 0 1 1 1v10a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V5z M8 20h8 M12 16v4")}<span class="ctrl-label">Computer</span>`}</button>`;
}
import { chatRouteHash, messageActions, parseChatRoute } from "./message-actions.js";
import { formatActiveStepBadge, formatActiveStepMeta, stepList, stepStats, showTrajectory } from "./trajectory.js";
import { clearInspectorCaches, inspectorButton, mountInspector, refreshInspectorActivity, shareBot, toggleInspector } from "./inspector.js";
import { $, api, applyOutputChange, automationLabel, avatar, ChatError, choiceOptions, configureEventStream, controls, errorMessage, formValues, h, isDone, labels, mergeRunPreview, notice, noticeError, observeEvents,
  PendingSubmissions, segment, submitted, time, type EventFeed } from "@hyperbot/local-app/view";
import type { RunEvent, RunOutputChange } from "@hyperbot/contracts";

type Overview = { groupDirectory?: boolean; hosted?: boolean; user: LocalUser; features: string[]; bots: Bot[]; groups: Group[]; localHarnesses?: LocalHarness[]; starterTools?: string[]; preselectTools?: boolean; projectKeySetup?: { configured: boolean; personal?: boolean } };
type Selection = { kind: "bot" | "group"; id: string; conversationId?: string; messageId?: string };
type Draft = { replyMode?: ReplyMode; row: string; input: string; mentions: string[]; handoff: string; references: ArtifactReference[]; quote?: MessageQuote };
type PendingDelivery = Pick<ResultDelivery, "id" | "artifactId">;
type Thread = Selection & {
  parsedAddresses?: { members: GroupMember[]; text: string; explicit: boolean; plan: ReturnType<typeof groupAddressPlan> };
  replyMode?: ReplyMode; mentionsOnly?: boolean; standardAddresses?: boolean;
  refreshMentionChoices?: () => void;
  name: string; conversations: Conversation[]; members: GroupMember[]; mentions: Set<string>; handoff: string;
  messages: Map<string, Message | GroupMessage>; runs: Map<string, Run>; specialists?: Map<string, RunSummary["subagents"]>; source: Map<string, string>;
  artifacts: Map<string, Artifact[]>; pendingDeliveries: Map<string, PendingDelivery[]>; refreshingRuns: Set<string>; before: string | null;
  invitations: Map<string, string>;
  pendingGroupOrder?: Set<string>;
  retryableHandoffs: Set<string>;
  expiredApprovals: Map<string, ExpiredApprovalSummary>;
  fetchingExpiredApprovals: Set<string>;
  located?: GroupRunContext;
  references: Map<string, ArtifactReference>;
  upload?: AbortController;
  quote?: MessageQuote;
  pendingLinkedMessageId?: string;
  events?: EventFeed; reload?: ReturnType<typeof setTimeout>; privateRefresh: number;
  steps: Map<string, TrajectoryRun>; expandedSteps: Set<string>; liveStepTimer?: ReturnType<typeof setTimeout>; liveStepFetching: Set<string>;
  pendingOutput: Map<string, Map<number, RunOutputChange>>;
  pendingPreviewRuns: Set<string>;
  previewFrame?: number;
  previewTimer?: ReturnType<typeof setTimeout>;
  lastPreviewFlush: number;
  lastRenderedPreview: Map<string, string>;
  renderedTurns: Map<string, string>;
  renderedMentionKey?: string;
};

const root = $("#app");
const brand = '<div class="brand"><img class="brand-mark" src="/hyperbot-icon.png" width="34" height="34" alt=""><strong>Hyperbot</strong></div>';
let overview: Overview;
let thread: Thread | undefined;
let inbox: ActionRequest[] = [];
configureEventStream("/api/events/stream");
let inboxFeed: EventFeed | undefined;
let inboxRefresh: ReturnType<typeof setTimeout> | undefined;
let inboxFingerprint = "";
let navStructureKey = "";
let navUtilitiesKey = "";
const RUN_ARTIFACTS_CACHE_LIMIT = 256;
const runArtifactsCache = new Map<string, Artifact[]>();
const botConversationsCache = new Map<string, Conversation[]>();
const LAST_CONV_KEY_PREFIX = "hyperbot.chat.last-conv.";
function getPredictedConversationId(botId: string): string | undefined {
  const cached = botConversationsCache.get(botId)?.[0]?.id;
  if (cached) return cached;
  try {
    const raw = sessionStorage.getItem(LAST_CONV_KEY_PREFIX + overview.user.id);
    if (!raw) return undefined;
    const map = JSON.parse(raw) as Record<string, string>;
    return typeof map[botId] === "string" ? map[botId] : undefined;
  } catch { return undefined; }
}
function rememberConversationId(botId: string, conversationId: string | undefined) {
  try {
    const key = LAST_CONV_KEY_PREFIX + overview.user.id;
    const map: Record<string, string> = JSON.parse(sessionStorage.getItem(key) ?? "{}");
    if (conversationId) map[botId] = conversationId;
    else delete map[botId];
    const entries = Object.entries(map);
    if (entries.length > 64) {
      sessionStorage.setItem(key, JSON.stringify(Object.fromEntries(entries.slice(-64))));
    } else {
      sessionStorage.setItem(key, JSON.stringify(map));
    }
  } catch { /* sessionStorage is optional. */ }
}

function invalidateRunArtifactsCache(runId: string) {
  for (const key of runArtifactsCache.keys()) {
    if (key.includes(`:${runId}:`)) runArtifactsCache.delete(key);
  }
}
let mentionRegexCache: { key: string; pattern: RegExp } | undefined;
let pendingOldEvents: EventFeed | undefined;
let inboxVersion = 0;
let generation = 0;
const drafts = new Map<string, Draft>();
const workspaceHeaders = new WeakMap<HTMLElement, string>();
const pendingDispatches = new PendingSubmissions("hyperbot.pending-chat-dispatches");
const pendingBotCreations = new PendingSubmissions("hyperbot.pending-bot-creations");
const has = (feature: string) => overview.features.includes(feature);
const canOpenApps = () => has("connection-settings") || has("app-connections");
const ownedBots = () => overview.bots.filter(({ shared }) => !shared);
const harnessOf = (id: string) => overview.bots.find(bot => bot.id === id)?.harnessId;
const nameOf = (id: string, fallback = "Bot") => thread?.members.find((member) => member.id === id)?.name
  ?? overview.bots.find((bot) => bot.id === id)?.name ?? fallback;
const draftId = (current: Thread) => current.conversationId ?? current.id;
const handoffEndedEarly = (run?: Run) => !!run?.parentRunId && (run.state === "failed" || run.state === "interrupted");
const runAttempt = (run?: Pick<Run, "attempt">) => run?.attempt ?? 0;

function threadAvatar(current: Thread) {
  if (current.kind === "group") return groupIcon(current.id, current.name);
  const image = botAvatarUrl(overview.bots.find(({ id }) => id === current.id));
  return avatar(current.name, current.kind, image);
}

function memberAvatarUrl(current: Thread, id: string) {
  return current.members.some((member) => member.kind === "bot" && member.id === id && member.hasAvatar)
    ? `/api/groups/${segment(current.id)}/bots/${segment(id)}/avatar` : undefined;
}

function profileChanged(bot: Bot) {
  overview.bots = overview.bots.map((entry) => entry.id === bot.id ? bot : entry);
  for (const members of groupFaces.values()) {
    const member = members.find(entry => entry.kind === "bot" && entry.id === bot.id);
    if (member) Object.assign(member, { name: bot.name, hasAvatar: bot.hasAvatar });
  }
  drawNav();
  if (thread?.kind !== "bot" || thread.id !== bot.id) return;
  thread.name = bot.name;
  $(".workspace-name h1").textContent = bot.name;
  $(".workspace-name .avatar").outerHTML = threadAvatar(thread);
  $<HTMLTextAreaElement>("#message-text").placeholder = `Message ${bot.name}`;
  drawLog(thread);
}

function signIn() {
  runArtifactsCache.clear();
  botConversationsCache.clear();
  clearInspectorCaches();
  inboxFingerprint = "";
  navStructureKey = "";
  navUtilitiesKey = "";
  pendingOldEvents?.close();
  pendingOldEvents = undefined;
  settingsModule?.resetConnectorCatalog();
  root.innerHTML = `<main class="sign-in"><section>${brand}
    <h1>Sign in to chat</h1>
    <p class="muted" id="key-hint">Use the Chat access key from your launcher or workspace administrator.</p>
    <form id="sign-in">
      <label for="chat-key">Access key</label>
      <div class="key-field"><input type="password" id="chat-key" name="key" required autofocus
        aria-describedby="key-hint" autocomplete="current-password" placeholder="Paste your Chat key">
        <button type="button" aria-controls="chat-key">Show</button></div>
      <button class="primary" type="submit">Continue</button>
    </form>
    <details><summary>Where do I find it?</summary>
      <p>For pnpm full, look for “Chat access key” in the first startup output or accessKey in chat-access.json in the local data directory. Composio keys go in Connected apps after sign-in.</p>
    </details></section></main>`;
  root.setAttribute("aria-busy", "false");
  const form = $<HTMLFormElement>("#sign-in");
  const key = $<HTMLInputElement>("#chat-key", form);
  const toggle = $<HTMLButtonElement>(".key-field button", form);
  function reveal(visible: boolean) {
    key.type = visible ? "text" : "password";
    toggle.textContent = visible ? "Hide" : "Show";
  }
  toggle.onclick = () => reveal(key.type === "password");
  form.onsubmit = (event) => {
    event.preventDefault();
    void submitted(form, async () => {
      reveal(false);
      await api("/api/sign-in", { key: formValues(form)("key") });
      await start();
    });
  };
}

async function start() {
  try { overview = await api<Overview>("/api/overview"); }
  catch (error) {
    if (error instanceof ChatError && error.code === "hosted_session_required") {
      root.innerHTML = `<main class="sign-in"><section>${brand}<h1>Sign in with your organization</h1>
        <p>After signing in, reload this page to open Chat.</p><button data-cmd="reload" type="button">Reload</button></section></main>`;
      root.setAttribute("aria-busy", "false");
      return;
    }
    if (error instanceof ChatError && error.code === "sign_in_required") return signIn();
    root.innerHTML = `<main class="sign-in"><section>${brand}
      <h1>Could not open chat</h1><p>${h(errorMessage(error))}</p><button data-cmd="reload" type="button">Retry</button></section></main>`;
    root.setAttribute("aria-busy", "false");
    return;
  }
  navStructureKey = "";
  navUtilitiesKey = "";
  loadRowPreferences();
  root.innerHTML = `<div class="layout">
    <aside class="navigation" id="navigation" aria-label="Workspace navigation">
      <div class="nav-brand">${brand}
        <label class="nav-search" hidden><span class="sr-only">Find a Bot or group</span>
        <input id="navigation-search" type="search" placeholder="Find chats or messages" maxlength="256" autocomplete="off"></label>
        <button class="icon-button" id="toggle-search" type="button" aria-expanded="false" aria-controls="navigation-search"
          aria-label="Search conversations" title="Search conversations (${/Mac|iPhone|iPad|iPod/i.test(navigator.platform || navigator.userAgent) ? "⌘K" : "Ctrl+K"})">${navIcon("M16 16l5 5 M18 10a8 8 0 1 1-16 0 8 8 0 1 1 16 0")}</button>
        ${has("direct-runs") || has("group-chat") ? '<button id="nav-create" class="icon-button" type="button" aria-label="Create" aria-haspopup="menu">+</button>' : ""}
        <button class="icon-button drawer-close" type="button" aria-label="Close menu" data-cmd="navigation">×</button></div>
      <div class="nav-body" id="nav-items"></div>
      <div class="nav-utilities" id="nav-utilities"></div>
      <div class="profile">
        <div class="profile-user" title="${h(overview.user.name)}">${avatar(overview.user.name, "user")}<span class="profile-name">${h(overview.user.name)}</span></div>
        <div class="profile-actions">
          <button class="icon-button" type="button" data-cmd="preferences" aria-haspopup="dialog" aria-label="Chat settings" title="Chat settings">${navIcon('M12 9a3 3 0 1 0 0 6 3 3 0 1 0 0-6 M10 3h4l.7 2.4 2 .9 2.3-1.1 2 3.5-2 1.8v3l2 1.8-2 3.5-2.3-1.1-2 .9L14 21h-4l-.7-2.4-2-.9L5 18.8l-2-3.5 2-1.8v-3L3 8.7l2-3.5 2.3 1.1 2-.9z')}</button>
          <button class="icon-button" type="button" aria-label="Sign out" title="Sign out" data-cmd="sign-out">${navIcon('M10 4H4v16h6 M9 12h12m-5-5 5 5-5 5')}</button>
        </div>
      </div>
    </aside>
    <button type="button" class="nav-backdrop" data-cmd="navigation" aria-label="Close navigation" tabindex="-1"></button>
    <main id="workspace" aria-label="Chat"></main>
  </div>`;
  root.setAttribute("aria-busy", "false");
  const search = $<HTMLInputElement>("#navigation-search");
  const toggle = $<HTMLButtonElement>("#toggle-search");
  const create = document.querySelector<HTMLButtonElement>("#nav-create");
  if (create) create.onclick = () => showNavigationMenu(create, [
    ...(has("direct-runs") ? [{ label: "New Bot", run: () => newEntry("bot") }] : []),
    ...(has("group-chat") ? [{ label: "New group", run: () => newEntry("group") }] : []),
  ]);
  const wrapper = $(".nav-search");
  function expand(open: boolean) {
    wrapper.hidden = !open;
    toggle.setAttribute("aria-expanded", String(open));
    if (open) {
      search.focus();
      search.select();
    } else {
      search.value = "";
      filterNavigation();
    }
  }
  openQuickSearch = () => {
    if (matchMedia("(max-width: 730px)").matches && !root.querySelector(".layout.nav-open")) setNavigationOpen(true);
    expand(true);
  };
  toggle.onclick = () => expand(wrapper.hidden);
  search.onblur = e => { if (!search.value.trim() && e.relatedTarget !== toggle) expand(false); };
  search.oninput = filterNavigation;
  search.onkeydown = (event) => {
    if (event.isComposing || event.keyCode === 229) return;
    if (event.key === "Escape") {
      event.preventDefault();
      expand(false);
      toggle.focus();
      return;
    }
    const matches = [...document.querySelectorAll<HTMLButtonElement>('#nav-items button[data-cmd="select"]:not([hidden])')];
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      if (!matches.length) return;
      event.preventDefault();
      const step = event.key === "ArrowDown" ? 1 : -1;
      const next = searchHighlight < 0
        ? (step > 0 ? 0 : matches.length - 1)
        : (searchHighlight + step + matches.length) % matches.length;
      setSearchHighlight(matches, next);
      return;
    }
    if (event.key !== "Enter" || !matches.length) return;
    event.preventDefault();
    const chosen = (searchHighlight >= 0 && matches[searchHighlight]) ? matches[searchHighlight] : matches[0];
    if (!search.value.trim()) expand(false);
    chosen.click();
  };
  const initial = selectionFromHash() ?? defaultSelection();
  if (initial) threadLoading++;
  try {
    drawNav();
    if (initial) await select(initial);
    else emptyWorkspace();
  } finally {
    if (initial) {
      threadLoading = Math.max(0, threadLoading - 1);
      drainSnippetQueue();
    }
  }
  void startInbox();
}

function defaultSelection(): Selection | undefined {
  if (overview.bots[0]) return { kind: "bot", id: overview.bots[0].id };
  if (overview.groups[0]) return { kind: "group", id: overview.groups[0].id };
}

function selectionFromHash(): Selection | undefined {
  const route = parseChatRoute(location.hash);
  if (!route) return undefined;
  const { kind, id } = route;
  const list = kind === "bot" ? overview.bots : overview.groups;
  if (list.some((item) => item.id === id)) return { kind, id, conversationId: route.conversationId, messageId: route.messageId };
}

type RowPreference = { pinned?: boolean; hidden?: boolean; section?: string };
const rowPreferences = new Map<string, RowPreference>();
const preferenceKey = () => "hyperbot.chat.sidebar." + overview.user.id;

function loadRowPreferences() {
  rowPreferences.clear();
  try {
    const saved = JSON.parse(localStorage.getItem(preferenceKey()) ?? "{}");
    for (const [id, raw] of Object.entries(saved)) {
      if (!raw || typeof raw !== "object") continue;
      const item = raw as RowPreference;
      rowPreferences.set(id, { pinned: item.pinned === true, hidden: item.hidden === true,
        section: typeof item.section === "string" ? item.section.trim().slice(0, 40) : "" });
    }
  } catch { /* Storage is optional. */ }
}

function updateRow(id: string, patch: RowPreference) {
  rowPreferences.set(id, { ...rowPreferences.get(id), ...patch });
  try { localStorage.setItem(preferenceKey(), JSON.stringify(Object.fromEntries(rowPreferences))); }
  catch { notice("Sidebar changes are available in this tab only."); }
  const more = document.activeElement?.classList.contains("nav-more");
  drawNav();
  const buttons = [...document.querySelectorAll<HTMLButtonElement>('#nav-items .nav-row:not([hidden]) [data-cmd="select"]')];
  const row = buttons.find(button => button.dataset.id === id);
  const target = more ? row?.closest(".nav-row")?.querySelector<HTMLButtonElement>(".nav-more") : row;
  (target ?? buttons[0] ?? $("#toggle-search")).focus();
}

function sectionChoices(id: string) {
  const names = new Set([...rowPreferences.values()].flatMap(row => row.section ? [row.section] : []));
  const current = rowPreferences.get(id)?.section ?? "";
  return [...["", ...names].map(section => ({
    label: section || "Ungrouped", checked: section === current,
    run: () => updateRow(id, { section, pinned: false, hidden: false }),
  })), { label: "Create section", separatorBefore: true, run: () => createSection(id) }];
}

function createSection(id: string) {
  const dialog = controls("Create section", `<form class="sheet-body" id="move-row">
    <label>Section name<input name="section" required maxlength="40" autocomplete="off"></label>
    <button class="primary" type="submit">Create</button></form>`);
  const form = $<HTMLFormElement>("#move-row", dialog);
  form.onsubmit = event => {
    event.preventDefault();
    const section = formValues(form)("section").trim();
    if (!section) return;
    dialog.close();
    updateRow(id, { section, pinned: false, hidden: false });
  };
}

function organizeRows() {
  const nav = $("#nav-items");
  const groups = new Map<string, HTMLElement>();
  for (const button of nav.querySelectorAll<HTMLButtonElement>('[data-cmd="select"]')) {
    const item = rowPreferences.get(button.dataset.id!);
    if (!item?.pinned && !item?.section) continue;
    const key = item.pinned ? "" : item.section!;
    let section = groups.get(key);
    if (!section) {
      section = document.createElement("section");
      section.dataset.custom = "true";
      section.innerHTML = `<div class="nav-title"><h2>${h(key || "Pinned")}</h2></div>`;
      groups.set(key, section);
      if (item.pinned) nav.prepend(section);
      else nav.insertBefore(section, $("#navigation-no-match"));
    }
    section.append(button.closest(".nav-row")!);
  }
}

let openQuickSearch: (() => void) | undefined;
let searchHighlight = -1;

function setSearchHighlight(matches: HTMLButtonElement[], index: number) {
  const nextIndex = index >= 0 && index < matches.length ? index : -1;
  const nextActive = nextIndex >= 0 ? matches[nextIndex] : undefined;
  const currentActive = document.querySelector<HTMLElement>("#nav-items .nav-search-active");
  searchHighlight = nextIndex;
  if (currentActive === nextActive) return;
  if (currentActive) currentActive.classList.remove("nav-search-active");
  if (nextActive) {
    nextActive.classList.add("nav-search-active");
    nextActive.scrollIntoView({ block: "nearest" });
  }
}

let searchEpoch = 0;
let messageSearchTimer: ReturnType<typeof setTimeout> | undefined;

function findMessages(query: string, visible: HTMLButtonElement[]) {
  const panel = $("#message-matches");
  panel.replaceChildren();
  const epoch = ++searchEpoch;
  clearTimeout(messageSearchTimer);
  if (!query) return;
  messageSearchTimer = setTimeout(async () => {
    try {
      const hits = await api<ConversationSearchHit[]>("/api/conversations/search?q=" + encodeURIComponent(query));
      if (epoch !== searchEpoch || !panel.isConnected) return;
      const buttons = hits.map(hit => {
        const group = hit.kind === "group";
        const id = group ? hit.conversationId : hit.botId;
        const label = (group ? overview.groups : overview.bots).find(item => item.id === id)?.name;
        if (!id || !label) return "";
        return `<button type="button" class="nav-item message-match" data-cmd="select" data-kind="${group ? "group" : "bot"}"
          data-id="${h(id)}" data-conversation="${h(hit.conversationId)}" data-message="${h(hit.messageId)}">
          <strong>${h(label)}</strong><span>${h(hit.authorName)} · ${h(hit.snippet)}</span></button>`;
      }).join("");
      if (!buttons) return;
      $("#navigation-no-match").hidden = true;
      panel.innerHTML = "<h3>Messages</h3>" + buttons;
      if (!visible.length) setSearchHighlight([...panel.querySelectorAll<HTMLButtonElement>("button")], 0);
    } catch {
      if (epoch === searchEpoch && panel.isConnected) panel.textContent = "Message search unavailable.";
    }
  }, 200);
}

function filterNavigation() {
  const query = $<HTMLInputElement>("#navigation-search").value.trim().toLocaleLowerCase();
  const sections = document.querySelectorAll<HTMLElement>("#nav-items section");
  const visible: HTMLButtonElement[] = [];
  for (const section of sections) {
    let count = 0;
    for (const button of section.querySelectorAll<HTMLButtonElement>('button[data-cmd="select"]')) {
      const name = button.dataset.searchName ?? (button.querySelector("[title]")?.getAttribute("title") ?? "").toLocaleLowerCase();
      const hidden = query ? !name.includes(query) : !!rowPreferences.get(button.dataset.id!)?.hidden;
      if (button.hidden !== hidden) button.hidden = hidden;
      const row = button.parentElement?.classList.contains("nav-row")
        ? button.parentElement
        : button.closest<HTMLElement>(".nav-row");
      if (row && row.hidden !== hidden) row.hidden = hidden;
      if (!hidden) { count++; visible.push(button); }
    }
    const hideSection = count === 0;
    if (section.hidden !== hideSection) section.hidden = hideSection;
  }
  const noMatch = $("#navigation-no-match");
  const hideNoMatch = !query || visible.length > 0;
  if (noMatch.hidden !== hideNoMatch) noMatch.hidden = hideNoMatch;
  findMessages(query, visible);
  setSearchHighlight(visible, query && visible.length ? 0 : -1);
}

function setNavigationOpen(open: boolean, returnFocus = false) {
  $(".layout").classList.toggle("nav-open", open);
  paintActivity();
  $("#workspace").inert = open;
  const toggle = document.querySelector<HTMLButtonElement>(".mobile-nav");
  toggle?.setAttribute("aria-expanded", String(open));
  if (open) {
    const target = document.querySelector<HTMLElement>('#nav-items [aria-current="page"]');
    (target && !target.hidden ? target : $("#toggle-search")).focus({ preventScroll: true });
  } else if (returnFocus) toggle?.focus({ preventScroll: true });
}

const appTitle = document.title;
const working = new Map<string, { row: string; feed: EventFeed }>();
const settled = new Map<string, number>();
const pendingRows = new Map<string, string>();
const unread = new Map<string, "failed" | "unread">();
let focusedTab = document.hasFocus();
const marked = new Set<string>();
async function archivePrivateChat(id: string, chat?: string): Promise<boolean> {
  const owner = has("private-chat-archive") && ownedBots().find(bot => bot.id === id);
  if (!owner) return false;
  const prompt = chat
    ? `Delete the open conversation with ${owner.name}? This archives the chat and discards its drafts. Stored runs, files and saved memories remain. There is no restore button.`
    : `Delete the Bot and all private conversations for ${owner.name}? Active tasks will be stopped, automations disabled, and the Bot removed from groups. Stored runs, files and saved memories remain. There is no restore button.`;
  if (!(await confirmDialog({
    title: chat ? "Delete conversation" : "Delete Bot",
    body: prompt,
    confirmLabel: chat ? "Delete conversation" : "Delete Bot",
    danger: true,
  }))) return false;
  const user = overview.user.id;
  try {
    await api(chat ? "/api/conversations/" + segment(chat) : "/api/bots/" + segment(id), undefined, "DELETE");
  } catch (error) {
    if (error instanceof ChatError && error.code === "chat_in_use") {
      notice("Finish active tasks and disable automations first.");
      return false;
    }
    noticeError(error);
    return false;
  }
  if (overview.user.id !== user) return false;
  for (const [key, draft] of drafts) if (chat ? key === chat : draft.row === id) drafts.delete(key);
  snippets.delete(id);
  if (!chat) {
    overview.bots = overview.bots.filter(bot => bot.id !== id);
    unread.delete(id);
    marked.delete(id);
    paintActivity();
    if (thread?.kind === "group" && thread.members.some(m => m.kind === "bot" && m.id === id)) {
      thread.members = thread.members.filter(m => !(m.kind === "bot" && m.id === id));
      pruneMentions(thread);
      drawHeader(thread);
      drawMentions(thread);
    }
  }
  if (thread?.id !== id || (chat && thread.conversationId !== chat)) {
    if (thread?.id === id && chat) {
      thread.conversations = thread.conversations.filter(c => c.id !== chat);
      drawHeader(thread);
    }
    drawNav();
    return true;
  }
  thread.events?.close();
  thread.upload?.abort();
  clearTimeout(thread.reload);
  thread = undefined;
  generation++;
  const next = chat ? { kind: "bot" as const, id } : defaultSelection();
  if (next) { void select(next); return true; }
  history.replaceState(null, "", location.pathname + location.search);
  drawNav();
  emptyWorkspace();
  return true;
}

async function disbandGroup(id: string): Promise<boolean> {
  const group = has("group-disband") && overview.groups.find(g => g.id === id && g.ownerId === overview.user.id);
  if (!group) return false;
  if (!(await confirmDialog({
    title: "Disband group",
    body: `Disband the group "${group.name}"? Active group tasks will be stopped and group automations disabled. Member Bots stay intact. There is no restore button.`,
    confirmLabel: "Disband group",
    danger: true,
  }))) return false;
  const user = overview.user.id;
  try {
    await api("/api/groups/" + segment(id), undefined, "DELETE");
  } catch (error) {
    noticeError(error);
    return false;
  }
  if (overview.user.id !== user) return false;
  for (const [key, draft] of drafts) if (draft.row === id) drafts.delete(key);
  snippets.delete(id);
  overview.groups = overview.groups.filter(g => g.id !== id);
  unread.delete(id);
  marked.delete(id);
  paintActivity();
  const sheet = document.querySelector<HTMLDialogElement>("#sheet");
  if (sheet?.open) sheet.close();
  if (thread?.kind !== "group" || thread.id !== id) {
    drawNav();
    return true;
  }
  thread.events?.close();
  thread.upload?.abort();
  clearTimeout(thread.reload);
  thread = undefined;
  generation++;
  const next = defaultSelection();
  if (next) { void select(next); return true; }
  history.replaceState(null, "", location.pathname + location.search);
  drawNav();
  emptyWorkspace();
  return true;
}

navigationMenu(row => {
  const id = row.dataset.id!;
  const kind = row.dataset.kind === "bot" ? "bot" : "group";
  const conversationId = kind === "bot" && thread?.id === id ? thread.conversationId : undefined;
  async function copy() {
    const target = kind === "group" ? id : conversationId ?? (await api<Conversation[]>(`/api/bots/${segment(id)}/conversations`))[0]?.id;
    if (!target) return notice("This Bot has no conversation yet.");
    notice(await copyText(target) === "copied" ? "Conversation ID copied." : "Clipboard access denied.");
  }
  const owner = kind === "bot" && has("private-chat-archive") && ownedBots().find(bot => bot.id === id);
  const groupOwner = kind === "group" && has("group-disband") && overview.groups.find(g => g.id === id && g.ownerId === overview.user.id);
  const pref = rowPreferences.get(id);
  const read = unread.has(id);
  return [
    { label: read ? "Mark as read" : "Mark as unread", run() {
      if (read) { marked.delete(id); unread.delete(id); }
      else { marked.add(id); unread.set(id, "unread"); }
      paintActivity();
    } },
    { label: pref?.pinned ? "Unpin" : "Pin", run: () => updateRow(id, { pinned: !pref?.pinned, hidden: false }) },
    { label: pref?.hidden ? "Show in sidebar" : "Hide from sidebar", run: () => updateRow(id, { hidden: !pref?.hidden }) },
    { label: "Move to", children: sectionChoices(id), run() {} },
    { label: "Copy conversation ID", run: () => void copy().catch(() => notice("Conversation unavailable.")) },
    { label: "New window", run: () => window.open(chatRouteHash({ kind, id, conversationId }), "_blank", "noopener") },
    ...(owner && conversationId ? [{ label: "Delete conversation", danger: true, run: () => void archivePrivateChat(id, conversationId) }] : []),
    ...(owner ? [{ label: "Delete Bot", danger: true, run: () => void archivePrivateChat(id) }] : []),
    ...(groupOwner ? [{ label: "Disband group", danger: true, run: () => void disbandGroup(id) }] : []),
  ];
});

function paintActivity() {
  const visible = focusedTab && !document.hidden;
  if (visible && thread && !marked.has(thread.id) && !document.querySelector(".layout.nav-open")) unread.delete(thread.id);
  const total = inbox.length + unread.size;
  document.title = (!visible || marked.size) && total ? `(${total}) ${appTitle}` : appTitle;
  const active = working.size ? new Set([...working.values()].map(item => item.row)) : undefined;
  const pending = pendingRows.size ? new Set(pendingRows.values()) : undefined;
  const descriptions = { pending: "Needs attention", failed: "Failed or interrupted", working: "Working", unread: "Unread reply" };
  for (const button of document.querySelectorAll<HTMLButtonElement>('#nav-items [data-cmd="select"]')) {
    const id = button.dataset.id!;
    const state = pending?.has(id) ? "pending" : unread.get(id) === "failed" ? "failed"
      : active?.has(id) ? "working" : unread.get(id);
    if (state) {
      if (button.dataset.activity !== state) button.dataset.activity = state;
      const desc = descriptions[state];
      if (button.getAttribute("aria-description") !== desc) button.setAttribute("aria-description", desc);
    } else {
      if ("activity" in button.dataset) delete button.dataset.activity;
      const snippet = button.querySelector<HTMLElement>(".nav-label")?.dataset.preview;
      if (snippet) {
        if (button.getAttribute("aria-description") !== snippet) button.setAttribute("aria-description", snippet);
      } else if (button.hasAttribute("aria-description")) {
        button.removeAttribute("aria-description");
      }
    }
  }
}

function trackRun(run: Run) {
  if (working.has(run.id) || isDone(run.state) || (settled.get(run.id) ?? -1) >= (run.attempt ?? 0)) return;
  const row = run.groupId ?? run.botId;
  // Follow only outstanding tasks. Their conversation feed closes on navigation.
  const { id, attempt } = run;
  const feed = observeEvents<RunEvent>(`/api/runs/${segment(id)}/events`, 0, event => {
    if (event.type !== "run.state_changed" || (event.attempt ?? 0) < (attempt ?? 0) || !isDone(event.state)) return;
    if (working.get(id)?.feed !== feed) return;
    feed.close();
    working.delete(id);
    settled.set(id, event.attempt ?? 0);
    if (settled.size > 256) settled.delete(settled.keys().next().value!);
    if (event.state !== "cancelled") unread.set(row, event.state === "succeeded" ? "unread" : "failed");
    if (thread?.id !== row) {
      snippets.delete(row);
      refreshSnippets();
    }
    paintActivity();
  }, state => {
    if (state === "unavailable") {
      working.delete(id);
      paintActivity();
    }
  });
  working.set(id, { row, feed });
  paintActivity();
}

function locateActions(items: ActionRequest[]) {
  for (const id of pendingRows.keys()) if (!items.some(item => item.id === id)) pendingRows.delete(id);
  for (const item of items) {
    if (pendingRows.has(item.id)) continue;
    const known = working.get(item.runId)?.row;
    if (known) pendingRows.set(item.id, known);
    else void api<Run>(`/api/runs/${segment(item.runId)}`).then(run => {
      if (!inbox.some(action => action.id === item.id)) return;
      pendingRows.set(item.id, run.groupId ?? run.botId);
      trackRun(run);
      paintActivity();
    }).catch(() => { /* Never guess that an unscoped action belongs to a private chat. */ });
  }
}

function clearActivity() {
  for (const item of working.values()) item.feed.close();
  working.clear();
  settled.clear();
  pendingRows.clear();
  unread.clear();
  marked.clear();
  dismissNavigationMenu();
  visibleRows.disconnect();
  snippets.clear();
  groupFaces.clear();
  document.title = appTitle;
}
window.addEventListener("focus", () => { focusedTab = true; paintActivity(); });
window.addEventListener("blur", () => { focusedTab = false; paintActivity(); });
document.addEventListener("visibilitychange", paintActivity);

const enabledLinks = () => ({ connections: canOpenApps(), usage: has("model-usage"), trajectory: has("run-trajectory") });

const groupFaces = new Map<string, GroupMember[]>();

function groupIcon(id: string, name: string) {
  const members = groupFaces.get(id);
  if (!members || members.length < 2) return avatar(name, "group");
  const faces = members.map(member => avatar(member.name, member.kind,
    member.kind === "bot" && member.hasAvatar ? `/api/groups/${segment(id)}/bots/${segment(member.id)}/avatar` : undefined));
  return `<span aria-hidden="true" class="avatar group collage">${faces.join("")}</span>`;
}

function updateFaces(id: string, members: GroupMember[]) {
  const group = overview.groups.find(group => group.id === id);
  if (!group) return;
  groupFaces.set(id, members.slice(0, 4));
  const icon = document.querySelector<HTMLElement>(`#nav-items [data-cmd="select"][data-id="${CSS.escape(id)}"] > .avatar`);
  if (icon) icon.outerHTML = groupIcon(id, group.name);
  if (thread?.kind === "group" && thread.id === id) {
    const headIcon = document.querySelector<HTMLElement>(".workspace-name > .avatar");
    if (headIcon) headIcon.outerHTML = groupIcon(id, group.name);
  }
}

type Snippet = { id?: string; text: string; conversationId?: string };
const snippets = new Map<string, Snippet>();
function rowDraft(id: string) {
  return [...drafts].reverse().find(([, draft]) => draft.row === id && (draft.input.trim() || draft.references.length || draft.quote));
}

function excerpt(text: string) {
  return text.replace(/\s+/gu, " ").trim().slice(0, 160).toWellFormed();
}

function previewThread(current: Thread) {
  const messages = [...current.messages.values()];
  const last = current.kind === "group" ? groupPreview(messages) : messages.at(-1);
  showSnippet(current.id, { id: last?.id, text: last?.text ?? "", conversationId: current.conversationId });
}

function showSnippet(id: string, value?: Snippet) {
  if (value) snippets.set(id, { ...value, text: excerpt(value.text) });
  const row = document.querySelector<HTMLElement>(`#nav-items [data-cmd="select"][data-id="${CSS.escape(id)}"]`);
  if (!row) return;
  const draft = rowDraft(id)?.[1];
  const last = snippets.get(id);
  const state = messageState();
  const shown = !last?.id || state.hidden.has(last.id) ? "" : state.edited.get(last.id) ?? last.text;
  const text = excerpt(draft ? "Draft: " + (draft.input.trim() || draft.references[0]?.name || "Quote reply") : shown);
  const label = row.querySelector<HTMLElement>(".nav-label")!;
  if (text) {
    if (label.dataset.preview !== text) label.dataset.preview = text;
  } else if ("preview" in label.dataset) {
    delete label.dataset.preview;
  }
  if (row.dataset.activity) return;
  if (text) {
    if (row.getAttribute("aria-description") !== text) row.setAttribute("aria-description", text);
  } else if (row.hasAttribute("aria-description")) {
    row.removeAttribute("aria-description");
  }
}

let threadLoading = 0;
const MAX_CONCURRENT_SNIPPETS = 2;
let activeSnippetFetches = 0;
const pendingSnippetQueue = new Map<string, { target: HTMLElement; kind: string }>();
const pendingSnippetApplies = new Map<string, { target: HTMLElement; value: Snippet; members?: GroupMember[] }>();
let snippetApplyFrame: number | undefined;

function flushPendingSnippets() {
  snippetApplyFrame = undefined;
  for (const [id, { target, value, members }] of pendingSnippetApplies) {
    if (!target.isConnected || snippets.has(id) || id === thread?.id) continue;
    showSnippet(id, value);
    if (members) updateFaces(id, members);
  }
  pendingSnippetApplies.clear();
}

function drainSnippetQueue() {
  if (threadLoading > 0) return;
  while (activeSnippetFetches < MAX_CONCURRENT_SNIPPETS && pendingSnippetQueue.size > 0) {
    const first = pendingSnippetQueue.entries().next().value as [string, { target: HTMLElement; kind: string }];
    pendingSnippetQueue.delete(first[0]);
    const [id, { target, kind }] = first;
    if (!target.isConnected || snippets.has(id) || id === thread?.id) continue;
    activeSnippetFetches++;
    void api<Snippet & { members?: GroupMember[] }>(`/api/sidebar/${kind}/${segment(id)}`).then(({ members, ...value }) => {
      if (!target.isConnected || snippets.has(id) || id === thread?.id) return;
      pendingSnippetApplies.set(id, { target, value, members });
      if (snippetApplyFrame === undefined) snippetApplyFrame = requestAnimationFrame(flushPendingSnippets);
    }).catch(() => { /* A missing preview must not block navigation. */ }).finally(() => {
      activeSnippetFetches--;
      drainSnippetQueue();
    });
  }
}

const visibleRows = new IntersectionObserver(entries => {
  for (const { target, isIntersecting } of entries) {
    if (!isIntersecting || !target.isConnected) continue;
    visibleRows.unobserve(target);
    const { id, kind } = (target as HTMLElement).dataset;
    if (!id || !kind || id === thread?.id || snippets.has(id)) continue;
    pendingSnippetQueue.set(id, { target: target as HTMLElement, kind });
  }
  drainSnippetQueue();
});

function refreshSnippets() {
  visibleRows.disconnect();
  pendingSnippetQueue.clear();
  for (const row of document.querySelectorAll<HTMLElement>('#nav-items [data-cmd="select"]')) {
    showSnippet(row.dataset.id!);
    visibleRows.observe(row);
  }
}

function computeNavStructureKey() {
  const bots = overview.bots.map(b => `${b.id}\0${b.name}\0${b.hasAvatar ? 1 : 0}\0${b.profileVersion ?? 0}`).join("\x1f");
  const groups = overview.groups.map(g => `${g.id}\0${g.name}`).join("\x1f");
  const flags = `${has("direct-runs") ? 1 : 0}${has("group-chat") ? 1 : 0}`;
  return `${flags}\x1e${bots}\x1e${groups}`;
}

function drawNavUtilities(force = false) {
  const utilities = document.querySelector<HTMLElement>("#nav-utilities");
  if (!utilities) return;
  const showAutomations = has("schedules") || has("webhooks") || has("connector-triggers");
  const nextKey = `${showAutomations ? 1 : 0}:${inbox.length}`;
  if (!force && utilities.childElementCount > 0 && navUtilitiesKey === nextKey) return;
  navUtilitiesKey = nextKey;
  utilities.innerHTML = `
    <button class="nav-item utility" type="button" data-cmd="inbox">${navIcon('M3 13l3-9h12l3 9v6H3z M3 13h5l2 3h4l2-3h5')}<span>Needs attention</span>
      ${inbox.length ? `<span class="badge">${inbox.length}</span>` : ""}</button>
      ${showAutomations ? `<button class="nav-item utility" data-cmd="automations" type="button">${navIcon('M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0 M12 7v5l3 2')}Automations</button>` : ""}
    `;
}

function drawNav(force = true) {
  const nextKey = computeNavStructureKey();
  const navItems = document.querySelector<HTMLElement>("#nav-items");
  if (!force && navItems && navItems.childElementCount > 0 && navStructureKey === nextKey) {
    const selectedId = thread?.id;
    for (const button of navItems.querySelectorAll<HTMLElement>('[data-cmd="select"]')) {
      const next = button.dataset.id === selectedId ? "page" : "false";
      if (button.getAttribute("aria-current") !== next) button.setAttribute("aria-current", next);
    }
    drawNavUtilities(false);
    paintActivity();
    return;
  }
  navStructureKey = nextKey;
  const focused = document.activeElement instanceof HTMLButtonElement && document.activeElement.closest("#navigation")
    ? document.activeElement.dataset : undefined;
  const focusedMore = document.activeElement?.classList.contains("nav-more");
  const collection = (items: Pick<Bot, "id" | "name" | "hasAvatar" | "profileVersion">[], kind: Selection["kind"]) => items.map((item) => `
    <div class="nav-row"><button class="nav-item" aria-label="${h(item.name)}" type="button" data-cmd="select" data-kind="${kind}" data-id="${h(item.id)}"
        data-search-name="${h(item.name.toLocaleLowerCase())}"
        aria-current="${thread?.id === item.id ? "page" : "false"}">${kind === "group" ? groupIcon(item.id, item.name) : avatar(item.name, kind, botAvatarUrl(item))}<span class="nav-label" title="${h(item.name)}">${h(item.name)}</span></button>
    <button class="nav-more icon-button" data-id="${h(item.id)}" aria-haspopup="menu" aria-label="Actions for ${h(item.name)}" type="button">⋯</button></div>
  `).join("");
  $("#nav-items").innerHTML = `
    ${has("direct-runs") ? `<section aria-label="Bot">${collection(overview.bots, "bot")}</section>` : ""}
    ${has("group-chat") ? `<section aria-label="Group chat">${collection(overview.groups, "group")}</section>` : ""}
    <div id="message-matches" aria-live="polite"></div>
    <p class="nav-no-match" id="navigation-no-match" role="status" hidden>No matching Bots or groups.</p>`;
  drawNavUtilities(true);
  organizeRows();
  refreshSnippets();
  paintActivity();
  filterNavigation();
  if (focusedMore && focused?.id) {
    document.querySelector<HTMLElement>(`#nav-items .nav-row:not([hidden]) .nav-more[data-id="${CSS.escape(focused.id)}"]`)?.focus({ preventScroll: true });
  } else if (focused?.cmd) {
    const replacement = [...document.querySelectorAll<HTMLButtonElement>("#navigation button[data-cmd]")]
      .find((button) => !button.hidden && button.dataset.cmd === focused.cmd && button.dataset.id === focused.id
        && button.dataset.kind === focused.kind);
    replacement?.focus({ preventScroll: true });
  }
}

const botExamples = [
  { name: "Meeting notes", hint: "Turn notes into action items",
    instructions: "Summarize meeting notes into decisions, open questions and next steps. Include owners and deadlines only when stated." },
  { name: "Research partner", hint: "Compare sources and evidence",
    instructions: "Compare the sources I provide. Summarize the evidence, cite the source for each claim and flag what remains uncertain." },
  { name: "Writing coach", hint: "Polish a draft in your voice",
    instructions: "Edit my draft for clarity and tone while keeping my voice and the original facts. Explain the most important edits." },
];

function exampleCards() {
  return `<div class="bot-examples">${botExamples.map(({ name, hint }, index) =>
    `<button type="button" data-example="${index}">${avatar(name)}
      <span><strong>${h(name)}</strong><small>${h(hint)}</small></span></button>`).join("")}</div>`;
}

function emptyWorkspace() {
  dismissNavigationMenu();
  $("#workspace").innerHTML = `<header class="workspace-heading"><button class="icon-button mobile-nav" data-cmd="navigation" aria-label="Open navigation" aria-controls="navigation" aria-expanded="false">☰</button><h1>Chat</h1></header>
    <div class="empty welcome">${brand}<h2>Start a conversation</h2>
      <p>${has("direct-runs") ? "Create a Bot and tell it how you want it to help." : "Create a group to bring your team together."}</p>
      <div class="actions">
        ${has("direct-runs") ? '<button class="primary" type="button" data-cmd="new-bot">New Bot</button>' : ""}
        ${has("group-chat") ? '<button type="button" data-cmd="new-group">New group</button>' : ""}
      </div>
      ${has("direct-runs") ? `<section><h3>Start from a template</h3>${exampleCards()}</section>` : ""}</div>`;
  for (const card of document.querySelectorAll<HTMLButtonElement>(".welcome [data-example]")) {
    card.onclick = () => newEntry("bot", botExamples[Number(card.dataset.example)]);
  }
}

async function select(selection: Selection, history: "push" | "replace" = "replace") {
  const epoch = ++generation;
  let previousEvents = pendingOldEvents;
  pendingOldEvents = undefined;
  if (thread) {
    thread.upload?.abort();
    if (thread.events) {
      previousEvents?.close();
      previousEvents = thread.events;
      thread.events = undefined;
    }
    clearTimeout(thread.reload);
    thread.reload = undefined;
    clearTimeout(thread.liveStepTimer);
    thread.liveStepTimer = undefined;
    if (thread.previewFrame !== undefined) {
      cancelAnimationFrame(thread.previewFrame);
      thread.previewFrame = undefined;
    }
    if (thread.previewTimer !== undefined) {
      clearTimeout(thread.previewTimer);
      thread.previewTimer = undefined;
    }
    thread.pendingPreviewRuns.clear();
    const field = document.querySelector<HTMLTextAreaElement>("#message-text");
    if (field && !field.disabled) {
      if (field.value || thread.references.size || thread.quote || thread.mentions.size) saveDraft(thread, field.value);
      else drafts.delete(draftId(thread));
    }
  }
  pendingOldEvents = previousEvents;
  let target = (selection.kind === "bot" ? overview.bots : overview.groups).find(({ id }) => id === selection.id);
  if (!target) {
    try {
      overview = await api<Overview>("/api/overview");
    } catch { /* keep cached overview */ }
    if (epoch !== generation) return;
    target = (selection.kind === "bot" ? overview.bots : overview.groups).find(({ id }) => id === selection.id);
  }
  if (!target) {
    pendingOldEvents?.close();
    pendingOldEvents = undefined;
    return emptyWorkspace();
  }
  const current: Thread = {
    ...selection, name: target.name, conversations: [], members: [], mentions: new Set(), handoff: "", before: null,
    messages: new Map(), runs: new Map(), source: new Map(), invitations: new Map(), artifacts: new Map(), pendingDeliveries: new Map(),
    refreshingRuns: new Set(), retryableHandoffs: new Set(), expiredApprovals: new Map(), fetchingExpiredApprovals: new Set(), references: new Map(),
    pendingLinkedMessageId: selection.messageId, privateRefresh: 0,
    steps: new Map(), expandedSteps: new Set(), liveStepFetching: new Set(),
    pendingOutput: new Map(), pendingPreviewRuns: new Set(), lastPreviewFlush: 0, lastRenderedPreview: new Map(), renderedTurns: new Map(),
  };
  marked.delete(current.id);
  thread = current;
  const mobileSelection = $(".layout").classList.contains("nav-open");
  setNavigationOpen(false);
  drawNav(false);
  drawWorkspace(current);
  if (mobileSelection) document.querySelector<HTMLButtonElement>(".mobile-nav")?.focus({ preventScroll: true });
  $("#chat-log").innerHTML = `<div class="empty">Loading conversation…</div>`;
  threadLoading++;
  try {
    if (current.kind === "bot") {
      const path = `/api/bots/${segment(current.id)}/conversations`;
      const cachedConversations = botConversationsCache.get(current.id);
      const predictedId = current.conversationId ?? getPredictedConversationId(current.id);
      let cursor: number | undefined;
      if (predictedId) {
        current.conversationId = predictedId;
        if (cachedConversations) current.conversations = cachedConversations;
        applyHistory(current, history);
        $<HTMLTextAreaElement>("#message-text").value = draftText(current);
        drawReferences(current);
        const [conversations, prefetchedCursor] = await Promise.all([
          api<Conversation[]>(path),
          refreshPrivate(current, true).catch((err) => {
            // If the predicted conversation no longer exists, let the conversations check handle 404 or fallback.
            if (err instanceof ChatError && err.status === 404) return undefined;
            throw err;
          }),
        ]);
        if (epoch !== generation) return;
        current.conversations = conversations;
        botConversationsCache.set(current.id, conversations);
        rememberConversationId(current.id, conversations[0]?.id);
        const exact = conversations.find(({ id }) => id === selection.conversationId);
        if (selection.conversationId && !exact) throw new ChatError(404, "conversation_not_found");
        const existing = exact ?? conversations[0];
        const conversation = existing ?? await api<Conversation>(path, { reuseExisting: true });
        if (epoch !== generation) return;
        if (!existing) {
          current.conversations = [conversation];
          botConversationsCache.set(current.id, current.conversations);
        rememberConversationId(current.id, current.conversations[0]?.id);
        }
        if (conversation.id !== predictedId || prefetchedCursor === undefined) {
          current.conversationId = conversation.id;
          applyHistory(current, history);
          $<HTMLTextAreaElement>("#message-text").value = draftText(current);
          drawReferences(current);
          cursor = await refreshPrivate(current, true);
        } else {
          cursor = prefetchedCursor;
          drawHeader(current);
        }
        if (thread === current) subscribe(current, `/api/conversations/${segment(conversation.id)}/events`, cursor);
      } else {
        current.conversations = await api(path);
        if (epoch !== generation) return;
        const exact = current.conversations.find(({ id }) => id === current.conversationId);
        if (current.conversationId && !exact) throw new ChatError(404, "conversation_not_found");
        const existing = exact ?? current.conversations[0];
        const conversation = existing ?? await api<Conversation>(path, { reuseExisting: true });
        if (epoch !== generation) return;
        if (!existing) current.conversations = [conversation];
        botConversationsCache.set(current.id, current.conversations);
        rememberConversationId(current.id, current.conversations[0]?.id);
        current.conversationId = conversation.id;
        applyHistory(current, history);
        $<HTMLTextAreaElement>("#message-text").value = draftText(current);
        drawReferences(current);
        cursor = await refreshPrivate(current, true);
        if (thread === current) subscribe(current, `/api/conversations/${segment(conversation.id)}/events`, cursor);
      }
    } else {
      const path = `/api/groups/${segment(current.id)}`;
      const [page, members] = await Promise.all([
        api<GroupChatPage>(`${path}/chat`),
        api<GroupMember[]>(`${path}/members`),
      ]);
      if (epoch !== generation) return;
      current.members = members;
      loadPage(current, page);
      applyHistory(current, history);
      $<HTMLTextAreaElement>("#message-text").value = draftText(current);
      pruneMentions(current);
      drawHeader(current);
      drawMentions(current);
      drawLog(current);
      const runs = Array.from(current.runs.values());
      void refreshArtifacts(current, [...new Set([...runs.slice(-8).map(({ id }) => id), ...current.pendingDeliveries.keys()])]);
      for (const run of runs.slice(0, -8)) {
        if (handoffEndedEarly(run)) void refreshGroupRun(current, run.id);
      }
      subscribe(current, `${path}/events`, page.eventCursor);
    }
    if (thread === current) {
      const field = $<HTMLTextAreaElement>("#message-text");
      field.disabled = false;
      updateSendButton(current);
      const attach = document.querySelector<HTMLButtonElement>("#attach-files");
      if (attach) attach.disabled = false;
      if (current.pendingLinkedMessageId) {
        const linkedId = current.pendingLinkedMessageId;
        current.pendingLinkedMessageId = undefined;
        await openLinkedMessage(current, linkedId);
      } else if (!mobileSelection
        && !matchMedia("(pointer: coarse)").matches && !matchMedia("(max-width: 730px)").matches
        && !document.querySelector("dialog[open], .nav-menu")) {
        const active = document.activeElement;
        if (!active || active === document.body || active.closest("#workspace") || active.matches('#nav-items button[data-cmd="select"]')) {
          field.focus({ preventScroll: true });
        }
      }
    }
  } catch (error) {
    if (thread === current) {
      if (thread === current) {
      pendingOldEvents?.close();
      pendingOldEvents = undefined;
    }
    $("#chat-log").innerHTML = `<div class="empty"><p>${h(errorMessage(error))}</p>
        <button data-cmd="refresh-thread" type="button">Retry</button></div>`;
    }
  } finally {
    threadLoading = Math.max(0, threadLoading - 1);
    drainSnippetQueue();
  }
}

let lastHashNavigation = "";

function applyHistory(current: Thread, mode: "push" | "replace") {
  const next = chatRouteHash(current, current.pendingLinkedMessageId);
  if (next === location.hash) { lastHashNavigation = next; return; }
  if (mode === "push") history.pushState(null, "", next);
  else history.replaceState(null, "", next);
  lastHashNavigation = next;
}

function drawWorkspace(current: Thread) {
  dismissNavigationMenu();
  $("#workspace").innerHTML = `<header class="workspace-heading"><div class="workspace-name">
    <button class="icon-button mobile-nav" type="button" data-cmd="navigation" aria-label="Open navigation" aria-controls="navigation" aria-expanded="false">☰</button>
    ${threadAvatar(current)}<div class="workspace-title"><h1 title="${h(current.name)}">${h(current.name)}</h1><span id="connection-state" class="muted" data-status="reconnecting">Connecting</span></div></div>
    <div id="workspace-controls" class="actions"></div></header>
    <div class="chat-stage">
      <div id="chat-log" class="chat-log" aria-label="Chat history"></div>
      <button type="button" id="jump-to-bottom" class="jump-to-bottom" aria-label="Scroll to bottom" title="Scroll to bottom" hidden><span aria-hidden="true">↓</span></button>
      <div id="workspace-drop-overlay" class="workspace-drop-overlay" aria-hidden="true" hidden><span>Drop files to attach</span></div>
    </div>
    <footer class="composer-wrap"><form id="composer" class="composer">
      <div id="composer-quote" class="composer-quote" hidden></div>
      <textarea name="input" id="message-text" rows="1" disabled maxlength="${hostExecutionInputLimit}" aria-label="Message" placeholder="${current.kind === "bot" ? "Message " + h(current.name) : "Message the group"}"></textarea>
      <div id="composer-files" class="actions" hidden></div>
      <div class="composer-actions"><div class="actions">
        ${has("artifact-uploads") ? '<input id="attachment-picker" type="file" multiple hidden>' : ""}
        <button id="attach-files" type="button" hidden disabled><span aria-hidden="true">+</span></button>
        ${current.kind === "group" ? `<button id="mention-bot" type="button" class="icon-button" hidden
          aria-haspopup="listbox" aria-expanded="false" aria-label="Add a Bot mention" title="Add a Bot mention">@</button>` : ""}
        <div id="mention-controls"></div></div>
        <div class="actions">
          <button type="submit" id="steer-message" hidden title="Adjust the current task at its next step">Steer</button>
          <button type="button" id="stop-message" data-cmd="cancel" aria-label="Stop task" title="Stop task" hidden></button>
          <button class="primary" id="send-message" type="submit" disabled><span>Send</span> <span aria-hidden="true">↑</span></button>
        </div>
      </div></form></footer>`;
  drawHeader(current);
  const bot = current.kind === "bot" && !overview.bots.find(({ id }) => id === current.id)?.shared;
  mountInspector({
    bot: () => overview.bots.find(({ id }) => id === current.id), features: overview.features, bots: ownedBots,
    groups: () => overview.groups, automationActions: automationActions, canConnect: canOpenApps,
    fileLink: (file) => fileLink(file, has("artifact-uploads")), saved: profileChanged,
    reference: (file) => { if (thread === current && referenceArtifact(current, file)) $("#message-text").focus(); },
  }, bot ? current.id : undefined);
  const composer = $<HTMLFormElement>("#composer");
  const input = $<HTMLTextAreaElement>("#message-text");
  async function runComposerOperation(operation: () => Promise<void>) {
    if (composer.getAttribute("aria-busy") === "true") return;
    composer.setAttribute("aria-busy", "true");
    updateSendButton(current);
    try { await operation(); }
    catch (error) { if (thread === current) noticeError(error); }
    finally {
      composer.removeAttribute("aria-busy");
      updateSendButton(current);
    }
  }
  composer.onsubmit = (event) => {
    event.preventDefault();
    const primary = $<HTMLButtonElement>("#send-message", composer);
    const submitter = event.submitter instanceof HTMLButtonElement ? event.submitter : primary;
    if (primary.disabled || submitter.disabled || submitter.hidden) return;
    const steerIfActive = submitter.value === "steer";
    const answer = current.kind === "bot" && submitter === primary && steerIfActive ? composerQuestion(current) : undefined;
    const queue = current.kind === "bot" && submitter !== primary && !steerIfActive;
    void runComposerOperation(() => send(current, steerIfActive, queue ? null : answer?.id));
  };
  let snippetFrame: number | undefined;
  input.oninput = () => {
    updateSendButton(current);
    if (thread === current) {
      const hadDraft = drafts.has(draftId(current));
      if (input.value || current.references.size || current.quote || current.mentions.size) saveDraft(current, input.value);
      else drafts.delete(draftId(current));
      // Show a new draft and restore the last reply immediately. Batch edits within a draft.
      if (!hadDraft || !input.value) {
        if (snippetFrame !== undefined) cancelAnimationFrame(snippetFrame);
        snippetFrame = undefined;
        showSnippet(current.id);
        return;
      }
      snippetFrame ??= requestAnimationFrame(() => {
        snippetFrame = undefined;
        showSnippet(current.id);
      });
    }
  };
  const picker = composer.querySelector<HTMLInputElement>("#attachment-picker");
  const button = $<HTMLButtonElement>("#attach-files", composer);
  button.onclick = () => {
    const handoff = composer.querySelector<HTMLSelectElement>("#handoff");
    if (!handoff) return picker?.click();
    showNavigationMenu(button, [
      ...(picker ? [{ label: "Attach files", run: () => picker.click() }] : []),
      { label: "Handoff Bot", run: () => handoff.focus() },
    ]);
  };
  syncComposerActions();
  if (picker) {
    const addFiles = (files: File[]) => {
      if (!files.length || button.disabled) return;
      void runComposerOperation(async () => {
        const upload = current.upload = new AbortController();
        button.style.width = button.getBoundingClientRect().width + "px";
        button.disabled = true;
        button.setAttribute("aria-label", "Uploading…");
        $("span", button).textContent = "…";
        try {
          await uploadAttachments(files, current.references.size, (file) => {
            current.references.set(file.id, file);
            if (thread === current) drawReferences(current);
            saveDraft(current, input.value);
          }, { groupId: current.kind === "group" ? current.id : undefined, signal: upload.signal });
        } catch (error) {
          if (!upload.signal.aborted) throw error;
        } finally {
          current.upload = undefined;
          button.disabled = false;
          if (current === thread) syncComposerActions();
          $("span", button).textContent = "+";
          button.style.removeProperty("width");
        }
      });
    };
    picker.onchange = () => {
      const files = Array.from(picker.files ?? []);
      picker.value = "";
      addFiles(files);
    };
    const workspace = $("#workspace");
    const dropOverlay = document.querySelector<HTMLElement>("#workspace-drop-overlay");
    let dragDepth = 0;
    const setDropActive = (active: boolean) => {
      workspace.classList.toggle("drop-active", active);
      if (dropOverlay) dropOverlay.hidden = !active;
    };
    const clearDrop = () => { dragDepth = 0; setDropActive(false); };
    workspace.ondragenter = (event) => {
      if (button.disabled || !event.dataTransfer?.types.includes("Files")) return;
      event.preventDefault();
      dragDepth++;
      setDropActive(true);
    };
    workspace.ondragover = (event) => {
      if (button.disabled || !event.dataTransfer?.types.includes("Files")) return;
      event.preventDefault();
      if (event.dataTransfer) event.dataTransfer.dropEffect = "copy";
    };
    workspace.ondragleave = (event) => {
      if (!dragDepth) return;
      if (event.relatedTarget instanceof Node && workspace.contains(event.relatedTarget)) return;
      dragDepth = Math.max(0, dragDepth - 1);
      if (dragDepth === 0) setDropActive(false);
    };
    workspace.ondrop = (event) => {
      clearDrop();
      const files = Array.from(event.dataTransfer?.files ?? []);
      if (!files.length) return;
      event.preventDefault();
      addFiles(files);
    };
    input.onpaste = (event) => addFiles(Array.from(event.clipboardData?.files ?? []));
  }
  const chatLog = $("#chat-log");
  // Let the preview take its natural shape after loading, preserving the
  // reader's position if a delayed image above the viewport changes height.
  function sizeReplyImage(event: Event) {
    const img = event.target;
    if (!(img instanceof HTMLImageElement)) return;
    const card = img.closest(".reply-image");
    if (!card) return;
    const following = atLogEnd(chatLog);
    const before = card.getBoundingClientRect();
    const above = before.bottom <= chatLog.getBoundingClientRect().top;
    const top = chatLog.scrollTop;
    card.classList.add(img.naturalWidth ? "loaded" : "unavailable");
    if (img.clientWidth < 128 || img.clientHeight < 80) card.classList.add("small");
    if (following) followLogEnd(chatLog);
    else if (above) chatLog.scrollTop = top + card.getBoundingClientRect().height - before.height;
  }
  chatLog.addEventListener("load", sizeReplyImage, true);
  chatLog.addEventListener("error", sizeReplyImage, true);
  const jumpButton = document.querySelector<HTMLButtonElement>("#jump-to-bottom");
  let jumpScrollFrame: number | undefined;
  chatLog.addEventListener("scroll", () => {
    if (jumpScrollFrame !== undefined) return;
    jumpScrollFrame = requestAnimationFrame(() => {
      jumpScrollFrame = undefined;
      updateJumpToBottom();
    });
  }, { passive: true });
  if (jumpButton) {
    jumpButton.onclick = () => {
      chatLog.scrollTo({ top: chatLog.scrollHeight, behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth" });
      jumpButton.hidden = true;
      if (!matchMedia("(pointer: coarse)").matches && !input.disabled) input.focus({ preventScroll: true });
    };
  }
  const suggest = current.kind === "group" ? mentionPicker(current, input) : undefined;
  input.onkeydown = (event) => {
    if (event.isComposing || event.keyCode === 229) return;
    if (suggest?.(event.key)) {
      event.preventDefault();
      event.stopPropagation();
      return;
    }
    if (sendsMessage(event) && !$<HTMLButtonElement>("#send-message").disabled) {
      event.preventDefault();
      const steer = $<HTMLButtonElement>("#steer-message", composer);
      const adjust = !steer.disabled && singleGroupSpeaker(current);
      composer.requestSubmit(adjust ? steer : undefined);
    }
  };
}

function applyGroupName(current: Thread, name: string) {
  const group = overview.groups.find(g => g.id === current.id);
  if (!group || thread !== current || current.kind !== "group") return;
  if (group.name === name && current.name === name) return;
  group.name = current.name = name;
  drawNav();
  const heading = $(".workspace-name h1");
  heading.textContent = heading.title = name;
  $(".workspace-name .avatar").outerHTML = threadAvatar(current);
  const input = document.querySelector<HTMLInputElement>("#group-profile input");
  if (input) {
    if (input.value === input.defaultValue) input.value = name;
    input.defaultValue = name;
  }
  if (!current.messages.size) drawLog(current);
}

function drawHeader(current: Thread) {
  const node = $("#workspace-controls");
  const shared = overview.bots.find(({ id }) => id === current.id)?.shared;
  const history = current.conversations.length > 1 ? current.conversations.map(({ id, preview }, index) => {
    const title = preview?.trim() || `Conversation ${current.conversations.length - index}`;
    const label = title.length > 54 ? title.slice(0, 54).toWellFormed() + "…" : title;
    return `<option value="${h(id)}" ${id === current.conversationId ? "selected" : ""}>${h(label)}</option>`;
  }).join("") : "";
  const settingsButton = `<button type="button" data-cmd="${current.kind}-settings" title="Settings" aria-label="Settings">${navIcon("M12 9a3 3 0 1 0 0 6 3 3 0 1 0 0-6 M10 3h4l.7 2.4 2 .9 2.3-1.1 2 3.5-2 1.8v3l2 1.8-2 3.5-2.3-1.1-2 .9L14 21h-4l-.7-2.4-2-.9L5 18.8l-2-3.5 2-1.8v-3L3 8.7l2-3.5 2.3 1.1 2-.9z")}<span class="ctrl-label">Settings</span></button>`;
  const memberCount = current.members.length ? ` · ${current.members.length}` : "";
  const markup = current.kind === "group"
    ? `<button type="button" data-cmd="group-files" title="Group files" aria-label="Group files">
        ${navIcon("M3 7V5a1 1 0 0 1 1-1h5l2 3h9a1 1 0 0 1 1 1v10a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7z")}<span class="ctrl-label">Files</span></button>
      <button type="button" data-cmd="members" title="Members" aria-label="Members${memberCount}">
        ${navIcon("M13 8a4 4 0 1 1-8 0 4 4 0 1 1 8 0 M2 20v-1a5 5 0 0 1 5-5h4a5 5 0 0 1 5 5v1 M16 4.5a3.7 3.7 0 0 1 0 7 M18 14.5a5 5 0 0 1 4 5V20")}
        <span class="ctrl-label">Members</span>${current.members.length ? `<span class="ctrl-count">${current.members.length}</span>` : ""}</button>
      ${has("group-settings") ? settingsButton : ""}`
    : `${history ? `<select id="conversation-picker" aria-label="Private chat history">${history}</select>` : ""}
      <button type="button" data-cmd="new-conversation" title="New conversation" aria-label="New conversation"${current.conversationId ? "" : " disabled"}>
        ${navIcon("M12 5v14 M5 12h14")}<span class="ctrl-label">New chat</span></button>
      ${!shared && !harnessOf(current.id) && has("bot-computer") ? desktopButton(current.id, current.name) : ""}
      ${shared ? '<span class="status">Shared Bot</span>' : settingsButton}
      ${!shared && has("workspace-admin") ? `<button type="button" data-share-bot title="Share" aria-label="Share">${navIcon("M4 12v7a1 1 0 0 0 1 1h14a1 1 0 0 0 1-1v-7 M16 6l-4-4-4 4 M12 2v13")}<span class="ctrl-label">Share</span></button>` : ""}
      ${inspectorButton(!!shared)}`;
  if (workspaceHeaders.get(node) === markup) return;
  workspaceHeaders.set(node, markup);
  node.innerHTML = markup;
  const picker = node.querySelector<HTMLSelectElement>("#conversation-picker");
  if (picker) picker.onchange = () => void select({ kind: "bot", id: current.id, conversationId: picker.value }, "push");
}

const mentionLimit = 8;

type ReplyMode = "parallel" | "sequential";

// Use the same grammar as the standard router. An explicit selection never
// silently expands to include addresses found in the message body.
function groupPlan(current: Thread, text: string) {
  const selected = [...current.mentions];
  // Streaming progress updates the send controls without changing the draft.
  const explicit = !!selected.length || !!current.mentionsOnly || !current.standardAddresses;
  let cached = current.parsedAddresses;
  if (!cached || cached.text !== text || cached.explicit !== explicit || cached.members !== current.members) {
    const members = current.members;
    const plan = groupAddressPlan(text, members.filter(m => m.kind === "bot"), "user", explicit);
    cached = current.parsedAddresses = { members, text, explicit, plan };
  }
  const { ids: typed, references, unresolved } = cached.plan;
  const quiet = !!current.standardAddresses && !selected.length && unresolved;
  const extra = selected.length ? typed.filter(id => !current.mentions.has(id)) : [];
  const ids = selected.length ? selected : current.standardAddresses ? typed : [];
  const overflow = Math.max(typed.length, selected.length + extra.length) > mentionLimit
    || (!selected.length && !typed.length && references.size > mentionLimit);
  const mode = ids.length > 1 && current.standardAddresses !== undefined
    ? current.replyMode ?? "sequential" : undefined;
  const blocked = overflow || !!extra.length;
  return { ids, extra, quiet, overflow, mode, blocked,
    count: overflow ? current.members.filter(m => m.kind === "bot").length : 0 };
}

const previewKeys = new WeakMap<HTMLElement, string>();
function previewGroupPlan(current: Thread, text: string) {
  const plan = groupPlan(current, text);
  const slot = document.querySelector<HTMLElement>("#reply-plan");
  if (!slot) return plan;
  const { ids, mode, extra, count } = plan;
  let html = "";
  const names = (list: string[]) => list.map(id => nameOf(id)).join(", ");
  if (plan.overflow) {
    html = `<span class="mention-limit" role="status">This group has ${count} Bots. Choose up to ${mentionLimit} and remove extra addresses before sending.</span>`;
  } else if (plan.quiet) {
    html = "No matching Bot · Select a recipient or send without a reply";
  } else if (extra.length) {
    const label = names(extra);
    html = `<span class="mention-limit" role="status">Remove the extra address or
      <button type="button" data-include>Include ${h(label)}${current.handoff ? " and replace handoff" : ""}</button></span>`;
  } else if (mode) {
    html = `<select aria-label="Reply mode" id="reply-mode">
      <option value="parallel"${mode === "parallel" ? " selected" : ""}>In parallel</option>
      <option value="sequential"${mode === "sequential" ? " selected" : ""}>In sequence</option></select>
      ${mode === "sequential" ? `<select aria-label="Move Bot to start" id="reply-first">
        ${ids.map((id, i) => `<option value="${h(id)}">${i ? "Move first" : "First"} · ${h(nameOf(id))}</option>`).join("")}</select>` : ""}
      ${mode === "parallel" ? '<span class="arrival-hint">Shown as ready</span>' : ""}
      ${!current.mentions.size ? `<span class="plan-names">${h(names(ids))}</span>` : ""}`;
  } else if (current.quote || (current.mentionsOnly && !ids.length)) {
    const quote = current.quote && threadMessage(current, current.quote.messageId);
    const target = ids[0] ?? (quote?.authorKind === "bot" && (current.standardAddresses || current.mentionsOnly)
      && current.members.some(m => m.id === quote.authorId && m.kind === "bot") ? quote.authorId : undefined);
    html = target ? `Replies · ${h(nameOf(target))}` : current.mentionsOnly ? "Mentions only · No Bot assigned" : "";
  } else if (ids.length && !current.mentions.size) html = `Replies · ${h(names(ids))}`;
  if (!html && slot.hidden) return plan;
  const key = JSON.stringify([html, ids, extra]);
  if (previewKeys.get(slot) === key) return plan;
  previewKeys.set(slot, key);
  slot.hidden = !html;
  slot.innerHTML = html;
  const include = slot.querySelector<HTMLButtonElement>("[data-include]");
  if (include) include.onclick = () => {
    extra.forEach(id => current.mentions.add(id));
    current.handoff = "";
    drawMentions(current);
    $("#message-text").focus();
  };
  const chooser = slot.querySelector<HTMLSelectElement>("#reply-mode");
  if (chooser) chooser.onchange = () => {
    current.replyMode = chooser.value as ReplyMode;
    drawMentions(current);
    document.querySelector<HTMLElement>("#reply-mode")?.focus();
  };
  const first = slot.querySelector<HTMLSelectElement>("#reply-first");
  if (first) first.onchange = () => {
    current.mentions = new Set([first.value, ...ids]);
    current.replyMode = "sequential";
    drawMentions(current);
    document.querySelector<HTMLElement>("#reply-first")?.focus();
  };
  return plan;
}

function mentionBot(current: Thread, bot: GroupMember) {
  return avatar(bot.name, "bot", memberAvatarUrl(current, bot.id)) + `<span>${h(bot.name)}${bot.responsibility ? `<small class="bot-role">${h(bot.responsibility)}</small>` : ""}</span>`;
}

function mentionPicker(current: Thread, field: HTMLTextAreaElement) {
  const list = document.createElement("div");
  list.id = "mention-suggestions";
  list.className = "mention-list";
  list.setAttribute("role", "listbox");
  list.setAttribute("aria-label", "Mention a Bot");
  field.setAttribute("aria-autocomplete", "list");
  let choices: GroupMember[] = [];
  let active = 0;
  const trigger = $<HTMLButtonElement>("#mention-bot");
  let start: number | undefined;
  function close() {
    delete current.refreshMentionChoices;
    if (!list.isConnected) return;
    trigger.setAttribute("aria-expanded", "false");
    trigger.removeAttribute("aria-controls");
    list.remove();
    field.removeAttribute("aria-controls");
    field.removeAttribute("aria-activedescendant");
  }
  function select(index: number) {
    const bot = choices[index];
    close();
    if (!bot || !current.members.some(item => item.kind === "bot" && item.id === bot.id)) return;
    const id = bot.id;
    // Complete a reference in the message body in place. Only the explicit
    // picker or a leading address turns a Bot into a selected recipient.
    if (start !== undefined && current.standardAddresses && field.value.slice(0, start).trim()) {
      field.setRangeText("@" + bot.name + " ", start, field.selectionStart, "end");
      field.dispatchEvent(new Event("input"));
      field.focus();
      return;
    }
    if (current.mentions.size >= mentionLimit && !current.mentions.has(id)) return notice(`A message can mention up to ${mentionLimit} bots.`);
    current.mentions.add(id);
    if (current.mentions.size !== 1 || current.handoff === id) current.handoff = "";
    if (start !== undefined) {
      field.setRangeText("", start, field.selectionStart, "end");
      field.dispatchEvent(new Event("input"));
    }
    drawMentions(current);
    field.focus();
  }
  function highlight(index: number) {
    list.children[active]?.setAttribute("aria-selected", "false");
    active = (index + choices.length) % choices.length;
    const option = list.children[active]!;
    option.setAttribute("aria-selected", "true");
    field.setAttribute("aria-activedescendant", option.id);
    option.scrollIntoView({ block: "nearest" });
  }
  function show(query: string, tokenStart?: number) {
    close();
    start = tokenStart;
    current.refreshMentionChoices = () => show(query, tokenStart);
    choices = current.members.filter(m => m.kind === "bot" && (!current.mentions.has(m.id) || !!query)
      && m.name.toLowerCase().includes(query));
    if (!choices.length) return;
    list.setAttribute("aria-description", current.handoff ? "Adding a Bot will replace the handoff."
      : current.mentions.size ? "Add another Bot" : "Choose who should reply");
    list.innerHTML = choices.map((bot, i) => `<div role="option" aria-label="${h(bot.name)}" aria-selected="false" id="mention-${i}">${mentionBot(current, bot)}</div>`).join("");
    $("#mention-controls").prepend(list);
    trigger.setAttribute("aria-expanded", "true");
    trigger.setAttribute("aria-controls", list.id);
    field.setAttribute("aria-controls", list.id);
    highlight(0);
  }
  function refresh(event: Event) {
    if (event instanceof InputEvent && event.isComposing) return close();
    const prefix = field.value.slice(0, field.selectionStart);
    const index = Math.max(prefix.lastIndexOf("@"), prefix.lastIndexOf("＠"));
    const before = prefix.charAt(index - 1);
    const token = prefix.slice(index + 1);
    if (index < 0 || (before.trim() && !",，、:：。！？".includes(before))
        || [...token].some(c => !c.trim())) return close();
    show(token.toLowerCase(), index);
  }
  trigger.onmousedown = e => e.preventDefault();
  trigger.onclick = () => {
    if (field.disabled) return;
    field.focus();
    if (list.isConnected) close();
    else show("");
  };
  field.addEventListener("input", refresh);
  field.addEventListener("blur", close);
  field.addEventListener("click", close);
  field.addEventListener("compositionstart", close);
  list.onmousedown = e => e.preventDefault();
  list.onclick = e => {
    const option = e.target instanceof Element && e.target.closest('[role="option"]');
    if (option && option.parentNode === list) select([...list.children].indexOf(option));
  };
  return (key: string) => {
    if (!list.isConnected) {
      if (["Escape", "Home", "End", "ArrowLeft", "ArrowRight"].includes(key)) close();
      return false;
    }
    if (key === "ArrowDown" || key === "ArrowUp") highlight(active + (key === "ArrowDown" ? 1 : -1));
    else if (key === "Enter" || key === "Tab") select(active);
    else if (key === "Escape") close();
    else {
      if (["Home", "End", "ArrowLeft", "ArrowRight"].includes(key)) close();
      return false;
    }
    return true;
  };
}

function syncComposerActions() {
  const button = $<HTMLButtonElement>("#attach-files");
  const handoff = !!document.querySelector("#handoff");
  if (button.hasAttribute("aria-expanded")) dismissNavigationMenu();
  button.hidden = !handoff && !document.querySelector("#attachment-picker");
  if (handoff) button.setAttribute("aria-haspopup", "menu");
  else button.removeAttribute("aria-haspopup");
  button.title = handoff ? "Message actions" : "Attach files";
  if (!thread?.upload) button.setAttribute("aria-label", button.title);
}

function drawMentions(current: Thread) {
  const node = $("#mention-controls");
  drawReferences(current);
  if (current.kind !== "group") return;
  const items = current.members.filter(({ kind }) => kind === "bot");
  node.toggleAttribute("data-bots", !!items.length);
  const trigger = $<HTMLButtonElement>("#mention-bot");
  trigger.hidden = !items.some(bot => !current.mentions.has(bot.id)) || current.mentions.size >= mentionLimit;
  if (!items.length) { node.innerHTML = ""; syncComposerActions(); return; }
  const popup = node.querySelector<HTMLElement>("#mention-suggestions");
  const currentItems = [...current.mentions].flatMap(id => items.filter(item => item.id === id));
  const canHandoff = has("bot-handoff") && currentItems.length === 1 && items.length > 1;
  node.innerHTML = '<div class="reply-audience"><div id="reply-plan" hidden></div>' + (currentItems.length ? `<div class="mention-preview">${currentItems.map(({ name, id }) =>
    `<button type="button" data-unmention="${h(id)}" aria-label="Remove mention of ${h(name)}" title="@${h(name)}">
      ${avatar(name, "bot", memberAvatarUrl(current, id))}<span class="mention-name">@${h(name)}</span><span aria-hidden="true">×</span></button>`).join("")}
    ${canHandoff ? `<label class="handoff-select">Handoff Bot <select id="handoff"><option value="">None</option>${choiceOptions(items
      .filter(({ id }) => !current.mentions.has(id)))}</select></label>` : ""}</div>` : "") + "</div>";
  updateSendButton(current);
  syncComposerActions();
  if (popup) node.prepend(popup);
  for (const chip of node.querySelectorAll<HTMLButtonElement>("[data-unmention]")) {
    chip.onclick = () => {
      current.mentions.delete(chip.dataset.unmention!);
      current.handoff = "";
      drawMentions(current);
      $("#message-text").focus();
    };
  }
  const handoff = node.querySelector<HTMLSelectElement>("#handoff");
  if (handoff) {
    handoff.value = current.handoff;
    handoff.onchange = () => {
      current.handoff = handoff.value;
      drawMentions(current);
      updateSendButton(current);
      node.querySelector<HTMLSelectElement>("#handoff")?.focus();
    };
  }
}

function singleGroupSpeaker(current: Thread) {
  return current.kind === "group" && [...current.runs.values()].filter(run => run.state === "running"
    && !run.triggerSource && (!current.mentions.size || current.mentions.has(run.botId))).length === 1;
}

function isContinuing(run: Run) {
  return run.state === "queued" && (run.continuationRound ?? 0) > 0;
}

function canStop(run: Run) {
  return !isDone(run.state) && (run.state !== "queued" || !!run.triggerSource || isContinuing(run));
}

function composerStopTarget(current: Thread) {
  const targets = [...current.runs.values()].filter(run => {
    if (!canStop(run) || (current.mentions.size && !current.mentions.has(run.botId))) return false;
    if (current.kind === "bot") return true;
    const source = threadMessage(current, current.source.get(run.id) ?? "");
    return source?.authorKind === "user" && source.authorId === overview.user.id;
  });
  return targets.length === 1 ? targets[0] : undefined;
}

function composerQuestion(current: Thread) {
  const pending = inbox.filter(item => current.runs.get(item.runId)?.state === "waiting_user");
  const question = pending.length === 1 ? pending[0] : undefined;
  return question?.kind === "clarification" && question.toolName === "ask_user"
    && question.parameters.allowOther !== false ? question : undefined;
}

function updateSendButton(current: Thread) {
  if (thread !== current) return;
  const composer = $<HTMLFormElement>("#composer");
  const field = $<HTMLTextAreaElement>("#message-text", composer);
  const send = $<HTMLButtonElement>("#send-message", composer);
  const steer = $<HTMLButtonElement>("#steer-message", composer);
  let active = false;
  let hasHarnessTarget = false;
  for (const run of current.runs.values()) {
    if (!isDone(run.state) && !run.triggerSource && (!current.mentions.size || current.mentions.has(run.botId))) {
      active = true;
      if (harnessOf(run.botId)) hasHarnessTarget = true;
    }
  }
  const label = $("span", send);
  const stop = $<HTMLButtonElement>("#stop-message", composer);
  const trimmed = field.value.trim();
  const plan = current.kind === "group" ? previewGroupPlan(current, trimmed) : undefined;
  const empty = !trimmed && !current.references.size && !current.quote && !current.handoff;
  const target = empty && !field.disabled ? composerStopTarget(current) : undefined;
  const stopHidden = !target;
  if (stop.hidden !== stopHidden) stop.hidden = stopHidden;
  if (target) {
    if (stop.dataset.id !== target.id) stop.dataset.id = target.id;
    const attemptStr = String(runAttempt(target));
    if (stop.dataset.attempt !== attemptStr) stop.dataset.attempt = attemptStr;
  }
  const sendHidden = !!target;
  if (send.hidden !== sendHidden) send.hidden = sendHidden;
  const compact = !active || !!target;
  if (composer.classList.contains("compact") !== compact) composer.classList.toggle("compact", compact);
  const srOnly = !active;
  if (label.classList.contains("sr-only") !== srOnly) label.classList.toggle("sr-only", srOnly);
  const groupBlocked = plan && (plan.quiet || plan.ids.length > 1 || (current.mentionsOnly && !plan.ids.length));
  const steerBaseHidden = !!groupBlocked || !active || hasHarnessTarget || !has("run-steering") || !has("message-quotes") || !!current.quote
    || !!current.references.size || !!current.handoff || current.mentions.size > 1;
  const answering = current.kind === "bot" && sendsImmediately() && !steerBaseHidden && composerQuestion(current);
  const placeholder = answering ? "Answer the question · /status · /stop" : steerBaseHidden ? current.kind === "bot" ? "Message " + current.name : "Message the group"
    : singleGroupSpeaker(current) ? "Enter to steer · @ another Bot to switch" : current.kind === "bot"
      ? "Steer this task · /status · /stop" : "Steer this task or send a follow-up";
  if (field.placeholder !== placeholder) field.placeholder = placeholder;
  const sendDisabled = !!plan?.blocked || field.disabled
    || composer.getAttribute("aria-busy") === "true" || (!trimmed && !current.references.size);
  if (send.disabled !== sendDisabled) send.disabled = sendDisabled;
  const steerHidden = target ? true : steerBaseHidden;
  if (steer.hidden !== steerHidden) steer.hidden = steerHidden;
  const steerDisabled = steerHidden || sendDisabled || trimmed.length > 2000;
  if (steer.disabled !== steerDisabled) steer.disabled = steerDisabled;

  // Keep the keyboard default and the primary arrow aligned in private chats.
  const immediate = current.kind === "bot" && sendsImmediately() && !steerDisabled;
  const action = answering && immediate ? "Answer" : immediate ? "Steer" : active ? "Send follow-up" : "Send";
  const alternate = immediate ? "Queue" : "Steer";
  if (send.title !== action) send.title = action;
  if (label.textContent !== action) label.textContent = action;
  if (steer.textContent !== alternate) steer.textContent = alternate;
  const hint = immediate ? "Queue a separate follow-up" : "Adjust the current task at its next step";
  if (steer.title !== hint) steer.title = hint;
  send.value = immediate ? "steer" : "send";
  steer.value = immediate ? "send" : "steer";
}

function drawReferences(current: Thread) {
  if (thread === current) {
    const input = $<HTMLTextAreaElement>("#message-text").value;
    if (input || current.references.size || current.quote || current.mentions.size) saveDraft(current, input);
    else drafts.delete(draftId(current));
    showSnippet(current.id);
  }
  const preview = $("#composer-quote");
  preview.hidden = !current.quote;
  preview.innerHTML = current.quote ? `<div class="quote">${quoteText(current.quote)}</div>
    <button class="icon-button" type="button" data-cmd="remove-quote" aria-label="Remove quote">×</button>` : "";
  const list = $("#composer-files");
  list.hidden = !current.references.size;
  list.innerHTML = [...current.references.values()].map((file) => `<button type="button" data-cmd="remove-file-reference"
    data-id="${h(file.id)}" aria-label="Remove reference ${h(file.name)}">${h(file.name)} ×</button>`).join("");
  updateSendButton(current);
}

function saveDraft(current: Thread, input: string) {
  drafts.delete(draftId(current));
  drafts.set(draftId(current), { row: current.id, input, replyMode: current.replyMode, mentions: [...current.mentions], handoff: current.handoff,
    references: [...current.references.values()], quote: current.quote });
}

function draftText(current: Thread) {
  const draft = drafts.get(draftId(current));
  if (!draft) return "";
  const { input, mentions, handoff, references, quote } = draft;
  current.replyMode = draft.replyMode;
  current.mentions = new Set(mentions);
  current.handoff = has("bot-handoff") ? handoff : "";
  current.references = new Map(references.map((file) => [file.id, file]));
  current.quote = quote;
  return input;
}

async function send(current: Thread, steerIfActive: boolean, answerToActionId?: string | null) {
  const field = $<HTMLTextAreaElement>("#message-text");
  const input = field.value.trim();
  if ((!input && !current.references.size) || current !== thread) return;
  saveDraft(current, input);
  const replyToMessageId = current.quote?.messageId;
  const artifactIds = [...current.references.keys()];
  const selected = [...current.mentions];
  const plan = current.kind === "group" ? groupPlan(current, input) : undefined;
  if (plan?.blocked) return;
  const draftMode = current.replyMode;
  // Preserve native text routing unless the user overrides the mode or order.
  const replyMode = selected.length || draftMode ? plan?.mode : undefined;
  const mentionedBotIds = replyMode && plan ? [...plan.ids] : [...selected];
  if (!steerIfActive && !plan?.quiet && !current.mentionsOnly && current.kind === "group" && !mentionedBotIds.length && !replyToMessageId && !plan?.ids.length && !input.includes("@") && !input.includes("＠")) {
    const active = new Set([...current.runs.values()].filter(run => !isDone(run.state) && !run.triggerSource)
      .map(run => run.botId));
    if (active.size === 1) mentionedBotIds.push(...active);
  }
  const handoffBotId = current.handoff || undefined;
  // The composer stays editable during a POST. Only clear the audience we sent.
  const sentAudience = (mentions: string[], handoff: string, mode?: ReplyMode) => mode === draftMode && handoff === (handoffBotId ?? "")
    && mentions.length === selected.length && mentions.every((id, i) => selected[i] === id);
  const control = current.kind === "bot" && steerIfActive && !replyToMessageId && !artifactIds.length
    ? parseChatCommand(input) : undefined;
  const pending = await pendingDispatches.prepare([overview.user.id, draftId(current), input, ...(control ? [control] : []),
    mentionedBotIds, handoffBotId, replyToMessageId, ...(replyMode ? [replyMode] : []), [...artifactIds].sort(), ...(steerIfActive ? ["steer"] : []), ...(answerToActionId !== undefined ? [answerToActionId] : [])]);
  if (current !== thread) return;
  const { key } = pending;
  if (current.kind === "bot" && current.conversationId) {
    const path = `/api/conversations/${segment(current.conversationId)}`;
    if (has("message-quotes")) {
      const { message, runs, steering, reply } = await api<MessageDispatch>(`${path}/dispatch`, control
        ? { input: "", key, control, answerToActionId }
        : { input, key, replyToMessageId, artifactIds, steerIfActive, answerToActionId });
      loadDispatch(current, message, runs, reply);
      if (steering) notice("Added to the current task.");
    } else {
      const run = await api<Run>(`${path}/messages`, { input, key });
      trackRun(run);
      if (!current.runs.has(run.id)) current.runs.set(run.id, run);
    }
  } else if (current.kind === "group") {
    const { message, runs, steering } = await api<GroupDispatch>(`/api/groups/${segment(current.id)}/messages`, {
      input, key, mentionedBotIds, handoffBotId, replyMode,
      artifactIds, replyToMessageId, steerIfActive,
    });
    loadDispatch(current, message, runs);
    if (steering) notice("Added to the current task.");
    if (sentAudience([...current.mentions], current.handoff, current.replyMode)) {
      current.replyMode = undefined;
      current.mentions.clear();
      current.handoff = "";
    }
  }
  pendingDispatches.complete(pending);
  for (const id of artifactIds) current.references.delete(id);
  if (current.quote?.messageId === replyToMessageId) current.quote = undefined;
  const keyForDraft = draftId(current);
  if (current === thread) {
    if (field.value.trim() === input) field.value = "";
    if (field.value || current.references.size || current.quote || current.mentions.size) saveDraft(current, field.value);
    else drafts.delete(keyForDraft);
    drawReferences(current);
    drawMentions(current);
    drawLog(current, true);
    field.focus();
  } else {
    const draft = drafts.get(keyForDraft);
    if (!draft) return;
    const remaining = {
      ...draft,
      ...(sentAudience(draft.mentions, draft.handoff, draft.replyMode) ? { replyMode: undefined, mentions: [], handoff: "" } : {}),
      input: draft.input.trim() === input ? "" : draft.input,
      references: draft.references.filter(({ id }) => !artifactIds.includes(id)),
      quote: draft.quote?.messageId === replyToMessageId ? undefined : draft.quote,
    };
    if (remaining.input || remaining.references.length || remaining.quote || remaining.mentions.length) drafts.set(keyForDraft, remaining);
    else drafts.delete(keyForDraft);
    previewThread(current);
  }
}

function bufferPendingOutput(current: Thread, runId: string, change: RunOutputChange) {
  let queue = current.pendingOutput.get(runId);
  if (!queue) {
    queue = new Map();
    current.pendingOutput.set(runId, queue);
  }
  if (change.replace || change.delta === null) {
    for (const rev of queue.keys()) if (rev < change.revision) queue.delete(rev);
  }
  queue.set(change.revision, change);
  if (queue.size > 512) {
    const oldest = queue.keys().next().value;
    if (oldest !== undefined) queue.delete(oldest);
  }
}

function drainPendingOutput(current: Thread, run: Run): Run {
  const queue = current.pendingOutput.get(run.id);
  if (!queue?.size) return run;
  if (isDone(run.state)) {
    current.pendingOutput.delete(run.id);
    return run;
  }
  let next = run;
  const revisions = [...queue.keys()].sort((a, b) => a - b);
  for (const rev of revisions) {
    const change = queue.get(rev)!;
    const currentRev = next.outputRevision ?? 0;
    if (rev <= currentRev) {
      queue.delete(rev);
      continue;
    }
    const applied = applyOutputChange(next, change);
    if (!applied) break;
    next = applied;
    queue.delete(rev);
  }
  if (!queue.size) current.pendingOutput.delete(run.id);
  return next;
}

function loadDispatch(current: Thread, message: Message | GroupMessage, runs: Run[], reply?: Message) {
  if (current.kind === "group" && !current.messages.has(message.id)) {
    (current.pendingGroupOrder ??= new Set()).add(message.id);
  }
  current.messages.set(message.id, message);
  if (reply) current.messages.set(reply.id, reply);
  if (current.kind === "bot") refreshInspectorActivity(current.id);
  for (const run of runs) {
    trackRun(run);
    if (!current.runs.has(run.id)) {
      current.runs.set(run.id, drainPendingOutput(current, run));
      current.source.set(run.id, message.id);
    } else if (isDone(run.state)) {
      current.runs.set(run.id, run);
    }
  }
}

// The initial page and the event feed follow the store's message sequence. A
// POST response or reconnect snapshot can arrive ahead of the event stream.
// Keep those messages visible at the tail until their events establish order.
function receiveGroupMessage(current: Thread, message: GroupMessage) {
  const pending = current.pendingGroupOrder;
  if (pending?.delete(message.id)) current.messages.delete(message.id);
  current.messages.set(message.id, message);
  if (!pending?.size) return;
  for (const id of pending) {
    const item = current.messages.get(id)!;
    current.messages.delete(id);
    current.messages.set(id, item);
  }
}

function loadPage(current: Thread, page: GroupChatPage | ConversationPage, prepend = false) {
  if (!prepend && "groupName" in page) {
    if (page.groupName) applyGroupName(current, page.groupName);
    current.mentionsOnly = page.mentionsOnly;
    current.standardAddresses = page.standardAddresses;
  }
  const first = current.messages.keys().next().value;
  if (prepend) current.messages = new Map([...page.messages.map((message) => [message.id, message] as const), ...current.messages]);
  else for (const message of page.messages) current.messages.set(message.id, message);
  for (const entry of page.runs) {
    const { sourceMessageId, run } = entry;
    if ("invitationMessageId" in entry && entry.invitationMessageId) current.invitations.set(run.id, entry.invitationMessageId);
    if (!current.runs.has(run.id)) current.runs.set(run.id, drainPendingOutput(current, run));
    current.source.set(run.id, sourceMessageId);
  }
  if ("pendingDeliveries" in page && page.pendingDeliveries?.length) {
    const replies = new Set([...current.messages.values()].map(({ runId }) => runId));
    const publishedFiles = new Set([...current.messages.values()].flatMap(({ artifacts }) => artifacts ?? []).map(({ id }) => id));
    for (const delivery of page.pendingDeliveries) {
      const { runId, artifactId } = delivery;
      if (artifactId ? publishedFiles.has(artifactId) || current.artifacts.get(runId)?.some(({ id, published }) => id === artifactId && published)
        : replies.has(runId)) continue;
      rememberPendingDelivery(current, runId, delivery);
    }
  }
  if (prepend || first === undefined || first === page.messages[0]?.id) current.before = page.before;
}

async function refreshPrivate(current: Thread, includeEventCursor = false) {
  if (!current.conversationId) return;
  const request = ++current.privateRefresh;
  const path = `/api/conversations/${segment(current.conversationId)}`;
  const withMessages = has("message-quotes");
  const snapshot = includeEventCursor && has("conversation-run-snapshot")
    ? await api<ConversationRunSnapshot & { page?: ConversationPage }>(
      `${path}/runs?includeEventCursor=1${withMessages ? "&includeChat=1" : ""}`) : undefined;
  // The message view must be read at or after the run watermark.
  const [runs, messages] = await Promise.all([
    snapshot?.runs ?? api<Run[]>(`${path}/runs`),
    withMessages ? snapshot?.page ?? api<ConversationPage>(`${path}/chat`) : undefined,
  ]);
  if (thread !== current || request !== current.privateRefresh) return;
  const existing = current.runs;
  if (!includeEventCursor && runs.some(run => existing.get(run.id)?.state !== run.state)) refreshInspectorActivity(current.id);
  current.runs = new Map(runs.map((run) => [run.id, drainPendingOutput(current, mergeRunPreview(run, existing.get(run.id)))]));
  for (const [id, run] of existing) if (!current.runs.has(id)) current.runs.set(id, run);
  for (const [id, run] of current.runs) {
    if (run.state !== "interrupted" || run.error !== "action_expired") current.expiredApprovals.delete(id);
  }
  if (messages) loadPage(current, messages);
  for (const run of runs.filter(r => r.state === "waiting_child")) {
    void api<RunSummary>(`/api/runs/${segment(run.id)}/summary`).then(summary => {
      if (thread !== current || request !== current.privateRefresh || !summary.subagents?.length) return;
      (current.specialists ??= new Map()).set(run.id, summary.subagents);
      drawLog(current);
    }).catch(() => { /* The next private snapshot will retry. */ });
  }
  drawHeader(current);
  drawLog(current);
  void refreshArtifacts(current, runs.filter(({ state }) => isDone(state) || state === "waiting_user").slice(-8).map(({ id }) => id));
  return snapshot?.eventCursor;
}

function pruneMentions(current: Thread) {
  if (thread === current) current.refreshMentionChoices?.();
  if (current.kind === "group" && thread === current) updateFaces(current.id, current.members);
  const bots = new Set(current.members.filter(({ kind }) => kind === "bot").map(({ id }) => id));
  for (const id of current.mentions) if (!bots.has(id)) current.mentions.delete(id);
  if (current.mentions.size !== 1 || !bots.has(current.handoff)) current.handoff = "";
}

function subscribe(current: Thread, path: string, cursor = 0) {
  let memberRefresh = 0;
  async function refreshMembers() {
    const request = ++memberRefresh;
    try {
      const members = await api<GroupMember[]>(`/api/groups/${segment(current.id)}/members`);
      if (thread !== current || request !== memberRefresh) return;
      current.members = members;
      pruneMentions(current);
      drawHeader(current);
      drawMentions(current);
      drawLog(current);
      const roster = document.querySelector<HTMLElement>("#sheet[open] [data-group-roster]");
      if (roster?.dataset.groupRoster === current.id) showMembers(current, roster);
    } catch { /* Reconnection or reopening the group can refresh the roster. */ }
  }
  function reload() {
    if (current.reload) return;
    current.reload = setTimeout(() => {
      current.reload = undefined;
      if (thread !== current) return;
      if (current.kind === "bot") void refreshPrivate(current).catch((error: unknown) => {
        if (!(error instanceof ChatError) || error.code !== "network_offline") noticeError(error);
      });
      else drawLog(current);
      if (!inboxFeed) void refreshInbox();
    }, 55);
  }
  pendingOldEvents?.close();
  pendingOldEvents = undefined;
  current.events?.close();
  current.events = undefined;
  current.events = observeEvents<GroupEvent | GroupMembershipEvent | GroupSettingsEvent | GroupDeliveryEvent | RunEvent>(path, cursor, (event) => {
    if (thread !== current) return;
    if (event.type === "group.settings.changed") {
      applyGroupName(current, event.name);
      current.mentionsOnly = event.mentionsOnly;
      const policy = document.querySelector<HTMLInputElement>("#mentions-only");
      if (policy) policy.checked = !!event.mentionsOnly;
      updateSendButton(current);
      const toggle = document.querySelector<HTMLInputElement>("#group-memory input[type=checkbox]");
      if (toggle && event.learningEnabled !== undefined) toggle.checked = event.learningEnabled;
      return;
    }
    if (event.type === "group.members.changed") {
      void refreshMembers();
      return;
    }
    if (event.type === "group.run.delivery_changed") {
      const { runId, delivery } = event;
      invalidateRunArtifactsCache(runId);
      const { artifactId } = delivery;
      if (delivery.status === "published") {
        removePendingDelivery(current, runId, artifactId);
      } else if (current.source.has(runId) && !hasPublishedDelivery(current, runId, artifactId)) {
        rememberPendingDelivery(current, runId, delivery);
        if (!artifactId && !current.runs.get(runId)?.output) void refreshGroupRun(current, runId);
        if (artifactId && !current.artifacts.get(runId)?.some(({ id }) => id === artifactId)) {
          void refreshArtifacts(current, [runId]);
        }
      }
      reload();
      return;
    }
    if (event.type === "run.progress_updated") {
      const run = current.runs.get(event.runId);
      if (run) {
        const existing = run.progressUpdates ?? [];
        const hasSeq = existing.some((u) => u.sequence === event.update.sequence);
        const nextUpdates = hasSeq
          ? existing.map((u) => (u.sequence === event.update.sequence ? event.update : u))
          : [...existing, event.update];
        current.runs.set(run.id, { ...run, progressUpdates: nextUpdates });
      }
      reload();
      return;
    }
    if (event.type === "run.output_changed" || event.type === "group.run.output_changed") {
      const run = current.runs.get(event.runId);
      if (event.type === "group.run.output_changed" && event.attempt !== undefined && event.attempt < runAttempt(run)) return;
      const next = run && applyOutputChange(run, event.change);
      if (next) {
        const drained = drainPendingOutput(current, next);
        if (drained !== run) {
          // Private settlement clears the preview before the final message is fetched.
          // Keep the last frame on screen until the snapshot replaces it. Still apply
          // the clear to the model immediately so subsequent chunks start fresh.
          if (current.kind === "bot" && run?.outputPreview && drained.outputPreview === null) {
            // The newest preview may still be waiting for its scheduled flush. Render it
            // before holding the frame, otherwise the cleared pending update leaves older text on screen.
            // Only catch up a frame that is already on screen. When nothing has been
            // rendered yet (for example replayed events while the snapshot is still
            // loading), flushing here would paint a preview that is being cleared.
            const rendered = current.lastRenderedPreview.get(drained.id);
            if (rendered && rendered !== run.outputPreview) {
              current.pendingPreviewRuns.add(drained.id);
              flushOutputPreviews(current);
            }
            current.runs.set(drained.id, drained);
            current.pendingPreviewRuns.delete(drained.id);
            reload();
            setTimeout(() => {
              if (thread === current && current.runs.get(drained.id) === drained) updateOutputPreview(current, drained);
            }, 3000);
          } else {
            current.runs.set(drained.id, drained);
            updateOutputPreview(current, drained);
          }
        }
        return;
      }
      bufferPendingOutput(current, event.runId, event.change);
      if (event.type === "group.run.output_changed") {
        if (run) void refreshGroupRun(current, run.id);
        return;
      }
    } else if ("groupId" in event) applyGroupEvent(current, event);
    reload();
  }, (status, reconnected) => {
    if (thread !== current) return;
    const captions = { connected: "Connected", reconnecting: "Reconnecting…", offline: "Disconnected", unavailable: "Conversation temporarily unavailable" };
    const indicator = $("#connection-state");
    indicator.textContent = captions[status];
    indicator.dataset.status = status;
    if (reconnected) {
      reload();
      if (current.kind === "group") {
        void api<GroupChatPage>(`/api/groups/${segment(current.id)}/chat`).then((page) => {
          if (thread !== current) return;
          for (const message of page.messages) {
            if (!current.messages.has(message.id)) (current.pendingGroupOrder ??= new Set()).add(message.id);
          }
          loadPage(current, page);
          drawLog(current);
        }).catch(() => {});
        const recent = [...current.runs.keys()].slice(-8);
        void refreshArtifacts(current, recent);
        void refreshMembers();
      }
    }
  });
}

async function fetchExpiredApproval(current: Thread, id: string) {
  if (current.expiredApprovals.has(id) || current.fetchingExpiredApprovals.has(id)) return;
  current.fetchingExpiredApprovals.add(id);
  try {
    const summary = await api<ExpiredApprovalSummary>(`/api/runs/${segment(id)}/expired-approval`);
    if (thread !== current) return;
    const latest = current.runs.get(id);
    if (latest?.state === "interrupted" && latest.error === "action_expired") {
      current.expiredApprovals.set(id, summary);
      drawLog(current);
    }
  } catch { /* Unavailable or not owned; next refresh can retry. */ }
  finally {
    current.fetchingExpiredApprovals.delete(id);
  }
}

async function refreshGroupRun(current: Thread, id: string) {
  if (current.refreshingRuns.has(id)) return;
  current.refreshingRuns.add(id);
  const previous = current.runs.get(id);
  const path = `/api/runs/${segment(id)}`;
  try {
    const summary = handoffEndedEarly(previous) && has("handoff-retry")
      ? await api<RunSummary>(path + "/summary") : undefined;
    const snapshot = summary?.run ?? await api<Run>(path);
    if (thread !== current) return;
    const latest = current.runs.get(id);
    const attempt = runAttempt(snapshot);
    const latestAttempt = runAttempt(latest);
    if (attempt < latestAttempt) return;
    if (attempt === latestAttempt && latest?.state !== previous?.state && snapshot.state !== latest?.state) return;
    if (summary && (summary.canRetryHandoff ?? (snapshot.state === "failed" && summary.canManage && !summary.delegated))) {
      current.retryableHandoffs.add(id);
    } else current.retryableHandoffs.delete(id);
    current.runs.set(id, drainPendingOutput(current, mergeRunPreview(snapshot, latest)));
    drawLog(current);
  } catch { /* A later event or reopening the group can refresh the snapshot. */ }
  finally {
    current.refreshingRuns.delete(id);
    const latest = current.runs.get(id);
    if (thread === current && handoffEndedEarly(latest)
      && (previous?.state !== latest?.state || runAttempt(previous) !== runAttempt(latest))) {
      void refreshGroupRun(current, id);
    }
  }
}

function applyGroupEvent(current: Thread, event: Exclude<GroupEvent, { type: "group.run.output_changed" }>) {
  if (event.type === "group.message.created") {
    receiveGroupMessage(current, event.message);
    if (event.message.runId) removePendingDelivery(current, event.message.runId, null);
  }
  else if (event.type === "group.artifact.published") {
    const { runId, id } = event.artifact;
    if (!runId) return;
    invalidateRunArtifactsCache(runId);
    const artifacts = current.artifacts.get(runId) ?? [];
    current.artifacts.set(runId, [...artifacts.filter((file) => file.id !== id), event.artifact]);
    removePendingDelivery(current, runId, id);
  } else {
    const { run } = event;
    const old = current.runs.get(run.id);
    const attempt = run.attempt ?? runAttempt(old);
    if (attempt < runAttempt(old)) return;
    const restarting = attempt > runAttempt(old);
    if (old?.state !== run.state || restarting) {
      current.retryableHandoffs.delete(run.id);
      if (run.state !== "interrupted") current.expiredApprovals.delete(run.id);
    }
    current.runs.set(run.id, {
      conversationId: null, groupId: current.id, input: current.messages.get(event.sourceMessageId)?.text ?? "",
      output: null, error: null, ...old, ...run, attempt,
      ...(restarting ? { output: null, outputPreview: null } : {}),
      ...(isDone(run.state) ? {} : { error: null }),
    });
    current.source.set(run.id, event.sourceMessageId);
    if (event.invitationMessageId) current.invitations.set(run.id, event.invitationMessageId);
    if (isDone(run.state) || run.state === "waiting_user" || run.state === "waiting_child") {
      void refreshArtifacts(current, [run.id]);
      if (isDone(run.state) && run.state !== "succeeded") void refreshGroupRun(current, run.id);
    }
  }
}

function rememberPendingDelivery(current: Thread, runId: string, delivery: PendingDelivery) {
  const pending = current.pendingDeliveries.get(runId) ?? [];
  if (!pending.some(({ id }) => id === delivery.id)) current.pendingDeliveries.set(runId, [...pending, delivery]);
}

function hasPublishedDelivery(current: Thread, runId: string, artifactId: string | null) {
  if (!artifactId) return Array.from(current.messages.values()).some((message) => message.runId === runId);
  return !!current.artifacts.get(runId)?.some(({ id, published }) => id === artifactId && published)
    || Array.from(current.messages.values()).some(({ artifacts }) => artifacts?.some(({ id }) => id === artifactId));
}

function removePendingDelivery(current: Thread, runId: string, artifactId: string | null) {
  const remaining = current.pendingDeliveries.get(runId)?.filter((delivery) => delivery.artifactId !== artifactId);
  if (remaining?.length) current.pendingDeliveries.set(runId, remaining);
  else current.pendingDeliveries.delete(runId);
}

function artifactsSignature(items: readonly Artifact[] | undefined): string {
  if (!items?.length) return "";
  return items.map((file) => `${file.id}:${file.published ? 1 : 0}`).join("|");
}

function deliveriesSignature(items: readonly PendingDelivery[] | undefined): string {
  if (!items?.length) return "";
  return items.map((delivery) => `${delivery.id}:${delivery.artifactId ?? ""}`).join("|");
}

async function refreshArtifacts(current: Thread, ids: string[], { requireFiles = false } = {}) {
  if (!ids.length) return;
  let changed = false;
  await Promise.all(ids.map(async (id) => {
    const path = `/api/runs/${segment(id)}`;
    const run = current.runs.get(id);
    const source = threadMessage(current, current.source.get(id) ?? "");
    const previousDeliveries = current.pendingDeliveries.get(id);
    const canReadReceipts = current.kind === "group" && has("result-delivery")
      && source?.authorKind === "user" && source.authorId === overview.user.id;
    const shouldCheckReply = canReadReceipts && run?.state === "succeeded" && !run.childRunId
      && !Array.from(current.messages.values()).some(({ runId }) => runId === id);
    const canCache = !!run && isDone(run.state) && !requireFiles
      && (current.kind === "bot" || (!shouldCheckReply && !handoffEndedEarly(run) && !previousDeliveries?.length));
    const cacheKey = canCache ? `${current.kind}:${id}:${runAttempt(run)}:${run.state}` : undefined;
    if (cacheKey && runArtifactsCache.has(cacheKey)) {
      const cached = runArtifactsCache.get(cacheKey)!;
      const prevSig = artifactsSignature(current.artifacts.get(id));
      current.artifacts.set(id, cached);
      if (artifactsSignature(cached) !== prevSig) changed = true;
      return;
    }
    const files = api<Artifact[]>(`${path}/artifacts`).catch((error: unknown) => {
      if (requireFiles) throw error;
      return undefined;
    });
    const [artifacts, deliveries] = await Promise.all([
      files,
      canReadReceipts ? files.then((items) =>
        shouldCheckReply || (items ?? current.artifacts.get(id))?.some(({ published }) => !published)
          ? api<ResultDelivery[]>(`${path}/deliveries`).catch(() => undefined) : undefined) : undefined,
      current.kind === "group" && handoffEndedEarly(run) ? refreshGroupRun(current, id) : undefined,
    ]);
    if (artifacts) {
      const prevSig = artifactsSignature(current.artifacts.get(id));
      const published = new Set(current.artifacts.get(id)?.filter((file) => file.published).map((file) => file.id));
      const next = artifacts.map((file) => published.has(file.id) ? { ...file, published: true } : file);
      current.artifacts.set(id, next);
      if (cacheKey && (current.kind === "bot" || !next.some((file) => !file.published))) {
        if (runArtifactsCache.size >= RUN_ARTIFACTS_CACHE_LIMIT) {
          const oldest = runArtifactsCache.keys().next().value;
          if (oldest !== undefined) runArtifactsCache.delete(oldest);
        }
        runArtifactsCache.set(cacheKey, next);
      }
      if (artifactsSignature(next) !== prevSig) changed = true;
    }
    if (deliveries && current.pendingDeliveries.get(id) === previousDeliveries) {
      const prevDelSig = deliveriesSignature(previousDeliveries);
      const pending = deliveries.filter(({ artifactId, status }) => status === "pending" && !hasPublishedDelivery(current, id, artifactId));
      if (pending.length) current.pendingDeliveries.set(id, pending);
      else current.pendingDeliveries.delete(id);
      if (deliveriesSignature(pending) !== prevDelSig) changed = true;
      if (!current.runs.get(id)?.output && pending.some(({ artifactId }) => artifactId === null)) void refreshGroupRun(current, id);
    }
  }));
  if (changed && thread === current) drawLog(current);
}

function chatActionCard(item: ActionRequest, botName: string) {
  return actionCard(item, botName, {
    reviewGmail: true, reviewRules: true, reviewConnectors: canOpenApps(),
    availableTools: overview.starterTools ?? [], preselectTools: overview.preselectTools,
    allowPersonalCapture: has("bot-memory-capture"),
  });
}

function updateInbox(items: ActionRequest[]) {
  const nextFingerprint = JSON.stringify(items);
  const unchanged = nextFingerprint === inboxFingerprint && inbox.length === items.length;
  inbox = items;
  inboxFingerprint = nextFingerprint;
  locateActions(items);
  const openInbox = document.querySelector<HTMLElement>("#sheet[open] #inbox-items");
  if (openInbox) drawInbox(openInbox);
  if (unchanged || !document.querySelector("#nav-items")) return;
  drawNavUtilities();
  paintActivity();
  if (thread) drawLog(thread);
}

async function refreshInbox({ requireSnapshot = false } = {}) {
  const version = ++inboxVersion;
  try {
    const items = await api<ActionRequest[]>("/api/actions");
    if (version === inboxVersion) updateInbox(items);
  } catch (error) {
    if (requireSnapshot) throw error;
    // The next event or opening the inbox retries the snapshot.
  }
}

async function startInbox() {
  const navigation = document.querySelector("#nav-items");
  const version = ++inboxVersion;
  inboxFeed?.close();
  inboxFeed = undefined;
  if (!has("action-inbox-events")) return refreshInbox();
  const snapshot = await api<ActionInboxSnapshot>("/api/actions/inbox").catch(() => undefined);
  if (version !== inboxVersion || navigation !== document.querySelector("#nav-items")) return;
  if (snapshot) updateInbox(snapshot.items);
  const refresh = () => {
    if (inboxRefresh) return;
    inboxRefresh = setTimeout(() => {
      inboxRefresh = undefined;
      void refreshInbox();
    }, 55);
  };
  inboxFeed = observeEvents<ActionInboxEvent>("/api/actions/events", snapshot?.eventCursor ?? 0, refresh, (status) => {
    if (status === "connected") refresh();
    if (status === "unavailable") {
      inboxFeed = undefined;
      inboxVersion++;
      updateInbox([]);
    }
  });
}

function currentSteps(current: Thread, run: Run) {
  const snapshot = current.steps.get(run.id);
  if (snapshot?.attempt === runAttempt(run) && snapshot.state === run.state) return snapshot;
}

function stepButton(current: Thread, run: Run, badge = "") {
  const id = h(run.id);
  const stats = stepStats(currentSteps(current, run));
  return `<button type="button" class="step-toggle" data-cmd="steps" data-id="${id}" aria-controls="steps-${id}"
    aria-expanded="${current.expandedSteps.has(run.id)}" title="Task steps">
    ${badge || "Steps"}<span data-step-stats="${id}">${h(stats)}</span>${navIcon("m9 6 6 6-6 6")}</button>`;
}

function stepPanel(current: Thread, run: Run) {
  const snapshot = currentSteps(current, run);
  return `<div class="step-panel" id="steps-${h(run.id)}"${current.expandedSteps.has(run.id) ? "" : " hidden"}>
    <div data-step-list>${snapshot && current.expandedSteps.has(run.id) ? stepList(snapshot) : "Loading steps…"}</div>
    <button type="button" data-cmd="run-trajectory" data-id="${h(run.id)}">Full trajectory</button></div>`;
}

function updateLiveStepDOM(current: Thread, run: Run) {
  const id = CSS.escape(run.id);
  const snapshot = currentSteps(current, run);
  const step = snapshot?.activeStep ?? undefined;
  const badge = document.querySelector<HTMLElement>(`[data-live-status="${id}"]`);
  if (badge) {
    const label = formatActiveStepBadge(step);
    if (badge.textContent !== label) badge.textContent = label;
    if (step) badge.dataset.activeStep = step.category;
    else delete badge.dataset.activeStep;
  }
  const metaEl = document.querySelector<HTMLElement>(`[data-live-meta="${id}"]`);
  if (metaEl) {
    const meta = step ? formatActiveStepMeta(step) : "";
    metaEl.textContent = meta;
    metaEl.hidden = !meta;
  }
  const stats = document.querySelector<HTMLElement>(`[data-step-stats="${id}"]`);
  if (stats) stats.textContent = stepStats(snapshot);
  const list = document.querySelector<HTMLElement>(`#steps-${id}:not([hidden]) [data-step-list]`);
  if (list) list.innerHTML = snapshot ? stepList(snapshot) : "Steps unavailable.";
}

function fetchSteps(current: Thread, run: Run) {
  const id = run.id;
  const key = [id, runAttempt(run), run.state].join("/");
  if (current.liveStepFetching.has(key)) return;
  current.liveStepFetching.add(key);
  const stale = () => thread !== current || current.runs.get(id)?.state !== run.state ||
    runAttempt(current.runs.get(id)) !== runAttempt(run);
  void api<TrajectoryRun>(`/api/runs/${segment(id)}/trajectory`)
    .then(traj => {
      if (stale() || traj.attempt !== runAttempt(run)) return;
      // Waiting for a person, a desktop or a child is projected from a running lease.
      if (traj.state !== run.state && !(traj.state === "running" && run.state.startsWith("waiting_"))) return;
      current.steps.set(id, { ...traj, state: run.state });
      updateLiveStepDOM(current, run);
    })
    .catch(() => {
      if (stale()) return;
      current.steps.delete(id);
      updateLiveStepDOM(current, run);
    })
    .finally(() => { current.liveStepFetching.delete(key); });
}

function syncLiveSteps(current: Thread) {
  if (!has("run-trajectory") || thread !== current) return;
  let polling = false;
  for (const run of current.runs.values()) {
    if (!currentSteps(current, run)) current.steps.delete(run.id);
    // Peers can see the group reply but cannot query its owner's trajectory.
    if (current.kind === "group" && !document.getElementById("steps-" + run.id)) continue;
    if (run.state === "running") {
      fetchSteps(current, run);
      polling = true;
    } else if (current.expandedSteps.has(run.id) && !current.steps.has(run.id)) fetchSteps(current, run);
  }
  clearTimeout(current.liveStepTimer);
  current.liveStepTimer = polling ? setTimeout(() => syncLiveSteps(current), 1000) : undefined;
}

function groupFileLink(file: Artifact, owned: boolean, pending: readonly PendingDelivery[]) {
  return artifactLink(file, { canPublish: owned && !pending.some(({ artifactId }) => artifactId === file.id),
    compactShare: true, viewer: true, canPreview: has("artifact-preview") });
}

function runCard(current: Thread, run: Run, owned: boolean, replyFiles: readonly ArtifactReference[] = []) {
  const waiting = current.kind === "bot" && run.state === "waiting_child";
  const progress = waiting ? current.specialists?.get(run.id)?.map(s => `${s.name} (${s.role}) · ${labels[s.state]}`).join(" · ") : "";
  // A handoff mirrors the receiver's terminal state onto its parent. Show the failure once,
  // but keep the parent's own trajectory and files accessible.
  const child = current.kind === "group" && run.childRunId ? current.runs.get(run.childRunId) : undefined;
  const transferred = child?.parentRunId === run.id && handoffEndedEarly(child)
    && run.state === child.state && run.error === child.error ? child : undefined;
  const stage = transferred ? `To ${nameOf(transferred.botId)}` : run.teamProgress ? "Team" : run.parentRunId ? "Handoff" : run.childRunId ? "Started handoff" : "";
  const action = inbox.filter(({ runId }) => runId === run.id);
  const artifacts = (current.artifacts.get(run.id) ?? []).filter((file) => !replyFiles.some(({ id }) => id === file.id));
  const pending = owned ? current.pendingDeliveries.get(run.id) ?? [] : [];
  if (current.kind === "bot" && run.state === "succeeded" && !artifacts.length) return runProgressTimeline(run);
  const continuing = isContinuing(run);
  const effectiveState = continuing ? "running" : run.state;
  const liveStep = run.state === "running" ? currentSteps(current, run)?.activeStep ?? undefined : undefined;
  const displaySteps = owned && has("run-trajectory") && effectiveState !== "queued";
  const liveMeta = liveStep ? formatActiveStepMeta(liveStep) : "";
  const status = transferred ? "Handed off" : waiting ? (progress ? "Waiting for specialist" : "Waiting for reply")
    : continuing ? "Working…" : run.state === "running" ? formatActiveStepBadge(liveStep) : labels[run.state];
  const badge = `<span class="status" data-state="${transferred ? "handed-off" : h(effectiveState)}"${effectiveState === "running" ? ` data-live-status="${h(run.id)}"` : ""}${liveStep ? ` data-active-step="${h(liveStep.category)}"` : ""}>${h(status)}</span>`;
  const more = `
      ${owned && has("run-trajectory") ? `<button type="button" data-cmd="run-trajectory" data-id="${h(run.id)}">Trajectory</button>` : ""}
      ${current.kind === "group" && !harnessOf(run.botId) && has("bot-computer") && overview.bots.some(({ id, shared }) => id === run.botId && !shared)
        ? desktopButton(run.botId, nameOf(run.botId), run.id, undefined, runAttempt(run)) : ""}
      ${owned && has("run-steering") && !harnessOf(run.botId) && (waiting || ["running", "waiting_user", "waiting_computer"].includes(effectiveState))
        ? `<button type="button" data-cmd="steer" data-id="${h(run.id)}">Add instruction</button>` : ""}
      ${owned && canStop(run) ? `<button type="button" data-cmd="cancel" data-id="${h(run.id)}" data-attempt="${runAttempt(run)}">Stop this task</button>` : ""}
      ${current.kind === "group" ? `<button type="button" data-cmd="artifacts" data-id="${h(run.id)}">Files</button>` : ""}`;
  return `<section class="run-card" data-run-id="${h(run.id)}">
    ${current.kind === "group" ? avatar(nameOf(run.botId), "bot", memberAvatarUrl(current, run.botId)) : ""}
    <div class="run-header">
    <span class="run-stage">${h(current.kind === "group" ? nameOf(run.botId) : progress ?? "")}${stage ? ` <span class="muted">· ${stage}</span>` : ""}</span>
    ${displaySteps ? stepButton(current, run, badge) : badge}
    <div class="actions">
      ${owned && run.state === "queued" && !continuing && !run.triggerSource ? `
        <button type="button" data-cmd="edit-queued" data-id="${h(run.id)}" data-attempt="${runAttempt(run)}">Edit queued message</button>
        <button type="button" data-cmd="remove-queued" data-id="${h(run.id)}" data-attempt="${runAttempt(run)}">Remove from queue</button>`
        : ""}
      ${owned && handoffEndedEarly(run) && current.retryableHandoffs.has(run.id)
        ? `<button type="button" data-cmd="retry-handoff" data-id="${h(run.id)}" data-attempt="${h(run.attempt ?? 0)}">Retry handoff</button>` : ""}
    </div>
    ${more.trim() ? `<details class="run-details" data-sources="task-${h(run.id)}">
      <summary aria-label="Task details" title="Task details">•••</summary>
      <div class="actions">${more}</div>
      ${run.state === "running" && has("run-trajectory") ? `<p class="muted run-live-meta" data-live-meta="${h(run.id)}"${liveMeta ? "" : " hidden"}>${h(liveMeta)}</p>` : ""}
    </details>` : ""}
    </div>
    ${displaySteps ? stepPanel(current, run) : ""}
    ${run.teamProgress ? `<p class="muted" data-team-progress>${run.teamProgress.completed} of ${run.teamProgress.total} drafts ready${run.teamProgress.unavailable ? ` · ${run.teamProgress.unavailable} unavailable` : ""}</p>` : ""}
    ${runProgressTimeline(run)}
    ${current.kind === "group" ? outputPreview(run) : ""}
    ${run.output && pending.some(({ artifactId }) => artifactId === null)
      ? `<div class="message-text markdown" data-pending-reply>${renderMarkdown(run.output)}</div>` : ""}
    ${pending.map(({ id, artifactId }) => {
      const file = current.artifacts.get(run.id)?.find((item) => item.id === artifactId);
      const label = artifactId ? file?.name ?? "Group file" : "Group reply";
      return `<div class="actions"><span class="muted">${h(label)} · pending delivery</span>
        <button type="button" data-cmd="retry-delivery" data-id="${h(id)}" data-run="${h(run.id)}"
          ${artifactId ? `aria-label="${h(`Retry delivery ${label}`)}"` : ""}>Retry delivery</button></div>`;
    }).join("")}
    ${!transferred && run.error && run.state !== "cancelled" ? `<p class="muted">${h(runFailure(run))}</p>` : ""}
    ${(() => {
      const expired = owned && run.state === "interrupted" && run.error === "action_expired"
        ? current.expiredApprovals.get(run.id) : undefined;
      if (owned && run.state === "interrupted" && run.error === "action_expired" && !expired) {
        void fetchExpiredApproval(current, run.id);
      }
      const canRequestApproval = !!expired?.canRequestApproval;
      const canReusePrompt = current.kind === "bot" && !run.triggerSource && !!run.input
        && ["failed", "cancelled", "interrupted"].includes(run.state)
        && !isHidden(threadMessage(current, current.source.get(run.id) ?? ""));
      const preview = expired?.actions.length
        ? expiredApprovalCard(expired, nameOf(run.botId), (key, text) => { copyTexts.set(key, text); return key; }) : "";
      const buttons = canRequestApproval || canReusePrompt ? `<div class="actions">
        ${canRequestApproval ? `<button type="button" class="primary" data-cmd="request-approval" data-id="${h(run.id)}">Request approval again</button>` : ""}
        ${canReusePrompt ? `<button type="button" class="step-toggle" data-cmd="reuse-prompt" data-id="${h(run.id)}">Edit and retry</button>` : ""}
      </div>` : "";
      return preview + buttons;
    })()}
    ${action.map((item) => chatActionCard(item, nameOf(item.botId))).join("")}
    ${artifacts.map((item) => current.kind === "bot" ? fileLink(item, has("run-input-artifacts"))
      : groupFileLink(item, owned, pending)).join("")}</section>`;
}

function formatProgressTime(at: string) {
  const parsed = new Date(at);
  if (Number.isNaN(parsed.getTime())) return "";
  return parsed.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}

function renderProgressItem(u: NonNullable<Run["progressUpdates"]>[number]) {
  const stamp = formatProgressTime(u.at);
  return `<li class="run-progress-item" data-progress-kind="${h(u.kind)}">${stamp ? `<time class="run-progress-time" datetime="${h(u.at)}">${h(stamp)}</time>` : ""}<span class="run-progress-text">${h(u.text)}</span></li>`;
}

function runProgressTimeline(run: Run) {
  const updates = run.progressUpdates;
  if (!updates?.length) return "";
  if (isDone(run.state)) {
    const count = updates.length;
    const list = `<ul class="run-progress-list">${updates.map(renderProgressItem).join("")}</ul>`;
    return `<details class="run-progress" data-run-progress="${h(run.id)}"><summary class="muted">Progress (${count} ${count === 1 ? "update" : "updates"})</summary>${list}</details>`;
  }
  if (updates.length > 3) {
    const earlier = updates.slice(0, -2);
    const recent = updates.slice(-2);
    return `<div class="run-progress" data-run-progress="${h(run.id)}"><details class="run-progress-earlier"><summary class="muted">Earlier updates (${earlier.length})</summary><ul class="run-progress-list">${earlier.map(renderProgressItem).join("")}</ul></details><ul class="run-progress-list">${recent.map(renderProgressItem).join("")}</ul></div>`;
  }
  return `<div class="run-progress" data-run-progress="${h(run.id)}"><ul class="run-progress-list">${updates.map(renderProgressItem).join("")}</ul></div>`;
}

function outputPreview(run: Run, botName?: string) {
  return `<div data-stream-preview="${h(run.id)}"${run.outputPreview ? "" : " hidden"}>
    ${botName ? `<div class="byline">${h(botName)}</div>` : ""}
    ${renderStreamPreview(run.outputPreview ?? "")}</div>`;
}

// Allow only layout rounding. Even a short scroll up should pause following.
function atLogEnd(log: HTMLElement) {
  return log.scrollHeight - log.clientHeight - log.scrollTop <= 2;
}

function followLogEnd(log: HTMLElement) {
  log.scrollTop = log.scrollHeight;
  const button = document.querySelector<HTMLButtonElement>("#jump-to-bottom");
  if (button && !button.hidden) button.hidden = true;
}

function flushOutputPreviews(current: Thread) {
  if (current.previewFrame !== undefined) {
    cancelAnimationFrame(current.previewFrame);
    current.previewFrame = undefined;
  }
  if (current.previewTimer !== undefined) {
    clearTimeout(current.previewTimer);
    current.previewTimer = undefined;
  }
  if (thread !== current || !current.pendingPreviewRuns.size) return;
  const ids = [...current.pendingPreviewRuns];
  current.pendingPreviewRuns.clear();
  const log = document.querySelector<HTMLElement>("#chat-log");
  if (!log) return;
  const nearBottom = atLogEnd(log);
  let updated = false;
  for (const id of ids) {
    const run = current.runs.get(id);
    if (!run) continue;
    const raw = run.outputPreview ?? "";
    const previews = log.querySelectorAll<HTMLElement>(`[data-stream-preview="${CSS.escape(id)}"]`);
    if (!previews.length) {
      drawLog(current);
      return;
    }
    if (current.lastRenderedPreview.get(id) === raw) continue;
    for (const preview of previews) {
      const text = preview.querySelector<HTMLElement>("[data-stream-output]");
      if (text) {
        updateStreamPreview(text, raw);
        if (current.kind === "group") highlightMentions(text, current.members);
      }
      const nextHidden = !raw;
      if (preview.hidden !== nextHidden) preview.hidden = nextHidden;
    }
    current.lastRenderedPreview.set(id, raw);
    updated = true;
  }
  current.lastPreviewFlush = performance.now();
  if (!updated) return;
  if (nearBottom) followLogEnd(log);
  else updateJumpToBottom();
}

function updateOutputPreview(current: Thread, run: Run) {
  const log = $("#chat-log");
  if (!log.querySelector(`[data-stream-preview="${CSS.escape(run.id)}"]`)) return drawLog(current);
  current.pendingPreviewRuns.add(run.id);
  if (typeof requestAnimationFrame !== "function") {
    flushOutputPreviews(current);
    return;
  }
  if (current.previewFrame !== undefined || current.previewTimer !== undefined) return;
  const elapsed = performance.now() - current.lastPreviewFlush;
  // Limit layout work for large previews even when rendering plain text.
  const interval = streamPreviewInterval(run.outputPreview ?? "");
  const scheduleFrame = () => {
    current.previewFrame = requestAnimationFrame(() => {
      current.previewFrame = undefined;
      flushOutputPreviews(current);
    });
  };
  if (elapsed >= interval) {
    scheduleFrame();
  } else {
    current.previewTimer = setTimeout(() => {
      current.previewTimer = undefined;
      if (thread === current && current.pendingPreviewRuns.size) scheduleFrame();
    }, interval - elapsed);
  }
}

// Keep button hysteresis separate from the decision to follow new content.
function updateJumpToBottom() {
  const log = document.querySelector<HTMLElement>("#chat-log");
  const button = document.querySelector<HTMLButtonElement>("#jump-to-bottom");
  if (!log || !button) return;
  const distance = log.scrollHeight - log.scrollTop - log.clientHeight;
  if (distance > 180) {
    if (button.hidden) button.hidden = false;
  } else if (distance < 90) {
    if (!button.hidden) button.hidden = true;
  }
}

/** Drops registry entries whose Copy buttons are no longer rendered. */
function pruneCopyTexts(rootEl: ParentNode = document) {
  if (!copyTexts.size) return;
  const live = new Set<string | undefined>();
  for (const node of rootEl.querySelectorAll<HTMLElement>("[data-copy-key]")) live.add(node.dataset.copyKey);
  for (const key of copyTexts.keys()) if (!live.has(key)) copyTexts.delete(key);
}

const draftStarters = [
  ["Plan a task", "Break this goal into steps and flag any missing information. My goal is "],
  ["Draft a reply", "Draft a short, friendly reply to this message.\n\n"],
  ["Compare options", "Compare the trade-offs and recommend an option. I'm choosing between "],
] as const;

const onboardingDrafts = new Map<string, string>();
let connectedApps: string[] = [];
let connectedAppsRequested = false;

function refreshConnectedApps() {
  if (connectedAppsRequested || !has("app-connections")) return;
  connectedAppsRequested = true;
  api<AppConnection[]>("/api/connections").then((list) => {
    const next = list.filter(({ status }) => status === "active").map(({ toolkit }) => toolkit);
    if (next.join("\n") === connectedApps.join("\n")) return;
    connectedApps = next;
    if (thread?.kind === "bot" && document.querySelector("[data-onboarding]")) drawLog(thread);
  }).catch(() => { connectedAppsRequested = false; });
}

function botOnboarding(current: Thread) {
  const bot = overview.bots.find(({ id }) => id === current.id);
  if (current.kind !== "bot" || !needsOnboarding(bot, !current.messages.size && !current.runs.size && !current.before)) return "";
  refreshConnectedApps();
  const copy = onboardingCopy;
  const owner = overview.user.kind === "service" ? "" : overview.user.name;
  const letters = ["A", "B", "C", "D", "E"];
  const suggestions = onboardingOptions(connectedApps);
  const options = suggestions.map(({ label }, index) =>
    '<button type="button" class="onboarding-option" data-cmd="onboarding-choice" data-id="' + index + '">'
    + '<span class="onboarding-letter" aria-hidden="true">' + letters[index] + '</span><span>' + h(label) + '</span></button>').join("");
  return '<div class="onboarding" data-onboarding="' + h(current.id) + '">'
    + '<div class="line answer">' + threadAvatar(current) + '<div>'
    + '<div class="byline"><strong>' + h(current.name) + '</strong></div>'
    + '<div class="message-text" data-onboarding-greeting>' + h(copy.greeting(owner, current.name)) + '</div></div></div>'
    + '<section class="onboarding-card" aria-label="' + h(copy.prompt) + '">'
    + '<p class="onboarding-prompt">' + h(copy.prompt) + '</p>'
    + options
    + '<form class="onboarding-other" data-onboarding-other>'
    + '<span class="onboarding-letter" aria-hidden="true">' + letters[suggestions.length] + '</span>'
    + '<input name="other" maxlength="' + hostExecutionInputLimit + '" autocomplete="off" aria-label="' + h(copy.somethingElse) + '"'
    + ' placeholder="' + h(copy.placeholder) + '" value="' + h(onboardingDrafts.get(current.id) ?? "") + '">'
    + '<button type="submit" class="onboarding-send"' + ((onboardingDrafts.get(current.id) ?? "").trim() ? "" : " disabled") + '>' + h(copy.send) + '</button>'
    + '</form></section></div>';
}

async function startOnboarding(current: Thread, text: string) {
  const field = $<HTMLTextAreaElement>("#message-text");
  if (current.kind !== "bot" || !text.trim() || field.disabled || field.value.trim()) return;
  field.value = text.trim();
  field.dispatchEvent(new Event("input", { bubbles: true }));
  await $<HTMLFormElement>("#composer").requestSubmit();
  if (!field.value.trim()) onboardingDrafts.delete(current.id);
}

function conversationStarters(current: Thread) {
  const onboarding = botOnboarding(current);
  if (onboarding) return onboarding;
  const group = current.kind === "group";
  const actions = group
    ? `<button type="button" data-cmd="pick-mentions">Mention a Bot</button>
       <button type="button" data-cmd="members">View group members</button>`
    : draftStarters.map(([title], index) =>
      `<button type="button" data-cmd="start-draft" data-id="${index}">${h(title)}</button>`).join("");
  return `<div class="empty">${threadAvatar(current)}<h2>${h(current.name)}</h2>
    <p>${group ? "Send a message or mention a Bot." : "Send a message to start the conversation."}</p>
    <div class="draft-starters">${actions}</div></div>`;
}

function drawLog(current: Thread, forceScroll = false) {
  if (thread !== current) return;
  if (current.previewFrame !== undefined) {
    cancelAnimationFrame(current.previewFrame);
    current.previewFrame = undefined;
  }
  if (current.previewTimer !== undefined) {
    clearTimeout(current.previewTimer);
    current.previewTimer = undefined;
  }
  current.pendingPreviewRuns.clear();
  current.lastRenderedPreview.clear();
  // Switching between Send, Stop and Steer can resize the composer.
  // Read the user's scroll position while the old viewport is still intact.
  const log = $("#chat-log");
  const nearBottom = atLogEnd(log);
  const oldTop = log.scrollTop;
  updateSendButton(current);
  previewThread(current);
  for (const run of current.runs.values()) trackRun(run);
  const focused = log.contains(document.activeElement) ? document.activeElement as HTMLElement : null;
  if (focused instanceof HTMLInputElement || focused instanceof HTMLTextAreaElement) {
    // Defer through focus transfer so the submit button or another field in the same form can receive focus/click.
    focused.onblur = event => {
      const next = event.relatedTarget;
      const flush = () => { if (log.isConnected) drawLog(current); };
      if ((next instanceof HTMLButtonElement || next instanceof HTMLInputElement || next instanceof HTMLTextAreaElement) && next.form === focused.form) {
        next.addEventListener("blur", flush, { once: true });
      } else setTimeout(flush, 0);
    };
    return;
  }
  const answers = () => log.querySelectorAll<HTMLInputElement>(".answer-form input");
  const drafts = new Map<string | undefined, string>();
  for (const input of answers()) drafts.set(input.form?.dataset.id, input.value);
  const botProposalDrafts = new Map<string, ProposeBotDraft>();
  for (const form of log.querySelectorAll<HTMLFormElement>(".propose-bot-form")) {
    const draft = readProposeBotForm(form);
    if (form.dataset.id && draft) botProposalDrafts.set(form.dataset.id, draft);
  }
  let anchor: HTMLElement | undefined;
  let offset = 0;
  if (!nearBottom && !forceScroll) {
    const top = log.getBoundingClientRect().top;
    for (const node of log.querySelectorAll<HTMLElement>("[data-message-id]")) {
      const rect = node.getBoundingClientRect();
      if (rect.bottom > top) { anchor = node; offset = rect.top; break; }
    }
  }
  const focusedDetails = focused?.matches("details[data-sources] > summary") ? focused.parentElement?.dataset.sources : undefined;
  const focusKey = focused instanceof HTMLButtonElement ? { ...focused.dataset } : undefined;
  const openMenuState = captureOpenMessageMenu(log, focused);
  const expandedSources = new Set<string | undefined>();
  for (const node of log.querySelectorAll<HTMLDetailsElement>("details[data-sources][open]")) {
    expandedSources.add(node.dataset.sources);
  }
  const privateEntries = current.kind === "bot" ? renderPrivateEntries(current) : undefined;
  const located = current.located ? [current.located.source, current.located.reply]
    .filter((message): message is GroupMessage => !!message && !current.messages.has(message.id)) : [];
  const context = located.length ? `<section aria-label="Earlier task message">
    <div class="actions"><span class="muted">Found an earlier task message</span>
      <button type="button" data-cmd="clear-located">Back to latest messages</button></div>
    ${renderGroup(current, located)}</section>` : "";
  const groupEntries = current.kind === "group" && !context ? renderGroupEntries(current) : undefined;
  const mentionKey = current.kind === "group"
    ? current.members.filter(m => m.kind === "bot").map(m => m.name.trim()).filter(Boolean).sort().join("\0")
    : "";
  const existingInner = log.firstElementChild?.classList.contains("log-inner") ? log.firstElementChild as HTMLElement : null;
  const canPatchPrivate = !!(privateEntries && privateEntries.length > 0 && !context && existingInner
    && existingInner.querySelector(":scope > article.turn[data-run-anchor]"));
  const canPatchGroup = !!(groupEntries && groupEntries.length > 0 && existingInner
    && existingInner.querySelector(":scope > article.room-turn[data-room-turn]"));
  const patchEntries = canPatchPrivate ? privateEntries : canPatchGroup ? groupEntries : undefined;
  let patchedGroup = false;
  const dirtyGroupNodes: HTMLElement[] = [];
  if (patchEntries && existingInner) {
    const attrName = canPatchPrivate ? "runAnchor" : "roomTurn";
    let olderBtn = existingInner.querySelector<HTMLButtonElement>(":scope > button.older");
    if (current.before) {
      if (!olderBtn) {
        olderBtn = document.createElement("button");
        olderBtn.className = "older";
        olderBtn.type = "button";
        olderBtn.dataset.cmd = "older";
        olderBtn.textContent = "Load earlier messages";
        existingInner.prepend(olderBtn);
      }
    } else if (olderBtn) {
      olderBtn.remove();
      olderBtn = null;
    }
    const existingNodes = new Map<string, HTMLElement>();
    for (const child of [...existingInner.children]) {
      if (child === olderBtn) continue;
      const anchorKey = (child as HTMLElement).dataset?.[attrName];
      if (anchorKey) existingNodes.set(anchorKey, child as HTMLElement);
      else child.remove();
    }
    const nextKeys = new Set(patchEntries.map((entry) => entry.key));
    for (const [key, node] of existingNodes) {
      if (!nextKeys.has(key)) {
        node.remove();
        existingNodes.delete(key);
        current.renderedTurns.delete(key);
      }
    }
    const tpl = document.createElement("template");
    let cursor: ChildNode | null = olderBtn ? olderBtn.nextSibling : existingInner.firstChild;
    for (const { key, html } of patchEntries) {
      const prevNode = existingNodes.get(key);
      let node: HTMLElement;
      if (prevNode && current.renderedTurns.get(key) === html) {
        node = prevNode;
      } else {
        tpl.innerHTML = html;
        node = tpl.content.firstElementChild as HTMLElement;
        current.renderedTurns.set(key, html);
        if (canPatchGroup) dirtyGroupNodes.push(node);
        if (prevNode) {
          prevNode.replaceWith(node);
          if (cursor === prevNode) cursor = node;
        }
      }
      if (node !== cursor) existingInner.insertBefore(node, cursor);
      cursor = node.nextSibling;
    }
    patchedGroup = canPatchGroup;
  } else {
    current.renderedTurns.clear();
    const recent = privateEntries
      ? privateEntries.map((entry) => { current.renderedTurns.set(entry.key, entry.html); return entry.html; }).join("")
      : groupEntries
        ? groupEntries.map((entry) => { current.renderedTurns.set(entry.key, entry.html); return entry.html; }).join("")
        : renderGroup(current);
    log.innerHTML = `<div class="log-inner">${context}${current.before ? '<button class="older" type="button" data-cmd="older">Load earlier messages</button>' : ""}
    ${recent || conversationStarters(current)}</div>`;
  }
  if (current.kind === "group") {
    if (!patchedGroup || current.renderedMentionKey !== mentionKey) {
      highlightMentions(log, current.members);
    } else {
      for (const node of dirtyGroupNodes) highlightMentions(node, current.members);
    }
    current.renderedMentionKey = mentionKey;
  }
  if (expandedSources.size > 0 || focusedDetails) {
    for (const node of log.querySelectorAll<HTMLDetailsElement>("details[data-sources]")) {
      if (expandedSources.has(node.dataset.sources)) node.open = true;
      if (focusedDetails && node.dataset.sources === focusedDetails) {
        node.querySelector<HTMLElement>(":scope > summary")?.focus({ preventScroll: true });
      }
    }
  }
  if (forceScroll || nearBottom) {
    followLogEnd(log);
  } else {
    // Native anchoring may already have compensated for a prepend. Apply
    // only the remaining drift, without resetting an ongoing gesture.
    const restored = anchor && (log.contains(anchor) ? anchor : messageElement(anchor.dataset.messageId!));
    if (restored) {
      const drift = restored.getBoundingClientRect().top - offset;
      if (Math.abs(drift) >= 1) log.scrollTop += drift;
    } else if (log.scrollTop !== oldTop) {
      log.scrollTop = oldTop;
    }
    updateJumpToBottom();
  }
  if (drafts.size > 0) {
    for (const input of answers()) input.value = drafts.get(input.form?.dataset.id) ?? "";
  }
  for (const form of log.querySelectorAll<HTMLFormElement>(".propose-bot-form")) {
    const id = form.dataset.id;
    const saved = id ? (botProposalDrafts.get(id) ?? proposeBotDrafts.get(id)) : undefined;
    if (saved) applyProposeBotDraft(form, saved);
  }
  if (openMenuState) restoreOpenMessageMenu(openMenuState);
  else if (focusKey?.cmd) [...log.querySelectorAll<HTMLButtonElement>("button[data-cmd]")]
    .find((button) => Object.entries(focusKey).every(([key, value]) => button.dataset[key] === value))?.focus({ preventScroll: true });
  else if (focused?.dataset.messageId) messageElement(focused.dataset.messageId)?.focus({ preventScroll: true });
  else if (focused?.dataset.runAnchor) runAnchor(focused.dataset.runAnchor)?.focus({ preventScroll: true });
  pruneCopyTexts(log);
  syncLiveSteps(current);
}

function quoteText({ authorName, text }: MessageQuote) {
  const excerpt = text.replace(/\s+/g, " ").trim().slice(0, 160).toWellFormed();
  return `<strong>${h(authorName)}</strong><span>${h(excerpt || "File message")}${text.length > 160 ? "…" : ""}</span>`;
}

function renderQuote(current: Thread, quote?: MessageQuote) {
  if (!quote) return "";
  const content = quoteText(quote);
  return threadMessage(current, quote.messageId)
    ? `<button class="quote" type="button" data-cmd="jump-to-quote" data-id="${h(quote.messageId)}"
      aria-label="Go to quoted message">${content}</button>`
    : `<blockquote class="quote">${content}</blockquote>`;
}

function quoteAction(message: Message | GroupMessage | undefined, own: boolean, copy = "") {
  if (!message) return "";
  // Without message quotes the #370 toolbar is not offered, but the #367 Copy button still is.
  if (!has("message-quotes")) return copy ? `<div class="message-actions">${copy}</div>` : "";
  const state = messageState();
  // With the #370 toolbar the icon Copy button is the only Copy control: the #367 text "Copy" button is not
  // added beside it (that duplicate showed two Copy buttons). Its raw-text key moves onto the toolbar instead.
  const copyKey = copy ? / data-copy-key="([^"]*)"/.exec(copy)?.[1] ?? "" : "";
  return messageFlags(message) + messageActions({ id: message.id, own, pinned: state.pinned.has(message.id),
    edited: state.edited.has(message.id), hasRequestId: !!message.runId || message.authorKind === "user" }, copyKey);
}

// Copy buttons (issue #367). The raw message text is kept in a registry keyed by the rendered button
// rather than in the DOM, so the visible message text never includes button labels or hidden copies.
const copyTexts = new Map<string, string>();
// Keys are stable across redraws so keyboard focus can return to the same Copy button.
function copyAction(key: string, text: string | null | undefined, label = "Copy message") {
  if (!text) return "";
  copyTexts.set(key, text);
  return `<button class="copy-action" type="button" data-cmd="copy-message" data-copy-key="${key}"
    aria-label="${h(label)}">Copy</button>`;
}

async function copyFromButton(button: HTMLButtonElement, text: string | undefined, what: string) {
  const result = text === undefined ? "failed" : await copyText(text);
  showCopyFeedback(button, result, "Copy");
  notice(result === "copied" ? `${what} copied to the clipboard.`
    : `Could not copy the ${what.toLowerCase()}. Your browser blocked clipboard access; select the text and copy it manually.`);
}

function messageAnchor(message?: Message | GroupMessage) {
  if (!message) return 'class="message-content"';
  const state = messageState();
  const classes = ["message-content", state.pinned.has(message.id) ? "pinned" : "", state.reported.has(message.id) ? "reported" : "",
    highlightedMessage?.id === message.id ? "quote-highlight" : ""].filter(Boolean);
  return `class="${classes.join(" ")}" data-message-id="${h(message.id)}" tabindex="0"`;
}

/** Text shown for a message, honoring a local edit made from the message menu. */
function shownText(message: Message | GroupMessage | undefined, fallback: string) {
  return (message && messageState().edited.get(message.id)) ?? fallback;
}

function isHidden(message?: Message | GroupMessage) {
  return !!message && messageState().hidden.has(message.id);
}

function messageFlags(message: Message | GroupMessage) {
  const state = messageState();
  return `${state.pinned.has(message.id) ? '<span class="message-flag" data-flag="pinned">📌 Pinned</span>' : ""}`
    + `${state.edited.has(message.id) ? '<span class="message-flag" data-flag="edited">Edited</span>' : ""}`
    + `${state.reported.has(message.id) ? '<span class="message-flag" data-flag="reported">Reported</span>' : ""}`;
}

function threadMessage(current: Thread, id: string) {
  return current.messages.get(id) ?? [current.located?.source, current.located?.reply].find((message) => message?.id === id);
}

function messageElement(id: string) {
  return $("#chat-log").querySelector<HTMLElement>(`[data-message-id="${CSS.escape(id)}"]`);
}

function runAnchor(id: string) {
  return $("#chat-log").querySelector<HTMLElement>(`[data-run-anchor="${CSS.escape(id)}"]`);
}

function artifactsNeedCard(current: Thread, run: Run, files: readonly ArtifactReference[]) {
  return current.artifacts.get(run.id)?.some(file => !files.some(f => f.id === file.id));
}

function renderPrivateEntries(current: Thread): { key: string; html: string }[] {
  const replies = new Map([...current.messages.values()].filter(({ runId }) => runId).map((message) => [message.runId, message]));
  const instant = new Map<string, Message | GroupMessage>();
  for (const message of current.messages.values()) {
    if (message.authorKind === "bot" && !message.runId && message.replyTo) instant.set(message.replyTo.messageId, message);
  }
  const sources = new Set(current.source.values());
  const updates = new Map<string, (Message | GroupMessage)[]>();
  for (const message of current.messages.values()) {
    if (message.authorKind !== "user" || !message.replyTo || sources.has(message.id)) continue;
    const origin = message.replyTo.messageId;
    let list = updates.get(origin);
    if (!list) { list = []; updates.set(origin, list); }
    list.push(message);
  }
  return [...current.runs.values()].map((run) => {
    const source = current.messages.get(current.source.get(run.id) ?? "");
    const reply = replies.get(run.id);
    const replyFiles = reply?.artifacts ?? [];
    const sourceIds = new Set(reply?.sourceArtifactIds);
    const files = replyFiles.filter(file => !sourceIds.has(file.id));
    const sources = replyFiles.filter(file => sourceIds.has(file.id));
    const instructions = (source && updates.get(source.id)) ?? [];
    const ownSource = !source || source.authorKind === "user";
    const replySteps = has("run-trajectory") && run.state === "succeeded" && !artifactsNeedCard(current, run, replyFiles);
    const html = `<article class="turn" data-run-anchor="${h(run.id)}" tabindex="-1">
      ${isHidden(source) ? "" : `<div class="line own"><div ${messageAnchor(source)}>
        ${run.triggerSource ? `<div class="byline">${h(automationLabel(run))}</div>` : ""}
        ${renderQuote(current, source?.replyTo)}
        <div class="message-text">${h(shownText(source, run.input))}</div>
        ${source?.artifacts?.map((file) => fileLink(file, has("run-input-artifacts"))).join("") ?? ""}${quoteAction(source, ownSource, copyAction(`input:${run.id}`, shownText(source, run.input)))}</div></div>`}
      ${instructions.filter(update => !isHidden(update)).map(update => {
        const response = instant.get(update.id);
        return `<div class="line own"><div ${messageAnchor(update)}>
          ${response ? "" : '<div class="byline">Task update</div>'}<div class="message-text">${h(shownText(update, update.text))}</div>${quoteAction(update, true, copyAction(`message:${update.id}`, shownText(update, update.text)))}</div></div>
          ${response && !isHidden(response) ? `<div class="line answer">${threadAvatar(current)}<div ${messageAnchor(response)}>
            <div class="message-text">${h(shownText(response, response.text))}</div></div></div>` : ""}`;
      }).join("")}
      <div class="line answer">${threadAvatar(current)}<div ${messageAnchor(reply)}>
        ${isHidden(reply) ? '<div class="message-text muted" data-deleted-reply>Message deleted</div>'
          : run.output ? `<div class="byline"><strong>${h(current.name)}</strong>
            ${reply ? `<time datetime="${h(reply.at)}">${time(reply.at)}</time>` : ""}
            ${replySteps ? stepButton(current, run) : ""}</div>
            ${replySteps ? stepPanel(current, run) : ""}
            ${renderQuote(current, reply?.replyTo)}<div class="message-text markdown">${renderMarkdown(shownText(reply, run.output))}</div>` :
          outputPreview(run, current.name)}
        ${files.map(replyFile).join("")}
        ${run.output && !isHidden(reply) ? quoteAction(reply, false, copyAction(`output:${run.id}`, shownText(reply, run.output))) : ""}
        ${sources.length ? `<details data-sources="${h(run.id)}"><summary>Sources (${sources.length})</summary>
          ${sources.map(file => fileLink(file, has("run-input-artifacts"))).join("")}</details>` : ""}
        ${runCard(current, run, true, replyFiles)}
      </div></div></article>`;
    return { key: run.id, html };
  });
}

function highlightMentions(root: HTMLElement, members: GroupMember[]) {
  const names = members.filter(m => m.kind === "bot").map(m => m.name.trim()).filter(Boolean)
    .sort((a, b) => b.length - a.length);
  if (!names.length) return;
  const key = names.join("\0");
  let pattern: RegExp;
  if (mentionRegexCache?.key === key) {
    pattern = mentionRegexCache.pattern;
  } else {
    const escaped = names.map(name => name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
    pattern = new RegExp(String.raw`(?<![\w@＠./])[@＠](?:${escaped.join("|")})(?![\p{L}\p{N}_-]|\.[\w])`, "giu");
    mentionRegexCache = { key, pattern };
  }
  const blocks = root.matches(".message-text") ? [root] : root.querySelectorAll<HTMLElement>(".message-text");
  for (const block of blocks) {
    // Mention spans would split the text node used for incremental appends.
    if (block.hasAttribute("data-plain-preview")) continue;
    if (!/[@＠]/.test(block.textContent ?? "")) continue;
    const sent = block.dataset.relayIds;
    const recipients: string[] | undefined = sent ? JSON.parse(sent) : undefined;
    const bots = recipients && members.filter(m => m.kind === "bot");
    const walker = document.createTreeWalker(block, NodeFilter.SHOW_TEXT);
    const nodes: Text[] = [];
    while (walker.nextNode()) nodes.push(walker.currentNode as Text);
    for (const node of nodes) {
      if (node.parentElement?.closest("a, code, pre, blockquote, .mentioned")) continue;
      const parts: (string | HTMLElement)[] = [];
      let start = 0;
      for (const match of node.data.matchAll(pattern)) {
        const tag = document.createElement("span");
        tag.className = "mentioned";
        tag.textContent = match[0];
        if (bots && recipients) {
          const bot = roomMember(bots, match[0].slice(1));
          const assigned = bot && recipients.includes(bot.id);
          tag.dataset.delivery = assigned ? "assigned" : "mention";
          tag.title = assigned ? "Task assigned" : "Mention only · no linked task";
        }
        parts.push(node.data.slice(start, match.index), tag);
        start = match.index + match[0].length;
      }
      if (parts.length) node.replaceWith(...parts, node.data.slice(start));
    }
  }
}

function recipientLabel(message: Message | GroupMessage) {
  const typed = message.authorKind === "user" && message.mentionedBotIds.length && /[@＠]/u.test(message.text) && thread
    ? new Set(groupAddresses(message.text, thread.members.filter(m => m.kind === "bot"), "user", true)) : undefined;
  const names = message.mentionedBotIds.filter(id => !typed?.has(id)).map(id => "@" + nameOf(id));
  if (!names.length) return "";
  const label = names.join(" ");
  if (names.length <= 3 && label.length <= 48) return `<span class="mentioned">${h(label)}</span> `;
  return `<details class="mentioned room-recipients" data-sources="recipients-${h(message.id)}"><summary>` +
    `@ ${names.length} ${names.length === 1 ? "Bot" : "Bots"}</summary><span>${names.map(h).join("</span><span>")}</span></details>`;
}

function renderGroupEntries(current: Thread, messages: Iterable<Message | GroupMessage> = current.messages.values()): { key: string; html: string }[] {
  const timeline = [...messages].filter(message => !isHidden(message));
  // Files can arrive before the reply or after a later user message. Only move them
  // off the task card when this slice contains the corresponding visible reply.
  const visible = new Map(timeline.map(message => [message.id, message]));
  const replies = new Map<string, { id: string; index: number }>();
  const replyFiles = new Map<string, Artifact[]>();
  for (const message of timeline) {
    if (message.authorKind !== "bot" || !message.runId) continue;
    replies.set(message.runId, { id: message.id, index: replies.size });
    const files = current.artifacts.get(message.runId);
    if (files?.length) replyFiles.set(message.runId, files);
  }
  const byMessage = new Map<string, Run[]>();
  for (const run of current.runs.values()) {
    const source = current.source.get(run.id);
    if (!source) continue;
    let list = byMessage.get(source);
    if (!list) { list = []; byMessage.set(source, list); }
    list.push(run);
  }
  const inboxRunIds = inbox.length ? new Set(inbox.map((item) => item.runId)) : undefined;
  // Keep the card in the destination turn's render key. Moving DOM nodes after
  // patching would leave stale or duplicate cards when only one turn changes.
  const activity = new Map<string, string>();
  const progress = new Map<string, string>();
  const completed = new Set<string>();
  const relays = new Map<string, Run[]>();
  for (const [source, runs] of byMessage) {
    const request = visible.get(source);
    if (!request) continue;
    const owned = request.authorKind === "user" && request.authorId === overview.user.id;
    const compact = runs.every(run => run.state === "succeeded"
      && (!current.artifacts.get(run.id)?.length || replyFiles.has(run.id)) && !current.pendingDeliveries.get(run.id)?.length
      && !run.teamProgress && !inboxRunIds?.has(run.id));
    if (compact) {
      completed.add(source);
      // Independent recipients run in parallel. Once all replies are public,
      // align their summary and expanded cards with the visible timeline.
      if (!request.routing && request.mentionedBotIds.length > 1 && runs.every(run => replies.has(run.id))) {
        runs.sort((a, b) => replies.get(a.id)!.index - replies.get(b.id)!.index);
      }
    }
    for (const run of runs) {
      const card = runCard(current, run, owned, replyFiles.get(run.id));
      const target = current.invitations.get(run.id) ?? (run.parentRunId && replies.get(run.parentRunId)?.id);
      if (target && visible.has(target)) {
        const receivers = relays.get(target) ?? [];
        receivers.push(run);
        relays.set(target, receivers);
      }
      if (!compact && target && visible.has(target)) {
        progress.set(target, (progress.get(target) ?? "") + card);
      } else {
        activity.set(source, (activity.get(source) ?? "") + card);
      }
    }
  }
  let latestRequest: string | undefined;
  let precedingRequest: string | undefined;
  const entries: { key: string; html: string }[] = [];
  for (const message of timeline) {
    const mine = message.authorKind === "user" && message.authorId === overview.user.id;
    const runs = byMessage.get(message.id) ?? [];
    const origin = message.authorKind === "bot" && message.runId
      ? threadMessage(current, current.source.get(message.runId) ?? "") : undefined;
    const reference = message.replyTo ?? (origin && { messageId: origin.id, authorName: origin.authorName, text: origin.text });
    // Show the question again whenever concurrent replies switch discussions.
    if (message.authorKind === "user") latestRequest = message.id;
    const earlier = message.authorKind === "bot" && latestRequest && reference && reference.messageId !== latestRequest;
    const quote = message.authorKind === "bot" && reference?.messageId === precedingRequest ? undefined : reference;
    const receivers = relays.get(message.id) ?? [];
    const relayIds = message.authorKind === "bot" && /[@＠]/u.test(message.text)
      ? ` data-relay-ids="${h(JSON.stringify(receivers.map(r => r.botId)))}"` : "";
    const receipt = receivers.map(r => {
      const status = replies.has(r.id) ? "Replied" : r.state === "succeeded" ? "Completed" : labels[r.state];
      return `<span>→ ${h(nameOf(r.botId))} · ${h(status)}</span>`;
    }).join("");
    precedingRequest = message.authorKind === "user" ? message.id : reference?.messageId;
    const owned = origin?.authorKind === "user" && origin.authorId === overview.user.id;
    const files = message.authorKind === "bot" && message.runId ? replyFiles.get(message.runId) : undefined;
    const pending = owned && message.runId ? current.pendingDeliveries.get(message.runId) ?? [] : [];
    const cards = activity.get(message.id) ?? "";
    const timestamp = `<time datetime="${h(message.at)}">${time(message.at)}</time>`;
    const summary = message.authorKind === "bot" && message.runId && current.runs.get(message.runId)?.teamProgress;
    const avatarName = message.authorKind === "bot" ? nameOf(message.authorId, message.authorName) : message.authorName;
    const parallel = !message.routing && message.mentionedBotIds.length > 1 && !runs.some(run => run.parentRunId || current.invitations.has(run.id));
    const route = runs.length > 1 ? runs.map(run => nameOf(run.botId)).join(parallel ? " + " : " → ") : "";
    const routeLabel = route.length > 58 ? `${runs.length} ${parallel ? "parallel tasks" : "steps"}` : route;
    const queued = runs.filter(run => run.state === "queued").length;
    const activePlan = route && !completed.has(message.id) && runs.some(run => !isDone(run.state))
      ? `<small class="byline group-progress" title="${h(route)}">${h(routeLabel)} · ${runs.filter(run => isDone(run.state)).length} finished${queued ? ` · ${queued} queued` : ""}</small>` : "";
    const html = `<article class="turn room-turn" data-room-turn="${h(message.id)}"><div class="line ${mine ? "own" : "answer"}">
      ${mine ? "" : avatar(avatarName, message.authorKind, memberAvatarUrl(current, message.authorId))}
      <div ${messageAnchor(message)}>
        ${mine ? `<span class="sr-only">${h(message.authorName)}</span>` : `<div class="byline"><strong>${h(message.authorName)}</strong>
          ${summary ? "<span>Team summary</span>" : message.authorKind === "bot" ? "<span>Bot</span>" : message.authorSubjectKind ? "<span>Service principal</span>" : ""}
          ${earlier ? '<span class="earlier-request">Earlier request</span>' : ""}${timestamp}</div>`}
        ${renderQuote(current, quote)}
        ${message.text || shownText(message, "") ? `<div class="message-text${message.authorKind === "bot" ? " markdown" : ""}"${relayIds}>${recipientLabel(message)}${message.authorKind === "bot" ? renderMarkdown(shownText(message, message.text)) : h(shownText(message, message.text))}</div>` : ""}
        ${message.artifacts?.map((file) => fileLink(file, has("group-artifacts"))).join("") ?? ""}
        ${files?.filter(file => !message.artifacts?.some(ref => ref.id === file.id))
          .map(file => groupFileLink(file, owned, pending)).join("") ?? ""}
        ${receipt ? `<small class="relay-receipt" aria-label="Assigned replies">${receipt}</small>` : ""}
        ${message.routing?.kind === "quiet" && mine ? '<small class="byline">No Bot assigned</small>' : ""}
        ${message.routing?.kind === "coordinator" ? `<small class="byline">Coordinator · ${h(nameOf(message.routing.botIds[0]))}</small>` : ""}
        ${quoteAction(message, mine, copyAction(`message:${message.id}`, shownText(message, message.text)))}
        ${activePlan}${completed.has(message.id) ? `<details class="room-activity" data-sources="activity-${h(message.id)}">
          <summary title="${h(route || "Activity")}">
            ${navIcon("M2 12h5l3-8 4 16 3-8h5")}
            <span>${route ? `<span class="sr-only">Activity </span>${h(routeLabel)}` : "Activity"}</span>
            ${navIcon("m6 9 6 6 6-6")}${mine ? timestamp : ""}
          </summary>
          ${cards}</details>` : `${mine ? timestamp : ""}${cards}`}</div></div>${progress.get(message.id) ?? ""}</article>`;
    entries.push({ key: message.id, html });
  }
  return entries;
}

function renderGroup(current: Thread, messages: Iterable<Message | GroupMessage> = current.messages.values()) {
  return renderGroupEntries(current, messages).map((entry) => entry.html).join("");
}

function fileLabel(name: string) {
  const chars = Array.from(name);
  if (chars.length <= 42) return h(name);
  return `<span>${h(chars.slice(0, -14).join(""))}</span>${h(chars.slice(-14).join(""))}`;
}

function replyFile(file: ArtifactReference) {
  const thumbnail = artifactThumbnail(file, true);
  const reference = has("run-input-artifacts");
  if (!thumbnail) return fileLink(file, reference);
  return `<div class="artifact reply-image">${thumbnail}
    <div class="image-controls">
      <a href="/api/artifacts/${segment(file.id)}/download" download aria-label="${h(file.name)}" title="Download ${h(file.name)}">
        ${navIcon("M12 3v12m-5-5 5 5 5-5M4 15v4a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-4")}
        <span class="image-name">${h(file.name)}</span></a>
      ${reference ? `<button type="button" data-cmd="reference-artifact" data-id="${h(file.id)}"
        aria-label="Reference ${h(file.name)}" title="Reference in next message">
        ${navIcon("M20 11.5 12 19.5a6 6 0 0 1-8.5-8.5l8.7-8.7a4 4 0 0 1 5.7 5.7l-8.5 8.5a2 2 0 0 1-2.8-2.8l7.8-7.8")}
      </button>` : ""}
    </div></div>`;
}

function fileLink(file: ArtifactReference, reference = false) {
  return `<div class="artifact">${artifactThumbnail(file, true)}<a href="/api/artifacts/${segment(file.id)}/download" download title="${h(file.name)}" aria-label="${h(file.name)}">${fileLabel(file.name)}</a>
    ${artifactPreviewButton(file, has("artifact-preview"))}
    ${reference ? `<button type="button" data-cmd="reference-artifact" data-id="${h(file.id)}"
      aria-label="${h(`Reference ${file.name}`)}">Reference</button>` : ""}</div>`;
}

function referenceArtifact(current: Thread, { id, name, size, mediaType }: ArtifactReference): boolean {
  if (!current.references.has(id) && current.references.size >= 8) {
    notice("A message can reference at most 8 files.");
    return false;
  }
  current.references.set(id, { id, name, size, mediaType });
  drawReferences(current);
  return true;
}

async function showGroupFiles(current: Thread) {
  const files = await api<Artifact[]>(`/api/groups/${segment(current.id)}/artifacts`);
  if (thread !== current) return;
  const dialog = controls("Group files", `<div class="sheet-body">${files.length ? `<ul class="settings-list panel-list">${files.map((file) =>
    `<li>${fileLink(file)}<button type="button" data-reference="${h(file.id)}" aria-label="Reference ${h(file.name)}">Reference</button></li>`).join("")}</ul>`
    : '<p class="panel-empty">No shared files in this group yet.</p>'}
    ${has("artifact-uploads") ? '<button type="button" data-attach-group>Attach to a message</button>' : ""}</div>`);
  const attach = dialog.querySelector<HTMLButtonElement>("[data-attach-group]");
  if (attach) attach.onclick = () => {
    if (thread !== current) return;
    dialog.close();
    if (!$<HTMLButtonElement>("#attach-files").disabled) $("#attachment-picker").click();
  };
  for (const button of dialog.querySelectorAll<HTMLButtonElement>("button[data-reference]")) button.onclick = () => {
    const file = files.find(({ id }) => id === button.dataset.reference);
    if (!file || thread !== current || !referenceArtifact(current, file)) return;
    dialog.close();
    $("#message-text").focus();
  };
}

function runFailure(run: Run) {
  const id = harnessOf(run.botId);
  const name = overview.localHarnesses?.find(entry => entry.id === id)?.name ?? id;
  const prefix = name && run.error?.startsWith("local_harness_") ? name + " · " : "";
  return prefix + failure(run.error!, run.lastModelFailure);
}

async function newEntry(kind: "bot" | "group", example?: typeof botExamples[number]) {
  const bot = kind === "bot";
  const harnesses = bot && overview.localHarnesses;
  const [{ toolTitle, workspaceField, workspaceSetting }, harnessMod] = await Promise.all([
    bot ? loadSettingsModule() : Promise.resolve({ toolTitle: (t: string) => t, workspaceField: () => "", workspaceSetting: () => false }),
    harnesses ? import("./harness-check.js") : Promise.resolve(undefined),
  ]);
  const dialog = controls(bot ? "New Bot" : "New group", `<form class="sheet-body" id="new-entry">
    <label>Name<input name="name" required maxlength="100" autocomplete="off" placeholder="${bot ? "Research assistant" : "Project team"}"></label>
    ${harnesses ? `<label>Runtime<select name="runtime" aria-label="Runtime">
      <option value="builtin">Built-in</option><option value="local">Local harness</option>
    </select></label>
    <div data-local-harness hidden>
      <label>Harness<select name="harnessId" aria-label="Harness" disabled required>
        <option value="">Choose a harness</option>
        ${harnesses.map(({ id, name, available }) => `<option value="${h(id)}" ${available ? "" : "disabled"}>${h(name)}${available ? "" : " (unavailable)"}</option>`).join("")}
      </select></label>
      <section data-harness-check hidden aria-label="Harness checks">
        <div class="harness-check-row"><span>Sign-in</span>
          <span data-login-result role="status"></span>
          <button type="button" data-login-check>Recheck</button></div>
        <div class="harness-check-row"><span>Availability</span>
          <span data-reply-result role="status"></span>
          <button type="button" data-reply-check aria-describedby="test-reply-cost">Test reply</button></div>
        <small data-check-hint hidden></small>
        <small id="test-reply-cost">Testing sends a short message and may use your model quota.</small>
      </section>
      <details data-local-tools hidden>
        <summary>Hyperbot tools &amp; connected apps</summary>
        <div class="starter-grid"></div>
        <small>Tool results go to this CLI and its model. Groups can only read apps explicitly shared with them. Writes require approval.</small>
      </details>
      <small>${harnesses.some(item => item.available)
        ? `Hyperbot sends messages, attachments, recent history${has("bot-memory") ? " and relevant saved memories" : ""} to the agent. It may save sessions and runs with the server user’s permissions. Connected apps are off by default.`
        : "No local harness is available. Put codex, claude, cursor-agent, gemini, opencode, pi or copilot on the server’s PATH, sign in and refresh Chat."}</small>
    </div>` : ""}
    ${bot && has("workspace-permissions") ? workspaceField() : ""}
    ${bot ? `<details class="bot-customize"${example ? " open" : ""}><summary>Customize instructions &amp; tools</summary>
    <details class="bot-templates"><summary>Start from a template</summary>
      ${exampleCards()}<small role="status" hidden>Clear your instructions to use a template.</small></details>
    <label>Bot instructions <span class="muted">(optional)</span><textarea name="instructions" rows="4" maxlength="4000" placeholder="Leave blank and shape this Bot in chat"></textarea></label>` : ""}
    ${bot && overview.starterTools?.length ? `<fieldset class="starter-tools">
      <legend>Tools for this Bot</legend>
      <div class="panel-heading">
        <div class="starter-choices" role="group" aria-label="Tool presets">
          <button type="button" data-preset="none">None</button>
          ${overview.starterTools.some(name => name === "ask_user" || name === "save_text_artifact") &&
            overview.starterTools.some(name => name === "web_search" || name === "fetch_webpage")
            ? '<button type="button" data-preset="basic">Basics</button>' : ""}
          <button type="button" data-preset="all">All listed</button>
        </div><small role="status"></small>
      </div>
      <div class="starter-grid">${overview.starterTools.map(name => `<label class="inline-form">
        <input type="checkbox" name="tool" value="${h(name)}" ${overview.preselectTools !== false ? "checked" : ""}>
        ${h(toolTitle(name))}</label>`).join("")}</div>
      <small>Adjust anytime in Settings → Tools.</small></fieldset>` : ""}
    ${bot && has("bot-memory-capture") ? `<label class="inline-form"><input type="checkbox" name="personalCapture" checked>${has("scoped-group-memory")
      ? "Allow private preferences and decisions in each group to be learned, subject to Memory settings"
      : "Learn preferences while this Bot is private, if allowed in Memory settings"}</label>` : ""}
    ${bot ? "</details>" : '<p class="muted">Add people and Bots after creating the group.</p>'}
    <div class="panel-actions"><button type="submit" class="primary">${bot ? "Create and chat" : "Create group"}</button></div></form>`);
  const form = $<HTMLFormElement>("#new-entry");
  if (bot) {
    const name = $<HTMLInputElement>('[name="name"]', form);
    const instructions = $<HTMLTextAreaElement>('[name="instructions"]', form);
    const templates = $<HTMLDetailsElement>(".bot-templates", form);
    const cards = [...templates.querySelectorAll<HTMLButtonElement>("[data-example]")];
    let last: typeof example;
    function apply(item: typeof example) {
      if (!item) return;
      if (!name.value || name.value === last?.name) name.value = item.name;
      instructions.value = item.instructions;
      last = item;
      templates.open = false;
    }
    instructions.oninput = () => {
      const edited = !!instructions.value && instructions.value !== last?.instructions;
      for (const card of cards) card.disabled = edited;
      $("small[role=status]", templates).hidden = !edited;
    };
    for (const card of cards) card.onclick = () => {
      apply(botExamples[Number(card.dataset.example)]);
      name.focus();
    };
    apply(example);
  }
  const starters = form.querySelector<HTMLElement>(".starter-tools");
  if (harnesses) {
    const runtime = $<HTMLSelectElement>("[name=runtime]", form);
    const picker = $<HTMLSelectElement>("[name=harnessId]", form);
    const capture = form.querySelector<HTMLInputElement>("[name=personalCapture]");
    const check = harnessMod!.harnessChecks(form, picker);
    const localTools = $<HTMLDetailsElement>("[data-local-tools]", form);
    const workspace = form.querySelector<HTMLSelectElement>("[name=workspaceMode]");
    const selectedTools = () => harnesses.find(item => item.id === picker.value)?.tools ?? [];
    const updateWorkspace = () => {
      if (!workspace) return;
      workspace.disabled = runtime.value === "local" && !selectedTools().includes("workspace_auto");
      workspace.closest<HTMLElement>("[data-workspace-field]")!.hidden = workspace.disabled;
    };
    picker.addEventListener("change", () => {
      updateWorkspace();
      const names = selectedTools().filter(name => !workspaceSetting(name));
      localTools.hidden = !names.length;
      localTools.open = false;
      $(".starter-grid", localTools).innerHTML = names.map(name => `<label class="inline-form">
        <input type="checkbox" name="localTool" value="${h(name)}">${h(toolTitle(name))}</label>`).join("");
    });
    runtime.onchange = () => {
      const local = runtime.value === "local";
      $("[data-local-harness]", form).hidden = !local;
      picker.disabled = !local;
      updateWorkspace();
      check();
      if (starters) starters.hidden = local;
      if (capture) capture.closest("label")!.hidden = local;
      $(".bot-customize > summary", form).textContent = local ? "Customize instructions" : "Customize instructions & tools";
    };
  }
  if (starters) {
    const boxes = [...starters.querySelectorAll<HTMLInputElement>("input")];
    const presets = [...starters.querySelectorAll<HTMLButtonElement>("[data-preset]")];
    const includes = (preset: string | undefined, tool: string) => preset === "all" ||
      (preset === "basic" && (tool === "ask_user" || tool === "save_text_artifact"));
    function update() {
      $('.starter-tools [role="status"]', form).textContent = `${boxes.filter(box => box.checked).length} selected`;
      for (const button of presets) button.setAttribute("aria-pressed",
        String(boxes.every(box => box.checked === includes(button.dataset.preset, box.value))));
    }
    for (const button of presets) button.onclick = () => {
      for (const box of boxes) box.checked = includes(button.dataset.preset, box.value);
      update();
    };
    starters.onchange = update;
    update();
  }
  form.onsubmit = (event) => {
    event.preventDefault();
    void submitted(form, async () => {
      const get = formValues(form);
      if (bot) {
        const name = get("name");
        const instructions = get("instructions") || undefined;
        const harnessId = get("harnessId") || undefined;
        const personalCapture = harnessId ? undefined : form.querySelector<HTMLInputElement>("[name=personalCapture]")?.checked;
        const selection = harnessId ? "[name=localTool]:checked" : "[name=tool]:checked";
        const enabledTools = [...form.querySelectorAll<HTMLInputElement>(selection)].map(input => input.value);
        if (get("workspaceMode")) enabledTools.push(get("workspaceMode"));
        const pending = has("bot-creation-idempotency") ? await pendingBotCreations.prepare(
          [overview.user.id, name, instructions ?? "", String(personalCapture), ...(harnessId ? ["harness", harnessId] : []), ...enabledTools]) : undefined;
        const entry = await api<Bot>("/api/bots", { name, instructions, key: pending?.key, harnessId, personalCapture, enabledTools });
        if (pending) pendingBotCreations.complete(pending);
        const index = overview.bots.findIndex(({ id }) => id === entry.id);
        if (index === -1) overview.bots.push(entry);
        else overview.bots[index] = entry;
        dialog.close();
        await select({ kind, id: entry.id }, "push");
      } else {
        const entry = await api<Group>("/api/groups", { name: get("name") });
        overview.groups.push(entry);
        dialog.close();
        await select({ kind, id: entry.id }, "push");
        if (thread?.id === entry.id) showMembers(thread);
      }
    });
  };
}

function showMembers(current: Thread, panel?: HTMLElement) {
  const ownerId = overview.groups.find(({ id }) => id === current.id)?.ownerId;
  const owner = ownerId === overview.user.id;
  const remaining = ownedBots().filter((bot) => !current.members.some(({ id }) => id === bot.id));
  const dialog = panel?.closest("dialog") ?? controls("Group members", '<div class="sheet-body"></div>');
  const container = panel ?? $(".sheet-body", dialog);
  container.dataset.groupRoster = current.id;
  // A membership event can arrive while the owner is preparing another invitation.
  const person = container.querySelector<HTMLInputElement | HTMLSelectElement>("#add-human [name=memberId]");
  const personId = person?.value;
  const botId = container.querySelector<HTMLSelectElement>("#add-bot select")?.value;
  const editing = person instanceof HTMLInputElement && document.activeElement === person;
  container.innerHTML = `
    <ul class="member-list panel-list">${current.members.map((member) => `<li>${avatar(member.name, member.kind, memberAvatarUrl(current, member.id))}<div><strong>${h(member.name)}</strong>
      <small>${member.kind === "bot" ? h(member.responsibility || "Bot") : `${member.subjectKind ? "Service principal" : "Person"}${member.id === ownerId ? " · Group owner" : ""}`}</small></div>
      ${owner && member.id !== ownerId ? `<button type="button" data-member-id="${h(member.id)}" data-kind="${member.kind}" aria-label="Remove ${h(member.name)}">Remove</button>` : ""}</li>`).join("")}</ul>
    ${owner ? `<section class="settings-section panel-section"><h3>Add members</h3>
      ${remaining.length ? `<form id="add-bot" class="inline-form"><label>Add Bot<select name="memberId" required>
        ${choiceOptions(remaining, '<option value="">Select a Bot</option>')}</select></label><button type="submit">Add</button></form>` : ""}
      <form id="add-human" class="inline-form">${overview.groupDirectory
        ? '<label>Team member<select name="memberId" required disabled><option>Loading members…</option></select></label><button type="submit" disabled>Add</button>'
        : '<label>Person or service principal ID<input name="memberId" required maxlength="64" autocomplete="off"></label><button type="submit">Add</button>'}</form></section>` : ""}
    ${container.id !== "group-members" && owner && has("group-disband") ? `<div class="danger-zone">
      <p class="muted">Close this group for everyone and stop its tasks and automations. Member Bots stay intact.</p>
      <button type="button" class="danger" id="disband-group">Disband group</button></div>` : ""}
  `;
  const botPicker = container.querySelector<HTMLSelectElement>("#add-bot select");
  if (botPicker && botId && remaining.some(bot => bot.id === botId)) botPicker.value = botId;
  const input = container.querySelector<HTMLInputElement>("#add-human input");
  if (input && personId && !current.members.some(m => m.kind === "user" && m.id === personId.trim())) {
    input.value = personId;
    if (editing) {
      input.focus({ preventScroll: true });
      input.setSelectionRange(person.selectionStart, person.selectionEnd);
    }
  }
  const picker = container.querySelector<HTMLSelectElement>("#add-human select");
  if (picker) {
    void api<{ id: string; name: string }[]>(`/api/groups/${segment(current.id)}/candidates`).then(people => {
      if (!dialog.open || thread !== current || !picker.isConnected) return;
      if (!people.length) {
        picker.form!.replaceChildren("No more members available. Teammates must sign in to Chat first.");
        return;
      }
      const names = new Set<string>();
      const duplicate = new Set<string>();
      for (const { name } of people) {
        if (names.has(name)) duplicate.add(name);
        names.add(name);
      }
      picker.innerHTML = choiceOptions(people.map(({ id, name }) => ({
        id, name: duplicate.has(name) ? name + " · " + id.slice(-8) : name,
      })), '<option value="">Select a teammate</option>');
      if (personId && people.some(p => p.id === personId)) picker.value = personId;
      picker.disabled = false;
      picker.form!.querySelector("button")!.disabled = false;
    }).catch(() => { if (picker.form) picker.form.replaceChildren("Could not load members. Reopen to retry."); });
  }
  const path = `/api/groups/${segment(current.id)}/members`;
  async function updated() {
    current.members = await api(path);
    if (thread === current && dialog.open && container.isConnected) {
      pruneMentions(current);
      drawHeader(current);
      drawMentions(current);
      showMembers(current, container);
    }
  }
  for (const [selector, kind] of [["#add-bot", "bot"], ["#add-human", "user"]] as const) {
    const form = dialog.querySelector<HTMLFormElement>(selector);
    if (form) form.onsubmit = (event) => {
      event.preventDefault();
      void submitted(form, async () => { await api(path, { kind, memberId: formValues(form)("memberId") }); await updated(); });
    };
  }
  for (const button of dialog.querySelectorAll<HTMLButtonElement>("button[data-member-id]")) button.onclick = () => {
    void api(`${path}/${segment(button.dataset.kind!)}/${segment(button.dataset.memberId!)}`, undefined, "DELETE").then(updated).catch(noticeError);
  };
  const disbandButton = container.querySelector<HTMLButtonElement>("#disband-group");
  if (disbandButton) disbandButton.onclick = async () => {
    disbandButton.disabled = true;
    try { await disbandGroup(current.id); }
    finally { if (disbandButton.isConnected) disbandButton.disabled = false; }
  };
}

async function showInbox() {
  await refreshInbox({ requireSnapshot: true });
  const dialog = controls("Needs attention", '<div class="sheet-body" id="inbox-items"></div>');
  drawInbox($("#inbox-items", dialog));
}

function drawInbox(element: HTMLElement) {
  const html = inbox.length ? inbox.map((action) => `<article class="inbox-entry panel-row">
    <div><strong>${h(nameOf(action.botId))}</strong><p>${h(action.parameters.question ?? action.parameters.reason ?? action.toolName)}</p></div>
    <button type="button" data-cmd="open-action" data-id="${h(action.runId)}" data-action="${h(action.id)}">Open task</button></article>`).join("")
    : '<p class="panel-empty">Nothing needs your attention.</p>';
  if (element.innerHTML === html) return;
  const focused = document.activeElement;
  const active = focused instanceof HTMLElement && element.contains(focused) ? focused.dataset.action : undefined;
  element.innerHTML = html;
  if (active) {
    const buttons = [...element.querySelectorAll<HTMLButtonElement>("button")];
    const next = buttons.find((button) => button.dataset.action === active) ?? buttons[0]
      ?? element.closest("dialog")?.querySelector<HTMLButtonElement>("[data-close]");
    next?.focus({ preventScroll: true });
  }
}

async function openAction(id: string) {
  const path = `/api/runs/${segment(id)}`;
  const summary = await api<RunSummary>(path + "/summary");
  const { run, botName } = summary;
  if (run.groupId || (run.conversationId && overview.bots.some(({ id: botId }) => botId === run.botId))) {
    const group = run.groupId;
    ($("#sheet") as HTMLDialogElement).close();
    await select({ kind: group ? "group" : "bot", id: group ?? run.botId, conversationId: run.conversationId ?? undefined }, "push");
    const findItem = () => runAnchor(id) ?? $("#chat-log").querySelector<HTMLElement>(`[data-run-id="${CSS.escape(id)}"]`);
    let item = findItem();
    const current = thread;
    if (!item && group && current?.kind === "group" && current.id === group && has("group-run-context")) {
      try {
        const context = await api<GroupRunContext>(`/api/groups/${segment(group)}/runs/${segment(id)}/context`);
        if (thread !== current) return;
        current.located = context;
        for (const related of context.runs) {
          if (!current.runs.has(related.id)) current.runs.set(related.id, related);
          current.source.set(related.id, context.source.id);
        }
        drawLog(current);
        item = findItem();
      } catch (error) {
        if (thread !== current) return;
        if (!(error instanceof ChatError) || error.status !== 404) throw error;
      }
    }
    if (item) {
      if (group && current?.kind === "group") void refreshArtifacts(current, run.childRunId ? [id, run.childRunId] : [id]);
      const anchor = item.hasAttribute("data-run-anchor") ? item : item.closest<HTMLElement>("[data-message-id]");
      anchor?.focus({ preventScroll: true });
      item.scrollIntoView({ block: "center" });
      return;
    }
  }
  const artifacts = await api<Artifact[]>(path + "/artifacts");
  const dialog = controls(botName, '<div id="detached-run" class="sheet-body"></div>');
  const detail = $<HTMLElement>("#detached-run", dialog);
  let previousMarkup = "";
  function render({ run: current, failureStage }: RunSummary, actions: ActionRequest[], files: Artifact[]) {
    const output = current.output ?? current.outputPreview;
    const markup = `<section class="panel-section settings-section">
      <div class="panel-heading"><h3>Request</h3><span class="status" data-state="${h(current.state)}">${h(labels[current.state])}</span></div>
      <p class="panel-text">${h(current.input)}</p>
      ${failureStage ? `<p class="muted">${h(failureStageName[failureStage])}</p>` : ""}
      ${current.error && current.state !== "cancelled" ? `<p class="muted">${h(runFailure(current))}</p>` : ""}
      </section>
      ${actions.map((item) => chatActionCard(item, botName)).join("")}
      ${output ? `<section class="panel-section settings-section"><h3>Result</h3><p class="panel-text">${h(output)}</p></section>` : ""}
      ${files.length ? `<section class="panel-section settings-section"><h3>Files</h3>
        ${files.map((item) => artifactLink(item, { viewer: true, canPreview: has("artifact-preview") })).join("")}</section>` : ""}`;
    if (previousMarkup !== markup) {
      detail.innerHTML = markup;
      previousMarkup = markup;
    }
  }
  render(summary, inbox.filter(({ runId }) => runId === id), artifacts);
  if (isDone(run.state)) return;
  let refresh: ReturnType<typeof setTimeout>;
  let revision = 0;
  function scheduleRefresh() {
    clearTimeout(refresh);
    refresh = setTimeout(() => void update(), 100);
  }
  const feed = observeEvents<RunEvent>(path + "/events", 0, scheduleRefresh, (status, reconnected) => {
    if (reconnected) scheduleRefresh();
    if (status === "unavailable" && detail.isConnected) {
      revision += 1;
      clearTimeout(refresh);
      detail.textContent = "This task is currently unavailable.";
    }
  });
  function close() {
    clearTimeout(refresh);
    feed.close();
  }
  async function update() {
    if (!detail.isConnected || !dialog.open) return close();
    const request = ++revision;
    try {
      const [current, actions, files] = await Promise.all([
        api<RunSummary>(path + "/summary"), api<ActionRequest[]>(`/api/actions?runId=${segment(id)}`), api<Artifact[]>(path + "/artifacts"),
      ]);
      if (!detail.isConnected || !dialog.open || request !== revision) return;
      render(current, actions, files);
      if (isDone(current.run.state)) close();
    } catch (error) {
      if (detail.isConnected && dialog.open && request === revision) noticeError(error);
    }
  }
  dialog.addEventListener("close", close, { once: true });
}

type ProposeBotDraft = { name: string; instructions: string; enabledTools: string[]; personalCapture?: boolean };
const proposeBotDrafts = new Map<string, ProposeBotDraft>();

function readProposeBotForm(form: HTMLFormElement): ProposeBotDraft {
  const name = form.querySelector<HTMLInputElement>("input[name=name]")?.value ?? "";
  const instructions = form.querySelector<HTMLTextAreaElement>("textarea[name=instructions]")?.value ?? "";
  const enabledTools = [...form.querySelectorAll<HTMLInputElement>("input[name=enabledTools]:checked")].map((box) => box.value);
  const captureInput = form.querySelector<HTMLInputElement>("input[name=personalCapture]");
  return { name, instructions, enabledTools, ...(captureInput ? { personalCapture: captureInput.checked } : {}) };
}

function applyProposeBotDraft(form: HTMLFormElement, draft: ProposeBotDraft) {
  const nameInput = form.querySelector<HTMLInputElement>("input[name=name]");
  const instructionsInput = form.querySelector<HTMLTextAreaElement>("textarea[name=instructions]");
  if (nameInput) nameInput.value = draft.name;
  if (instructionsInput) instructionsInput.value = draft.instructions;
  const selected = new Set(draft.enabledTools);
  for (const box of form.querySelectorAll<HTMLInputElement>("input[name=enabledTools]")) {
    box.checked = selected.has(box.value);
  }
  const captureInput = form.querySelector<HTMLInputElement>("input[name=personalCapture]");
  if (captureInput && draft.personalCapture !== undefined) captureInput.checked = draft.personalCapture;
}

async function resolveAction(id: string, decision: string, text?: string) {
  proposeBotDrafts.delete(id);
  await api(`/api/actions/${segment(id)}`, { decision, text });
  await refreshActions();
}

async function refreshActions() {
  await refreshInbox();
  if (thread?.kind === "bot") await refreshPrivate(thread);
}

function automationActions(): Parameters<typeof automations>[3] {
  return {
      async createConnectorTrigger(spec, reload) {
        const pending = has("connector-trigger-creation-idempotency")
          ? await pendingDispatches.prepare([overview.user.id, "create-connector-trigger", spec]) : undefined;
        await api("/api/connector-triggers", { ...spec, key: pending?.key });
        await reload();
        if (pending) pendingDispatches.complete(pending);
      },
      async createWebhook(spec, reveal) {
        const pending = has("webhook-creation-idempotency")
          ? await pendingDispatches.prepare([overview.user.id, "create-webhook", spec]) : undefined;
        const registration = await api<WebhookCreation>("/api/webhooks", { ...spec, key: pending?.key });
        await reveal(registration);
        if (pending) pendingDispatches.complete(pending);
      },
      async createSchedule(spec, reload) {
        const pending = has("schedule-creation-idempotency")
          ? await pendingDispatches.prepare([overview.user.id, "create-schedule", spec]) : undefined;
        await api("/api/schedules", { ...spec, key: pending?.key });
        await reload();
        if (pending) pendingDispatches.complete(pending);
      },
      async updateSchedule(scheduleId, edit, reload) {
        const pending = await pendingDispatches.prepare([overview.user.id, "update-schedule", scheduleId, edit]);
        await api(`/api/schedules/${segment(scheduleId)}`, { ...edit, key: pending.key }, "PATCH");
        await reload();
        pendingDispatches.complete(pending);
      },
      async deleteSchedule(scheduleId, reload) {
        const pending = await pendingDispatches.prepare([overview.user.id, "delete-schedule", scheduleId]);
        await api(`/api/schedules/${segment(scheduleId)}?key=${encodeURIComponent(pending.key)}`, undefined, "DELETE");
        await reload();
        pendingDispatches.complete(pending);
      },
      async setupScheduleInChat(botId, prompt) {
        await select({ kind: "bot", id: botId }, "push");
        if (thread?.kind === "bot" && thread.id === botId) {
          const field = $<HTMLTextAreaElement>("#message-text");
          field.value = prompt;
          saveDraft(thread, prompt);
          updateSendButton(thread);
          field.focus();
        }
      },
      async runSchedule(scheduleId) {
        const pending = await pendingDispatches.prepare([overview.user.id, "schedule-run", scheduleId]);
        const receipt = await api<ScheduleOccurrence>(`/api/schedules/${segment(scheduleId)}/run`, { key: pending.key });
        pendingDispatches.complete(pending);
        return receipt;
      },
  };
}

async function perform(button: HTMLButtonElement) {
  const { cmd, id = "" } = button.dataset;
  const current = thread;
  // The #367 Copy button shares data-cmd="copy-message" with the #370 toolbar/menu item; it keeps its own "Copied" feedback.
  if (cmd === "copy-message" && button.classList.contains("copy-action")) {
    await copyFromButton(button, copyTexts.get(button.dataset.copyKey ?? ""), "Message");
    return;
  }
  if (current && MESSAGE_ACTION_COMMANDS.has(cmd ?? "")) return messageAction(cmd!, current, id, button);
  switch (cmd) {
    case "reload": return start();
    case "vault-logins": if (has("vault-logins")) return (await import("./vault.js")).vaultLogins(ownedBots()); break;
    case "preferences": return preferences(overview.user, has("workspace-admin"), enabledLinks(), has("permissions"), has("vault-logins"),
      () => { if (thread) updateSendButton(thread); });
    case "permissions": return (await import("./permissions.js")).permissions(ownedBots());
    case "navigation": {
      const open = !$(".layout").classList.contains("nav-open");
      setNavigationOpen(open, !open);
      return;
    }
    case "sign-out":
      current?.upload?.abort();
      await api("/api/sign-out", {});
      clearTimeout(current?.liveStepTimer);
      current?.events?.close();
      inboxFeed?.close();
      inboxFeed = undefined;
      clearTimeout(inboxRefresh);
      inboxRefresh = undefined;
      inboxVersion++;
      thread = undefined;
      inbox = [];
      clearActivity();
      drafts.clear();
      pendingDispatches.clear();
      pendingBotCreations.clear();
      steeringModule?.clearSteeringSubmissions();
      if (overview.hosted) return location.reload();
      return signIn();
    case "select": {
      const messageId = button.dataset.message;
      if (messageId && current?.id === id && (current.kind === "group" || current.conversationId === button.dataset.conversation)) {
        setNavigationOpen(false);
        return openLinkedMessage(current, messageId);
      }
      return select(button.dataset.kind === "group" ? { kind: "group", id, messageId }
        : { kind: "bot", id, conversationId: button.dataset.conversation ?? rowDraft(id)?.[0] ?? snippets.get(id)?.conversationId,
          messageId }, "push");
    }
    case "refresh-thread": if (current) return select(current); break;
    case "new-bot": return newEntry("bot");
    case "new-group": return newEntry("group");
    case "onboarding-choice": {
      if (current?.kind !== "bot") return;
      const option = onboardingOptions(connectedApps)[Number(id)];
      if (option) await startOnboarding(current, option.message);
      return;
    }
    case "start-draft": {
      const field = $<HTMLTextAreaElement>("#message-text");
      const draft = draftStarters[Number(id)];
      if (current?.kind !== "bot" || !draft || field.disabled || field.value) return;
      field.value = draft[1];
      field.dispatchEvent(new Event("input", { bubbles: true }));
      field.focus();
      field.setSelectionRange(field.value.length, field.value.length);
      return;
    }
    case "pick-mentions": {
      if (current?.kind !== "group") return;
      const field = $<HTMLTextAreaElement>("#message-text");
      field.focus();
      const prefix = field.value.slice(0, field.selectionStart);
      field.setRangeText(prefix && !/\s$/.test(prefix) ? " @" : "@", field.selectionStart, field.selectionStart, "end");
      field.dispatchEvent(new Event("input"));
      return;
    }
    case "inbox": return showInbox();
    case "open-action": return openAction(id);
    case "open-private-conversation":
      $<HTMLDialogElement>("#sheet").close();
      return select({ kind: "bot", id, conversationId: button.dataset.conversation }, "push");
    case "group-settings":
      if (current?.kind === "group" && has("group-settings")) {
        const path = `/api/groups/${segment(current.id)}`;
        const [{ groupSettings }, group, members] = await Promise.all([
          import("./group-settings.js"), api<GroupSettings>(path + "/settings"), api<GroupMember[]>(path + "/members"),
        ]);
        if (thread !== current) return;
        current.members = members;
        current.mentionsOnly = group.mentionsOnly;
        applyGroupName(current, group.name);
        pruneMentions(current);
        drawHeader(current);
        drawMentions(current);
        groupSettings(group, overview.user.id, members, has("group-decisions"),
          panel => showMembers(current, panel), name => applyGroupName(current, name),
          has("group-disband") ? () => disbandGroup(current.id) : undefined);
      }
      break;
    case "members":
      if (current) {
        current.members = await api(`/api/groups/${segment(current.id)}/members`);
        if (thread === current) { pruneMentions(current); drawHeader(current); drawMentions(current); showMembers(current); }
      }
      break;
    case "bot-settings": if (current?.kind === "bot") return (await loadSettingsModule()).botSettings(current.id, has("bot-memory"), has("bot-memory-capture"), overview.user,
      profileChanged, overview.bots, canOpenApps(), overview.groups, undefined, undefined, undefined,
      has("private-chat-archive") && ownedBots().some(b => b.id === current.id) ? () => archivePrivateChat(current.id) : undefined,
      has("scoped-group-memory")); break;
    case "group-files": if (current?.kind === "group") return showGroupFiles(current); break;
    case "view-image": {
      const image = button.querySelector("img");
      if (image) (await import("./image-viewer.js")).viewImage(id, image.alt);
      break;
    }
    case "preview-artifact": return openArtifactPreview(id);
    case "copy-code": {
      const code = button.closest(".md-code-block")?.querySelector("pre > code");
      await copyFromButton(button, code ? codeBlockText(code) : undefined, "Code");
      break;
    }
    case "remove-quote":
      if (current) {
        current.quote = undefined;
        drawReferences(current);
        $("#message-text").focus();
      }
      break;
    case "jump-to-quote": {
      if (!current) break;
      if (messageState().hidden.has(id)) {
        messageState().hidden.delete(id);
        saveMessageState();
        drawLog(current);
      }
      if (!(await revealMessage(current, id))) notice("The quoted message is not available in this chat.");
      break;
    }
    case "reference-artifact": {
      if (!current) break;
      const messageId = button.closest<HTMLElement>("[data-message-id]")?.dataset.messageId ?? "";
      const attachments = threadMessage(current, messageId)?.artifacts ?? [];
      const files = current.kind === "group" && has("group-artifacts") ? attachments
        : current.kind === "bot" && has("run-input-artifacts") ? [...attachments, ...Array.from(current.artifacts.values()).flat()] : [];
      const file = files.find((candidate) => candidate.id === id);
      if (file && referenceArtifact(current, file)) $("#message-text").focus();
      break;
    }
    case "remove-file-reference":
      if (current) {
        current.references.delete(id);
        drawReferences(current);
        $("#message-text").focus();
      }
      break;
    case "usage": return (await import("./usage.js")).showModelUsage(overview.bots, has("schedules"));
    case "trajectory": return showTrajectory({
      conversationId: current?.conversationId,
      groupId: current?.kind === "group" ? current.id : undefined,
      botNameOf: nameOf,
    });
    case "reuse-prompt": {
      const run = current?.runs.get(id);
      const field = $<HTMLTextAreaElement>("#message-text");
      if (!current || !run || field.disabled || current.kind !== "bot") return;
      const source = threadMessage(current, current.source.get(id) ?? "");
      if (field.value || current.references.size || current.quote || current.mentions.size) {
        field.focus();
        notice("Save or clear your draft first.");
        return;
      }
      field.value = shownText(source, run.input);
      field.dispatchEvent(new Event("input", { bubbles: true }));
      field.focus();
      if (source?.artifacts?.length || source?.replyTo) notice("Attach files or quote the message again before sending.");
      break;
    }
    case "steps": {
      const run = current?.runs.get(id);
      const panel = document.getElementById("steps-" + id);
      if (!current || !run || !panel) return;
      panel.hidden = !panel.hidden;
      button.setAttribute("aria-expanded", String(!panel.hidden));
      if (panel.hidden) {
        current.expandedSteps.delete(id);
        if (isDone(run.state)) current.steps.delete(id);
      } else {
        current.expandedSteps.add(id);
        if (currentSteps(current, run)) updateLiveStepDOM(current, run);
        else fetchSteps(current, run);
      }
      break;
    }
    case "run-trajectory": return showTrajectory({
      conversationId: current?.conversationId,
      groupId: current?.kind === "group" ? current.id : undefined,
      focusRunId: id,
      botNameOf: nameOf,
    });
    case "automations": return (await import("./automation-settings.js")).automations(ownedBots(), overview.groups, overview.features, automationActions(), undefined, undefined, current?.kind === "bot" ? current.id : undefined);
    case "connections": {
      const dialog = $<HTMLDialogElement>("#sheet");
      const settings = button.closest<HTMLElement>("[data-bot-settings]");
      const header = settings && $(".sheet-heading", dialog);
      const scroll = settings?.scrollTop ?? 0;
      const groups = overview.groups.filter(group => group.ownerId === overview.user.id);
      const bots = ownedBots();
      const group = current?.kind === "group" ? groups.find(group => group.id === current.id) : undefined;
      const member = group && bots.find(bot => current?.members.some(m => m.kind === "bot" && m.id === bot.id));
      (await loadSettingsModule()).connections(bots, groups, current?.kind === "bot" ? current.id : member?.id,
        has("app-connections"), overview.projectKeySetup, button.dataset.requestApp && id ? {
          toolkit: button.dataset.requestApp, resume: () => resolveAction(id, "answer", "Connected"),
        } : undefined, group?.id);
      if (!settings || !header) return;
      // Preserve the actual form controls, including pending edits and uploaded avatar.
      const saved = document.createElement("div");
      saved.hidden = true;
      saved.append(settings);
      root.append(saved);
      dialog.addEventListener("close", () => {
        if (!saved.isConnected) return;
        saved.remove();
        if (dialog.open || thread !== current) return;
        if (dialog.contains($("#notice"))) document.body.append($("#notice"));
        dialog.replaceChildren(header, settings);
        dialog.showModal();
        settings.scrollTop = scroll;
        button.focus({ preventScroll: true });
      }, { once: true });
      return;
    }
    case "new-conversation": {
      if (current?.kind === "bot" && current.conversationId) {
        const field = $<HTMLTextAreaElement>("#message-text");
        const attach = document.querySelector<HTMLButtonElement>("#attach-files");
        const wasDisabled = field.disabled;
        const attachWasDisabled = attach?.disabled ?? false;
        button.disabled = field.disabled = true;
        if (attach) attach.disabled = true;
        updateSendButton(current);
        try {
          const pending = await pendingDispatches.prepare([overview.user.id, "new-private-conversation", current.id]);
          if (current !== thread) break;
          const conversation = await api<Conversation>(`/api/bots/${segment(current.id)}/conversations`, { key: pending.key });
          pendingDispatches.complete(pending);
          if (current !== thread) break;
          return select({ kind: "bot", id: current.id, conversationId: conversation.id }, "push");
        } finally {
          if (current === thread) {
            button.disabled = false;
            field.disabled = wasDisabled;
            if (attach) attach.disabled = attachWasDisabled;
            updateSendButton(current);
          }
        }
      }
      break;
    }
    case "desktop": return (await import("@hyperbot/local-app/desktop")).openDesktop({
      inspect: current?.kind === "bot" && current.id === id ? () => {
        if (thread !== current) return;
        const field = $<HTMLTextAreaElement>("#message-text");
        if (field.value || current.references.size || current.quote) {
          notice("Clear your draft before requesting a desktop review.");
          return;
        }
        field.value = "Inspect my desktop in read-only mode. List user-installed packages and binaries that might be lost during an update, and files I should back up. Do not modify or remove anything.";
        field.dispatchEvent(new Event("input", { bubbles: true }));
        field.focus();
      } : undefined,
      botId: id, name: button.dataset.name ?? nameOf(id), runId: button.dataset.run || undefined, actionId: button.dataset.action || undefined,
      expectedAttempt: button.dataset.attempt ? Number(button.dataset.attempt) : undefined,
    }, () => void refreshInbox());
    case "gmail-search": return (await import("./gmail.js")).reviewGmail(id, button.dataset.query ?? "", refreshActions);
    case "save-rule": {
      const { bot, fingerprint, effect } = button.dataset;
      if (!bot || !fingerprint || !effect) return;
      if (effect === "never_ask" && !(await confirmDialog({
        title: "Allow without asking",
        body: "Allow future matching calls without asking? The current request stays pending.",
        confirmLabel: "Allow without asking",
      }))) return;
      await api("/api/bots/" + segment(bot) + "/approval-rules", { actionId: id, fingerprint, effect });
      notice("Rule saved in Permissions. Decide this request separately.");
      return;
    }
    case "resolve": return resolveAction(id, button.dataset.decision ?? "", button.dataset.answer);
    case "copy-expired-approval":
      return copyFromButton(button, copyTexts.get(button.dataset.copyKey ?? ""), "Saved payload");
    case "request-approval": {
      if (!current) return;
      const reopened = await api<Run>(`/api/runs/${segment(id)}/request-approval`, undefined, "POST");
      current.expiredApprovals.delete(id);
      if (thread === current) {
        current.runs.set(reopened.id, reopened);
        await refreshActions();
        if (current.kind === "group") {
          await refreshGroupRun(current, reopened.id);
          drawLog(current);
        }
      }
      return;
    }
    case "steer": return (await loadSteeringModule()).addRunInstruction(id, overview.user.id);
    case "edit-queued":
    case "remove-queued":
    case "cancel": {
      const previous = current?.runs.get(id);
      const edit = button.dataset.cmd === "edit-queued";
      const field = document.querySelector<HTMLTextAreaElement>("#message-text");
      const source = current && threadMessage(current, current.source.get(id) ?? "");
      if (edit && (!source || !field || field.value || current?.references.size || current?.quote || current?.mentions.size)) {
        notice("Clear your draft before editing a queued message.");
        return;
      }
      try {
        const run = await api<Run>(`/api/runs/${segment(id)}/cancel`, {
          expectedAttempt: Number(button.dataset.attempt), onlyIfQueued: button.dataset.cmd !== "cancel",
        });
        if (button.dataset.cmd !== "cancel" && run.state !== "cancelled") {
          notice("This task has already started. Its instructions are unchanged.");
        } else if (edit && source && field && current && current === thread && !field.value && !current.references.size
          && !current.quote && !current.mentions.size) {
          field.value = source.text;
          current.references = new Map((source.artifacts ?? []).map(file => [file.id, file]));
          current.quote = source.replyTo;
          if (current.kind === "group") current.mentions = new Set([run.botId]);
          saveDraft(current, field.value);
          drawMentions(current);
          field.focus();
          notice("Removed from the queue. Edit your message and send it again.");
        }
        if (current && current === thread && current.runs.get(id) === previous) {
          current.runs.set(run.id, run);
          drawLog(current);
        }
      } catch (error) {
        if (current && current === thread && error instanceof ChatError && error.code === "run_attempt_changed") {
          if (current.kind === "group") await refreshGroupRun(current, id);
          else await refreshPrivate(current).catch(() => {});
        }
        throw error;
      }
      await refreshInbox();
      break;
    }
    case "retry-handoff": {
      const previous = current?.runs.get(id);
      const run = await api<Run>(`/api/runs/${segment(id)}/retry-handoff`,
        { key: crypto.randomUUID(), expectedAttempt: Number(button.dataset.attempt) });
      if (current && current === thread && current.runs.get(id) === previous) {
        current.runs.set(run.id, run);
        drawLog(current);
      }
      break;
    }
    case "retry-delivery": {
      const runId = button.dataset.run;
      if (current?.kind !== "group" || !runId) return;
      const receipt = await api<ResultDelivery>(`/api/runs/${segment(runId)}/deliveries/${segment(id)}/retry`, {});
      if (receipt.status === "published") {
        removePendingDelivery(current, runId, receipt.artifactId);
        const files = current.artifacts.get(runId);
        if (receipt.artifactId && files) current.artifacts.set(runId, files.map((file) =>
          file.id === receipt.artifactId ? { ...file, published: true } : file));
      } else notice("Delivery is pending. Saved results are still available.");
      if (current === thread) drawLog(current);
      break;
    }
    case "publish":
      try { await api(`/api/artifacts/${segment(id)}/publish`, {}); }
      finally { if (current && button.dataset.run) await refreshArtifacts(current, [button.dataset.run]); }
      break;
    case "artifacts":
      if (current) {
        await refreshArtifacts(current, [id], { requireFiles: true });
        if (thread !== current) break;
        const items = current.artifacts.get(id) ?? [];
        if (!items.length) notice("There are no files for this task yet.");
      }
      break;
    case "clear-located":
      if (current) {
        current.located = undefined;
        drawLog(current, true);
        $("#message-text").focus();
      }
      break;
    case "older":
      if (current?.before) {
        const conversation = current.kind === "group" ? `groups/${segment(current.id)}`
          : `conversations/${segment(current.conversationId!)}`;
        const page = await api<GroupChatPage | ConversationPage>(`/api/${conversation}/chat?before=${segment(current.before)}`);
        if (thread !== current) return;
        loadPage(current, page, true);
        drawLog(current);
        const legacyRuns = page.runs.filter(({ run }) => !current.artifacts.has(run.id));
        if (legacyRuns.length) void refreshArtifacts(current, legacyRuns.map(({ run }) => run.id));
      }
      break;
  }
}


// ---- Message actions (issue #370) ----------------------------------------------------------------
// Pin, local edit, local delete and report are per-browser view preferences kept in localStorage, keyed by the
// signed-in user. The stored chat history and the message model are unchanged, so other clients see the original chat.
type MessageState = { pinned: Set<string>; hidden: Set<string>; reported: Set<string>; edited: Map<string, string> };
let messageStates: { user: string; state: MessageState } | undefined;

function messageState(): MessageState {
  const user = overview?.user.id ?? "anonymous";
  if (messageStates?.user === user) return messageStates.state;
  const state: MessageState = { pinned: new Set(), hidden: new Set(), reported: new Set(), edited: new Map() };
  try {
    const saved = JSON.parse(localStorage.getItem("hyperbot.chat.message-actions." + user) ?? "{}") as
      { pinned?: string[]; hidden?: string[]; reported?: string[]; edited?: Record<string, string> };
    for (const id of saved.pinned ?? []) state.pinned.add(id);
    for (const id of saved.hidden ?? []) state.hidden.add(id);
    for (const id of saved.reported ?? []) state.reported.add(id);
    for (const [id, text] of Object.entries(saved.edited ?? {})) if (typeof text === "string") state.edited.set(id, text);
  } catch { /* Unreadable or unavailable storage starts from the unmodified chat. */ }
  messageStates = { user, state };
  return state;
}

function saveMessageState() {
  const state = messageState();
  try {
    localStorage.setItem("hyperbot.chat.message-actions." + messageStates!.user, JSON.stringify({
      pinned: [...state.pinned], hidden: [...state.hidden], reported: [...state.reported], edited: Object.fromEntries(state.edited),
    }));
  } catch { /* The change still applies to this page when storage is unavailable. */ }
}

function messageRun(current: Thread, message: Message | GroupMessage) {
  if (message.runId && current.runs.has(message.runId)) return current.runs.get(message.runId);
  const runId = [...current.source].find(([, source]) => source === message.id)?.[0];
  return runId ? current.runs.get(runId) : undefined;
}

/** The text displayed for a message (local edits included), read from the rendered bubble. */
function displayedMessageText(current: Thread, id: string) {
  const rendered = messageElement(id)?.querySelector<HTMLElement>(":scope > .message-text");
  if (rendered && !rendered.hasAttribute("data-deleted-reply")) return rendered.innerText.trim();
  const message = threadMessage(current, id);
  return message ? shownText(message, message.text) : "";
}

function requestIdFor(current: Thread, message: Message | GroupMessage) {
  return messageRun(current, message)?.id ?? message.runId ?? message.id;
}

function messageLink(current: Thread, id: string) {
  const url = new URL(location.href);
  url.hash = chatRouteHash(current, id);
  return url.href;
}

/** Raw message text (#367) registered for the toolbar that holds this Copy control, if any. */
function rawCopyText(element: Element) {
  const holder = element.closest<HTMLElement>("[data-copy-key]") ?? element.querySelector<HTMLElement>("[data-copy-key]");
  const key = holder?.dataset.copyKey;
  return key ? copyTexts.get(key) : undefined;
}

async function copyTextWithNotice(text: string, done: string) {
  // Same Clipboard API + legacy fallback as the #367 Copy buttons, so plain-http pages still copy.
  if (await copyText(text) === "copied") notice(done);
  else notice("Could not copy automatically. Select the text and copy it manually.");
}

type OpenMessageMenu = { id: string; submenu: boolean; cmd?: string; inSubmenu: boolean };

/** An open message menu should survive background log redraws (new replies, delivery updates). */
function captureOpenMessageMenu(log: HTMLElement, focused: HTMLElement | null): OpenMessageMenu | undefined {
  const menu = log.querySelector<HTMLElement>(".message-actions > .message-menu:not([hidden])");
  const id = menu?.parentElement?.parentElement?.dataset.messageId;
  if (!menu || !id) return undefined;
  const item = focused?.closest(".message-menu") ? focused : null;
  return { id, submenu: !menu.querySelector<HTMLElement>(":scope > .message-submenu")!.hidden,
    cmd: item?.dataset.cmd, inSubmenu: !!item?.closest(".message-submenu") };
}

function restoreOpenMessageMenu({ id, submenu, cmd, inSubmenu }: OpenMessageMenu) {
  const content = messageElement(id);
  const toggle = content?.querySelector<HTMLButtonElement>(':scope > .message-actions > [data-cmd="message-menu"]');
  const menu = content?.querySelector<HTMLElement>(":scope > .message-actions > .message-menu");
  if (!toggle || !menu) return;
  menu.hidden = false;
  toggle.setAttribute("aria-expanded", "true");
  toggle.parentElement?.classList.add("menu-open");
  toggle.closest(".turn")?.classList.add("menu-open");
  const sub = menu.querySelector<HTMLElement>(":scope > .message-submenu")!;
  sub.hidden = !submenu;
  menu.querySelector('[data-cmd="message-submenu"]')?.setAttribute("aria-expanded", String(submenu));
  placeMessageMenus(menu);
  if (cmd) {
    const scope = inSubmenu ? sub : menu;
    [...scope.querySelectorAll<HTMLButtonElement>(':scope > [role="menuitem"]')].find((item) => item.dataset.cmd === cmd)?.focus({ preventScroll: true });
  }
}

function closeMessageMenus(restoreFocus = false) {
  for (const menu of document.querySelectorAll<HTMLElement>(".message-menu:not([hidden])")) {
    if (menu.classList.contains("message-submenu")) { menu.hidden = true; continue; }
    menu.hidden = true;
    const toggle = menu.parentElement?.querySelector<HTMLButtonElement>('[data-cmd="message-menu"]');
    toggle?.setAttribute("aria-expanded", "false");
    menu.parentElement?.classList.remove("menu-open");
    menu.closest(".turn")?.classList.remove("menu-open");
    if (restoreFocus) toggle?.focus({ preventScroll: true });
  }
  for (const toggle of document.querySelectorAll<HTMLElement>('[data-cmd="message-submenu"][aria-expanded="true"]')) toggle.setAttribute("aria-expanded", "false");
}

function menuItems(menu: HTMLElement) {
  return [...menu.querySelectorAll<HTMLButtonElement>(':scope > [role="menuitem"]')];
}

/**
 * Desktop placement for the ⋯ menu and its "More actions" submenu (issue #370).
 * The ⋯ menu stays anchored to its toolbar (below it, aligned with the toolbar edge next to the ⋯ button);
 * it flips above the toolbar only when it would overflow the bottom of #chat-log, and is clamped horizontally
 * only to stay inside #chat-log. The submenu opens beside the ⋯ menu (right for Bot messages, left for the
 * user's own), flips to the other side near the edge of #chat-log, and is bottom-aligned with the ⋯ menu so it
 * sits next to the "More actions" row and never rises over the Quote reply / Copy toolbar.
 * Mobile (<= 730px) keeps the CSS bottom-sheet layout untouched.
 */
function placeMessageMenus(menu: HTMLElement) {
  const sub = menu.querySelector<HTMLElement>(":scope > .message-submenu");
  for (const el of [menu, sub]) {
    if (!el) continue;
    for (const prop of ["left", "right", "top", "bottom"]) el.style.removeProperty(prop);
  }
  if (matchMedia("(max-width: 730px)").matches) return;
  const log = $("#chat-log").getBoundingClientRect();
  const bounds = { left: log.left + 4, right: log.right - 4, top: log.top + 4, bottom: log.bottom - 4 };
  const setLeft = (el: HTMLElement, left: number) => {
    const parent = el.offsetParent as HTMLElement | null;
    if (!parent) return;
    const base = parent.getBoundingClientRect().left + parent.clientLeft;
    el.style.left = `${Math.round(left - base)}px`;
    el.style.right = "auto";
  };

  // Vertical: below the toolbar by default; above it only if the menu would run past the bottom of the log.
  const toolbar = (menu.parentElement ?? menu).getBoundingClientRect();
  let rect = menu.getBoundingClientRect();
  if (rect.bottom > bounds.bottom && toolbar.top - 4 - rect.height >= bounds.top) {
    menu.style.top = "auto";
    menu.style.bottom = "calc(100% + 4px)";
  }
  // Horizontal: keep the CSS anchor; only shift when the menu would leave #chat-log.
  rect = menu.getBoundingClientRect();
  if (rect.right > bounds.right) setLeft(menu, bounds.right - rect.width);
  if (menu.getBoundingClientRect().left < bounds.left) setLeft(menu, bounds.left);

  if (!sub || sub.hidden) return;
  const m = menu.getBoundingClientRect();
  const sw = sub.getBoundingClientRect().width;
  const fitsRight = m.right + 4 + sw <= bounds.right;
  const fitsLeft = m.left - 4 - sw >= bounds.left;
  const preferRight = !menu.closest(".line.own");
  const sideRight = preferRight ? fitsRight || !fitsLeft : !(fitsLeft || !fitsRight);
  if (sideRight) {
    sub.style.left = "calc(100% + 4px)";
    sub.style.right = "auto";
  } else {
    sub.style.left = "auto";
    sub.style.right = "calc(100% + 4px)";
  }
  // Bottom-align with the ⋯ menu (the "More actions" row is its last item).
  sub.style.top = "auto";
  sub.style.bottom = "0px";
  const sr = sub.getBoundingClientRect();
  if (sr.top < bounds.top) {
    // Taller than the space above the menu bottom: keep the submenu inside the log.
    sub.style.bottom = `${Math.round(sr.top - bounds.top)}px`;
  }
}

function openMessageMenu(toggle: HTMLButtonElement) {
  const menu = toggle.parentElement?.querySelector<HTMLElement>(":scope > .message-menu");
  if (!menu) return;
  const wasOpen = !menu.hidden;
  closeMessageMenus();
  if (wasOpen) return;
  menu.hidden = false;
  toggle.setAttribute("aria-expanded", "true");
  toggle.parentElement?.classList.add("menu-open");
  toggle.closest(".turn")?.classList.add("menu-open");
  placeMessageMenus(menu);
  menuItems(menu)[0]?.focus({ preventScroll: true });
}

let highlightedMessage: { id: string; timer: ReturnType<typeof setTimeout> } | undefined;

function highlightMessage(target: HTMLElement) {
  const id = target.dataset.messageId;
  if (highlightedMessage) {
    clearTimeout(highlightedMessage.timer);
    messageElement(highlightedMessage.id)?.classList.remove("quote-highlight");
    highlightedMessage = undefined;
  }
  target.classList.remove("quote-highlight");
  void target.offsetWidth;
  target.classList.add("quote-highlight");
  if (id) {
    highlightedMessage = {
      id,
      timer: setTimeout(() => {
        if (highlightedMessage?.id === id) highlightedMessage = undefined;
        messageElement(id)?.classList.remove("quote-highlight");
      }, 2200),
    };
  }
}

/** Scrolls to a message, loading earlier pages when the deep link points above the loaded history. */
async function revealMessage(current: Thread, id: string) {
  let target = messageElement(id);
  for (let guard = 0; !target && current.before && guard < 50 && thread === current; guard++) {
    const conversation = current.kind === "group" ? "groups/" + segment(current.id) : "conversations/" + segment(current.conversationId!);
    const page = await api<GroupChatPage | ConversationPage>("/api/" + conversation + "/chat?before=" + segment(current.before));
    if (thread !== current) return false;
    loadPage(current, page, true);
    drawLog(current);
    target = messageElement(id);
  }
  if (!target || thread !== current) return false;
  target.scrollIntoView({ block: "center" });
  target.focus({ preventScroll: true });
  highlightMessage(target);
  return true;
}

async function openLinkedMessage(current: Thread, id: string) {
  if (thread !== current) return;
  if (!(await revealMessage(current, id)) && thread === current) notice("The linked message is not available in this chat.");
}

function confirmSheet(title: string, body: string, confirmLabel: string, danger = false) {
  return confirmDialog({ title, body, confirmLabel, danger });
}

function editSheet(text: string) {
  return new Promise<string | undefined>((resolve) => {
    const dialog = controls("Edit message", '<form class="sheet-body" id="edit-message-form">'
      + '<label>Message<textarea name="text" rows="5" required maxlength="' + hostExecutionInputLimit + '">' + h(text) + '</textarea></label>'
      + '<p class="muted">The edit changes how this message is shown in this browser.</p>'
      + '<div class="actions"><button type="submit" class="primary">Save</button><button type="button" data-cancel>Cancel</button></div></form>');
    let result: string | undefined;
    const form = dialog.querySelector<HTMLFormElement>("#edit-message-form")!;
    form.addEventListener("submit", (event) => {
      event.preventDefault();
      const value = form.querySelector("textarea")!.value.trim();
      if (!value) return;
      result = value;
      dialog.close();
    });
    dialog.querySelector("[data-cancel]")!.addEventListener("click", () => dialog.close());
    dialog.addEventListener("close", () => resolve(result), { once: true });
    form.querySelector("textarea")!.focus();
  });
}

function startQuote(current: Thread, id: string) {
  const message = threadMessage(current, id);
  if (!message) return;
  const text = displayedMessageText(current, id) || message.text;
  current.quote = { messageId: id, authorName: message.authorName, text: text.slice(0, 480).toWellFormed() };
  drawReferences(current);
  $("#message-text").focus();
}

async function messageAction(cmd: string, current: Thread, id: string, button: HTMLButtonElement) {
  const message = threadMessage(current, id);
  if (!message) return;
  const state = messageState();
  const text = displayedMessageText(current, id);
  switch (cmd) {
    case "message-menu": openMessageMenu(button); return;
    case "message-submenu": {
      const submenu = button.nextElementSibling as HTMLElement | null;
      if (!submenu) return;
      const open = submenu.hidden;
      submenu.hidden = !open;
      button.setAttribute("aria-expanded", String(open));
      const parentMenu = button.closest<HTMLElement>(".message-menu");
      if (parentMenu) placeMessageMenus(parentMenu);
      if (open) menuItems(submenu)[0]?.focus({ preventScroll: true });
      return;
    }
    case "quote-message": case "reply-message": closeMessageMenus(); startQuote(current, id); return;
    case "copy-message": closeMessageMenus(true); await copyTextWithNotice(rawCopyText(button) ?? text, "Copied message text."); return;
    case "copy-request-id": closeMessageMenus(true); await copyTextWithNotice(requestIdFor(current, message), "Copied request ID."); return;
    case "copy-message-link": closeMessageMenus(true); await copyTextWithNotice(messageLink(current, id), "Copied link to message."); return;
    case "read-aloud": {
      closeMessageMenus(true);
      if (!("speechSynthesis" in window) || typeof SpeechSynthesisUtterance === "undefined") { notice("Read aloud is not supported by this browser."); return; }
      speechSynthesis.cancel();
      speechSynthesis.speak(new SpeechSynthesisUtterance(text || message.text));
      notice("Reading message aloud.");
      return;
    }
    case "share-message": {
      closeMessageMenus(true);
      const url = messageLink(current, id);
      if (navigator.share) {
        try { await navigator.share({ title: "Message from " + message.authorName, text, url }); }
        catch (error) { if (!(error instanceof DOMException && error.name === "AbortError")) noticeError(error); }
      } else await copyTextWithNotice(message.authorName + ": " + text + "\n" + url, "Sharing is not available here, so the message and its link were copied.");
      return;
    }
    case "pin-message": {
      closeMessageMenus();
      if (state.pinned.has(id)) { state.pinned.delete(id); notice("Message unpinned."); }
      else { state.pinned.add(id); notice("Message pinned."); }
      saveMessageState();
      drawLog(current);
      return;
    }
    case "edit-message": {
      closeMessageMenus();
      if (message.authorKind !== "user" || message.authorId !== overview.user.id) { notice("Only your own messages can be edited."); return; }
      const next = await editSheet(text || message.text);
      if (next === undefined || thread !== current) return;
      if (next === message.text) state.edited.delete(id); else state.edited.set(id, next);
      saveMessageState();
      drawLog(current);
      messageElement(id)?.focus({ preventScroll: true });
      notice("Message edited.");
      return;
    }
    case "delete-message": {
      closeMessageMenus();
      if (!(await confirmSheet("Delete message", "Delete this message from your view of this chat? The stored conversation history is kept.", "Delete", true))) return;
      state.hidden.add(id);
      state.pinned.delete(id);
      saveMessageState();
      if (current.quote?.messageId === id) { current.quote = undefined; drawReferences(current); }
      if (thread === current) drawLog(current);
      notice("Message deleted from your view.");
      return;
    }
    case "report-message": {
      closeMessageMenus();
      if (!(await confirmSheet("Report message", "Report this message as inappropriate or incorrect?", "Report"))) return;
      state.reported.add(id);
      saveMessageState();
      if (thread === current) drawLog(current);
      notice("Message reported.");
      return;
    }
  }
}

const MESSAGE_ACTION_COMMANDS = new Set(["message-menu", "message-submenu", "quote-message", "reply-message", "copy-message", "copy-request-id",
  "copy-message-link", "read-aloud", "share-message", "pin-message", "edit-message", "delete-message", "report-message"]);

document.addEventListener("click", (event) => {
  if (event.target instanceof Element && event.target.closest(".message-menu, [data-cmd='message-menu']")) return;
  closeMessageMenus();
});

document.addEventListener("keydown", (event) => {
  const target = event.target instanceof HTMLElement ? event.target : null;
  if (!target) return;
  const menu = target.closest<HTMLElement>(".message-menu");
  if (menu && target.getAttribute("role") === "menuitem") {
    const items = menuItems(menu);
    const index = items.indexOf(target as HTMLButtonElement);
    const focus = (next: number) => items[(next + items.length) % items.length]?.focus({ preventScroll: true });
    if (event.key === "ArrowDown") { event.preventDefault(); focus(index + 1); }
    else if (event.key === "ArrowUp") { event.preventDefault(); focus(index - 1); }
    else if (event.key === "Home") { event.preventDefault(); focus(0); }
    else if (event.key === "End") { event.preventDefault(); focus(items.length - 1); }
    else if (event.key === "ArrowRight" && target.dataset.cmd === "message-submenu") { event.preventDefault(); target.click(); }
    else if (event.key === "ArrowLeft" || event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      if (menu.classList.contains("message-submenu")) {
        menu.hidden = true;
        const parent = menu.previousElementSibling as HTMLElement | null;
        parent?.setAttribute("aria-expanded", "false");
        parent?.focus({ preventScroll: true });
      } else closeMessageMenus(true);
    } else if (event.key === "Tab") closeMessageMenus();
    return;
  }
  const content = target.matches(".message-content[data-message-id]") ? target : null;
  if (!content || !thread) return;
  const toggle = content.querySelector<HTMLButtonElement>('[data-cmd="message-menu"]');
  if ((event.key === "ContextMenu" || (event.shiftKey && event.key === "F10")) && toggle) {
    event.preventDefault();
    openMessageMenu(toggle);
  } else if ((event.key === "r" || event.key === "R") && !event.ctrlKey && !event.metaKey && !event.altKey) {
    event.preventDefault();
    startQuote(thread, content.dataset.messageId!);
  } else if ((event.key === "c" || event.key === "C") && !event.ctrlKey && !event.metaKey && !event.altKey && !getSelection()?.toString()) {
    event.preventDefault();
    void copyTextWithNotice(rawCopyText(content) ?? displayedMessageText(thread, content.dataset.messageId!), "Copied message text.");
  }
}, true);

document.addEventListener("click", (event) => {
  const target = event.target instanceof Element ? event.target : null;
  if (target?.closest("[data-inspector-toggle]")) return toggleInspector();
  const share = target?.closest<HTMLButtonElement>("[data-share-bot]");
  const bot = share && thread?.kind === "bot" ? overview.bots.find(({ id }) => id === thread!.id) : undefined;
  if (bot) void shareBot(bot).catch(noticeError);
});

document.addEventListener("click", (event) => {
  const button = event.target instanceof Element ? event.target.closest<HTMLButtonElement>("button[data-cmd]") : null;
  if (!button || button.disabled) return;
  button.disabled = button.dataset.cmd !== "preview-artifact" && button.dataset.cmd !== "view-image";
  void perform(button).catch(noticeError).finally(() => { button.disabled = false; });
});
matchMedia("(max-width: 730px)").addEventListener("change", ({ matches }) => {
  if (!matches && root.querySelector(".layout.nav-open")) setNavigationOpen(false);
});
document.addEventListener("keydown", (event) => {
  if (event.defaultPrevented || event.isComposing || event.keyCode === 229 || document.querySelector("dialog[open]")) return;
  if ((event.metaKey || event.ctrlKey) && !event.altKey && !event.shiftKey && event.key.toLowerCase() === "k") {
    if (!openQuickSearch) return;
    event.preventDefault();
    openQuickSearch();
    return;
  }
  if (event.key === "/" && !event.metaKey && !event.ctrlKey && !event.altKey) {
    const target = event.target instanceof HTMLElement ? event.target : null;
    if (target && (target.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName))) return;
    if (!openQuickSearch) return;
    event.preventDefault();
    openQuickSearch();
    return;
  }
  if (event.key !== "Escape") return;
  if (root.querySelector(".layout.nav-open")) {
    event.preventDefault();
    setNavigationOpen(false, true);
    return;
  }
  if (thread?.quote && !document.querySelector(".nav-menu")) {
    event.preventDefault();
    thread.quote = undefined;
    drawReferences(thread);
    const field = document.querySelector<HTMLTextAreaElement>("#message-text");
    if (field && !field.disabled) field.focus({ preventScroll: true });
  }
});
document.addEventListener("input", (event) => {
  if (event.target instanceof HTMLInputElement && event.target.name === "other" && event.target.form?.matches("[data-onboarding-other]") && thread) {
    onboardingDrafts.set(thread.id, event.target.value);
    const send = event.target.form?.querySelector<HTMLButtonElement>("button[type=submit]");
    if (send) send.disabled = !event.target.value.trim();
  }
  if (event.target instanceof HTMLElement) {
    const form = event.target.closest<HTMLFormElement>(".propose-bot-form");
    if (form?.dataset.id) proposeBotDrafts.set(form.dataset.id, readProposeBotForm(form));
  }
});
document.addEventListener("change", (event) => {
  if (event.target instanceof HTMLElement) {
    const form = event.target.closest<HTMLFormElement>(".propose-bot-form");
    if (form?.dataset.id) proposeBotDrafts.set(form.dataset.id, readProposeBotForm(form));
  }
});
document.addEventListener("submit", (event) => {
  if (event.target instanceof HTMLFormElement && event.target.matches("[data-onboarding-other]")) {
    event.preventDefault();
    const form = event.target;
    const current = thread;
    const text = formValues(form)("other");
    if (current && text) void submitted(form, () => startOnboarding(current, text));
    return;
  }
  if (event.target instanceof HTMLFormElement && event.target.matches(".propose-bot-form")) {
    event.preventDefault();
    const form = event.target;
    const actionId = form.dataset.id;
    if (!actionId) return;
    const name = formValues(form)("name");
    if (!name) return;
    const instructions = formValues(form)("instructions") || undefined;
    const enabledTools = [...form.querySelectorAll<HTMLInputElement>("input[name=enabledTools]:checked")].map((box) => box.value);
    const captureInput = form.querySelector<HTMLInputElement>("input[name=personalCapture]");
    const personalCapture = captureInput ? captureInput.checked : undefined;
    void submitted(form, async () => {
      (document.activeElement as HTMLElement | null)?.blur();
      const resolved = await api<ActionRequest>(`/api/actions/${segment(actionId)}`, {
        decision: "create_bot",
        bot: { name, instructions, enabledTools, ...(personalCapture === undefined ? {} : { personalCapture }) },
      });
      proposeBotDrafts.delete(actionId);
      if (resolved.createdBot) {
        const entry = resolved.createdBot;
        const index = overview.bots.findIndex(({ id }) => id === entry.id);
        if (index === -1) overview.bots.push(entry);
        else overview.bots[index] = entry;
        drawNav();
        notice(`Created Bot "${entry.name}".`);
      }
      await refreshActions();
    });
    return;
  }
  if (!(event.target instanceof HTMLFormElement) || !event.target.matches(".answer-form")) return;
  event.preventDefault();
  const form = event.target;
  const text = formValues(form)("answer");
  if (text) void submitted(form, async () => {
    (document.activeElement as HTMLElement | null)?.blur();
    await resolveAction(form.dataset.id!, "answer", text);
  });
});
function navigateFromHash() {
  if (!overview || !document.querySelector("#workspace")) return;
  const hash = location.hash;
  if (hash === lastHashNavigation) return;
  lastHashNavigation = hash;
  const route = parseChatRoute(hash);
  if (!route) {
    const fallback = defaultSelection();
    if (fallback) void select(fallback);
    return;
  }
  const same = thread && thread.kind === route.kind && thread.id === route.id
    && (route.kind === "group" || !route.conversationId || thread.conversationId === route.conversationId);
  if (same && thread) {
    if (route.messageId) {
      if (thread.pendingLinkedMessageId !== undefined) thread.pendingLinkedMessageId = route.messageId;
      else void openLinkedMessage(thread, route.messageId);
    }
    return;
  }
  void select(route);
}
window.addEventListener("popstate", navigateFromHash);
window.addEventListener("hashchange", navigateFromHash);
void start();

window.addEventListener("pagehide", () => {
  clearActivity();
  clearTimeout(thread?.liveStepTimer);
  thread?.events?.close();
  inboxFeed?.close();
  inboxFeed = undefined;
});
