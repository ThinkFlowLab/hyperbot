import { navIcon, navigationLinks, type EnabledLinks } from "./navigation.js";
import { $, avatar, controls, h } from "@hyperbot/local-app/view";
import type { LocalUser } from "@hyperbot/contracts";

const system = matchMedia("(prefers-color-scheme: dark)");
const key = "hyperbot.chat.preferences";
let theme = "light";
let shortcut = "enter";
let queuedMessages = "immediate";
try {
  const saved = JSON.parse(localStorage.getItem(key) ?? "{}");
  if (saved?.theme === "dark" || saved?.theme === "system") theme = saved.theme;
  if (saved?.queuedMessages === "queue" || saved?.queuedMessages === "immediate") queuedMessages = saved.queuedMessages;
  if (saved?.shortcut === "modifier") shortcut = saved.shortcut;
} catch { /* Storage is optional. */ }

function applyTheme() {
  const dark = theme === "dark" || (theme === "system" && system.matches);
  document.documentElement.dataset.appearance = dark ? "dark" : "light";
}
system.addEventListener("change", applyTheme);
applyTheme();

export function sendsMessage(event: KeyboardEvent) {
  return event.key === "Enter" && !event.shiftKey && (shortcut === "enter" || event.ctrlKey || event.metaKey);
}

export function sendsImmediately() {
  return queuedMessages === "immediate";
}

export function preferences(user: LocalUser, admin: boolean, enabled: EnabledLinks, inspect: boolean, logins: boolean, onChange: () => void) {
  const general = navIcon("M3 7h3m5 0h10 M3 17h10m5 0h3 M11 7a2.5 2.5 0 1 1-5 0 2.5 2.5 0 1 1 5 0 M18 17a2.5 2.5 0 1 1-5 0 2.5 2.5 0 1 1 5 0") + "<span>General</span>";
  const team = navIcon("M13 8a4 4 0 1 1-8 0 4 4 0 1 1 8 0 M2 20v-1a5 5 0 0 1 5-5h4a5 5 0 0 1 5 5v1 M16 4.5a3.7 3.7 0 0 1 0 7 M18 14.5a5 5 0 0 1 4 5V20");
  const dialog = controls("Chat settings", `<div class="preferences">
    <nav aria-label="Settings sections">
      ${admin ? `<button type="button" data-general>${general}</button>
        <button type="button" data-team>${team}<span>Workspace</span></button>`
        : `<span aria-current="page">${general}</span>`}
      ${inspect ? `<button type="button" data-cmd="permissions" aria-label="Permissions">
        ${navIcon("M12 2l8 3v6q0 7-8 11Q4 18 4 11V5z M8 12l3 3 5-6")}
        <span class="full-label">Permissions</span><span class="short-label" aria-hidden="true">Access</span></button>` : ""}
      ${logins ? `<button data-cmd="vault-logins" type="button" aria-label="Website logins">
        ${navIcon("M6 10V8a6 6 0 0 1 12 0v2 M4 10h16v11H4z M12 14v3")}
        <span class="full-label">Website logins</span><span class="short-label" aria-hidden="true">Logins</span></button>` : ""}
      ${navigationLinks(enabled)}
    </nav>
    <div class="sheet-body">
      <div class="preference-user">${avatar(user.name, "user")}<strong>${h(user.name)}</strong></div>
      <fieldset class="theme-options"><legend>Appearance</legend>
        ${["Light", "Dark", "System"].map(label => `<label>
          <input type="radio" name="theme" value="${label.toLowerCase()}" class="sr-only"
            ${label.toLowerCase() === theme ? "checked" : ""}>
          <span aria-hidden="true"></span>${label}</label>`).join("")}
      </fieldset>
      <div class="shortcut-preference"><label>Send messages with<select name="shortcut">
        <option value="enter">Enter</option><option value="modifier">Ctrl / ⌘ + Enter</option></select></label>
      <label>Queued messages<select name="queuedMessages" aria-describedby="queue-help">
        <option value="queue">Queue</option><option value="immediate">Send Immediately</option></select></label>
      <p class="muted" id="queue-help">In private chats, Send Immediately steers the active task when possible. Other follow-ups wait in the queue.</p>
      <p class="muted" role="status">Shift + Enter adds a new line. Settings save on this browser.</p></div>
    </div></div>`);
  const view = $(".preferences", dialog);
  if (admin) void import("./workspace.js").then(({ workspacePanel }) => { if (dialog.open) workspacePanel(dialog, $("nav", view), user.id); });
  const selected = () => $<HTMLInputElement>('[name="theme"]:checked', view);
  const send = $<HTMLSelectElement>('[name="shortcut"]', view);
  const mode = $<HTMLSelectElement>('[name="queuedMessages"]', view);
  mode.value = queuedMessages;
  send.value = shortcut;
  $(".sheet-body", view).onchange = () => {
    theme = selected().value;
    shortcut = send.value;
    queuedMessages = mode.value;
    onChange();
    applyTheme();
    try { localStorage.setItem(key, JSON.stringify({ theme, shortcut, queuedMessages })); }
    catch { $('[role="status"]', view).textContent = "Browser storage is unavailable. Changes apply to this tab only."; }
  };
  selected().focus({ preventScroll: true });
}
