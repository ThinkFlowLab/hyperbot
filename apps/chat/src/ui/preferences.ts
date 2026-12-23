import { workspacePanel } from "./workspace.js";
import { $, avatar, controls, h } from "@hyperbot/local-app/view";
import type { LocalUser } from "@hyperbot/contracts";

const system = matchMedia("(prefers-color-scheme: dark)");
const key = "hyperbot.chat.preferences";
let theme = "light";
let shortcut = "enter";
try {
  const saved = JSON.parse(localStorage.getItem(key) ?? "{}");
  if (saved?.theme === "dark" || saved?.theme === "system") theme = saved.theme;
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

export function preferences(user: LocalUser, admin: boolean) {
  const dialog = controls("Chat settings", `<div class="preferences">
    <nav aria-label="Settings sections"><strong aria-current="page">General</strong></nav>
    <div class="sheet-body">
      <div class="preference-user">${avatar(user.name, "user")}<strong>${h(user.name)}</strong></div>
      <fieldset class="theme-options"><legend>Appearance</legend>
        ${["Light", "Dark", "System"].map(label => `<label>
          <input type="radio" name="theme" value="${label.toLowerCase()}" class="sr-only"
            ${label.toLowerCase() === theme ? "checked" : ""}>
          <span aria-hidden="true"></span>${label}</label>`).join("")}
      </fieldset>
      <label>Send messages with<select name="shortcut">
        <option value="enter">Enter</option><option value="modifier">Ctrl / ⌘ + Enter</option></select></label>
      <p class="muted" role="status">Saved on this browser. Shift + Enter always adds a line.</p>
    </div></div>`);
  const view = $(".preferences", dialog);
  const links = $("nav", view);
  for (const command of ["connections", "usage", "trajectory"]) {
    const button = document.querySelector(`#nav-utilities [data-cmd="${command}"]`);
    if (button) links.append(button.cloneNode(true));
  }
  if (admin) workspacePanel(dialog, links, user.id);
  const selected = () => $<HTMLInputElement>('[name="theme"]:checked', view);
  const send = $<HTMLSelectElement>('[name="shortcut"]', view);
  send.value = shortcut;
  $(".sheet-body", view).onchange = () => {
    theme = selected().value;
    shortcut = send.value;
    applyTheme();
    try { localStorage.setItem(key, JSON.stringify({ theme, shortcut })); }
    catch { $('[role="status"]', view).textContent = "Browser storage is unavailable. Changes apply to this tab only."; }
  };
  selected().focus({ preventScroll: true });
}
