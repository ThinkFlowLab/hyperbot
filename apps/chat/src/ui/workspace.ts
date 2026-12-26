import { confirmDialog } from "./confirm.js";
import type { Application, IssuedWorkspaceInvitation, WorkspaceInvitation, WorkspaceMember } from "@hyperbot/contracts";
import { $, api, choiceOptions, formValues, h, noticeError, segment, submitted } from "@hyperbot/local-app/view";
import { copyText, showCopyFeedback } from "./copy.js";

type Team = { name: string; apps: Application[]; members: WorkspaceMember[]; invitations: WorkspaceInvitation[] };

export function workspacePanel(dialog: HTMLDialogElement, nav: HTMLElement, userId: string) {
  const panel = $(".sheet-body", dialog);
  const general = $<HTMLButtonElement>("[data-general]", nav);
  const workspace = $<HTMLButtonElement>("[data-team]", nav);
  const team = document.createElement("div");
  team.className = "sheet-body";
  panel.after(team);
  const clear = () => team.replaceChildren();
  dialog.addEventListener("close", clear, { once: true });
  function select(active: HTMLButtonElement) {
    for (const item of [general, workspace]) item.setAttribute("aria-current", item === active ? "page" : "false");
    panel.hidden = active !== general;
    team.hidden = !panel.hidden;
    clear();
    if (!team.hidden) void load();
  }
  general.onclick = () => select(general);
  workspace.onclick = () => { if (team.hidden) select(workspace); };
  select(general);

  async function load() {
    const view = document.createElement("section");
    view.className = "settings-section";
    view.innerHTML = '<p role="status">Loading workspace…</p>';
    team.replaceChildren(view);
    const live = () => dialog.open && view.isConnected;
    let data: Team;
    try { data = await api<Team>("/api/workspace"); }
    catch {
      if (!live()) return;
      view.innerHTML = '<p>Could not load this workspace.</p><button type="button">Retry</button>';
      $("button", view).onclick = load;
      return;
    }
    if (!live()) return;
    const apps = data.apps;
    const pending = data.invitations.map(i => `<li><span>${h(i.name)}<small>${h(data.apps.find(a => a.id === i.applicationId)?.name)}
      · Expires ${h(new Date(i.expiresAt).toLocaleString("en-US"))}</small></span><button data-revoke="${h(i.id)}">Revoke</button></li>`);
    view.innerHTML = `<h3>${h(data.name)}</h3>
      ${apps.length ? `<details><summary>Invite a teammate</summary><form method="post">
        <label>Teammate name<input name="name" required maxlength="100" autocomplete="off"></label>
        <label>Application and access<select name="app" required>${choiceOptions(apps, '<option value="">Choose an application</option>')}</select></label>
        <small aria-live="polite"></small>
        <button class="primary" type="submit">Create invitation</button></form></details>`
        : '<p class="muted">Register an application to invite teammates.</p>'}
      ${pending.length ? `<h3>Pending invitations</h3><ul class="settings-list">${pending.join("")}</ul>` : ""}
      <h3>Members · ${data.members.length}</h3><ul class="settings-list">${data.members.map(m => `<li>
        <span>${h(m.name)}${m.id === userId ? " (you)" : ""}<small>${m.kind === "service" ? "Service" : h(m.role)}</small></span>
        ${m.id === userId || m.kind === "service" ? "" : `<button data-remove="${h(m.id)}">Remove</button>`}</li>`).join("")}</ul>`;
    for (const button of view.querySelectorAll<HTMLButtonElement>("[data-remove], [data-revoke]")) button.onclick = async () => {
      const { remove, revoke } = button.dataset;
      const name = remove ? data.members.find(m => m.id === remove)?.name : data.invitations.find(i => i.id === revoke)?.name;
      if (!(await confirmDialog({
        title: remove ? "Remove member" : "Revoke invitation",
        body: remove ? `Remove ${name} from ${data.name}? They will lose access.` : `Revoke the invitation for ${name}?`,
        confirmLabel: remove ? "Remove" : "Revoke",
        danger: true,
      }))) return;
      button.disabled = true;
      try {
        await api("/api/workspace/" + (remove ? "members/" : "invitations/") + segment(remove ?? revoke!), undefined, "DELETE");
        if (live()) await load();
      } catch (error) { if (live()) noticeError(error); button.disabled = false; }
    };
    const form = view.querySelector("form");
    const selectApp = view.querySelector("select");
    if (form && selectApp) selectApp.onchange = () => {
      const app = apps.find(a => a.id === selectApp.value);
      $("small", form).textContent = app ? app.name + " · " + app.scopes.join(", ") : "";
    };
    if (form) form.onsubmit = event => {
      event.preventDefault();
      void submitted(form, async () => {
        const value = formValues(form);
        const result = await api<IssuedWorkspaceInvitation>("/api/workspace/invitations", { name: value("name"), applicationId: value("app") });
        if (!live()) return;
        view.innerHTML = `<h3>Invitation for ${h(result.invitation.name)}</h3><p>Share privately. This token is shown once and expires in 24 hours.</p>
          <label>Invitation token<input readonly></label><div class="actions"><button class="primary">Copy token</button><button data-done>Done</button></div>`;
        const token = $<HTMLInputElement>("input", view);
        token.value = result.token;
        const copy = $<HTMLButtonElement>("button", view);
        copy.onclick = async () => showCopyFeedback(copy, await copyText(token.value), "Copy token");
        $("[data-done]", view).onclick = load;
        copy.focus();
      });
    };
  }
}
