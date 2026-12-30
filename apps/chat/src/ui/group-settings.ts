import type { GroupMember, GroupSettings, Memory } from "@hyperbot/contracts";
import { $, api, avatar, choiceOptions, controls, errorMessage, h, noticeError, segment, submitted } from "@hyperbot/local-app/view";
import { confirmDialog } from "./confirm.js";
import { bindPanelTabs, panelTabBar } from "./panel-tabs.js";

export function groupSettings(group: GroupSettings, userId: string, members: GroupMember[], decisions: boolean,
                              roster: (panel: HTMLElement) => void, renamed: (name: string) => void,
                              disband?: () => Promise<boolean>) {
  const path = "/api/groups/" + segment(group.id);
  const owner = group.ownerId === userId;
  const ownerName = members.find(m => m.kind === "user" && m.id === group.ownerId)?.name;
  const canReview = owner && decisions;
  const bots = members.filter(m => m.kind === "bot");
  const memory = group.learningEnabled !== undefined || canReview;
  const dialog = controls("Group settings", `<div class="settings-shell" data-group-settings>
    ${panelTabBar("Group settings", [
      { id: "group-general", label: "General", iconPath: "M4 8h16M4 16h16M10 4 8 20M16 4l-2 16" },
      { id: "group-members", label: "Members", iconPath: "M13 8a4 4 0 1 1-8 0 4 4 0 1 1 8 0 M2 20v-1a5 5 0 0 1 5-5h4a5 5 0 0 1 5 5v1 M16 4.5a3.7 3.7 0 0 1 0 7 M18 14.5a5 5 0 0 1 4 5V20" },
      ...(memory ? [{ id: "group-memory", label: "Memory", iconPath: "M5 19V6a3 3 0 0 1 3-3h11v18H8a2 2 0 0 1 0-4h11 M10 7h5 M10 11h3" }] : []),
    ])}
    <div class="sheet-body settings-panels">
      <section id="group-general" class="settings-section">
        <div class="preference-user">${avatar(ownerName ?? "Owner", "user")}
          <div><strong>${h(ownerName ?? "Group owner")}</strong><p class="muted">Group owner${owner ? " · You" : ""}</p></div>
        </div>
        <form id="group-profile">
          <label>Group name<input name="name" required maxlength="100" value="${h(group.name)}" ${owner ? "" : "readonly"}></label>
          ${owner ? '<div class="group-save"><output class="muted"></output><button type="submit" class="primary">Save changes</button></div>' : '<p class="muted">Only the group owner can change the name.</p>'}
        </form>
        <label class="inline-form memory-toggle">
          <input id="mentions-only" type="checkbox" ${group.mentionsOnly ? "checked" : ""} ${owner ? "" : "disabled"}>Mentions only</label>
        <p class="muted">Keep ordinary messages in the group without starting tasks. Pick a Bot or reply to its message.</p>
        ${owner && bots.length ? `<form id="group-responsibility">
          <label>Bot<select name="bot">${choiceOptions(bots)}</select></label>
          <label>Public role in this group<input name="label" maxlength="60" placeholder="Research, editing…"></label>
          <div class="group-save"><output class="muted"></output><button type="submit">Save role</button></div>
        </form>` : ""}
        ${owner && disband ? `<div class="danger-zone"><p class="muted">Close this group for everyone and stop its tasks and automations.</p>
          <button type="button" class="danger" data-disband>Disband group</button></div>` : ""}
      </section>
      <section id="group-members" class="settings-section" hidden></section>
      ${memory ? `<section id="group-memory" class="settings-section" hidden>
        ${group.learningEnabled === undefined ? "" : `<label class="inline-form memory-toggle">
          <input type="checkbox" ${group.learningEnabled ? "checked" : ""} ${owner ? "" : "disabled"}>Learn from this group</label>
          <p class="muted">${owner ? "Your Bot can save clear group decisions when it responds first, even without an @mention. Pausing keeps saved decisions."
            : "Only the group owner can change learning or manage saved decisions."}</p>`}
        ${canReview ? `<div class="decision-heading"><h3>Saved decisions</h3>
          <button type="button" aria-label="Refresh decisions" data-refresh-decisions>Refresh</button></div>
          <input type="search" aria-label="Search decisions" placeholder="Search decisions" hidden>
          <div data-decisions aria-live="polite"></div>` : ""}
      </section>` : ""}
    </div></div>`);
  const view = $("[data-group-settings]", dialog);
  const live = () => dialog.open && view.isConnected;
  const form = $<HTMLFormElement>("#group-profile", view);
  const input = $<HTMLInputElement>("input", form);
  const status = form.querySelector("output");
  input.oninput = () => {
    input.setCustomValidity("");
    if (status) status.textContent = "";
  };
  form.onsubmit = event => {
    event.preventDefault();
    if (!owner) return;
    if (!input.value.trim()) {
      input.setCustomValidity("Enter a group name.");
      input.reportValidity();
      return;
    }
    void submitted(form, async () => {
      input.readOnly = true;
      try {
        const updated = await api<GroupSettings>(path + "/settings", { name: input.value.trim() }, "PATCH");
        renamed(updated.name);
        if (!live()) return;
        input.value = input.defaultValue = updated.name;
        if (status) status.textContent = "Saved";
      } finally { input.readOnly = false; }
    });
  };
  const policy = $<HTMLInputElement>("#mentions-only", view);
  if (owner) policy.onchange = async () => {
    policy.disabled = true;
    const requested = policy.checked;
    try {
      const updated = await api<GroupSettings>(path + "/settings", { mentionsOnly: requested }, "PATCH");
      policy.checked = !!updated.mentionsOnly;
    } catch (error) {
      policy.checked = !requested;
      if (live()) noticeError(error);
    } finally { policy.disabled = false; }
  };
  const roles = view.querySelector<HTMLFormElement>("#group-responsibility");
  if (roles) {
    const picker = $<HTMLSelectElement>("select", roles);
    const label = $<HTMLInputElement>("input", roles);
    const saved = $("output", roles);
    const select = () => {
      label.value = bots.find(m => m.id === picker.value)?.responsibility ?? "";
      saved.textContent = "";
    };
    select();
    picker.onchange = select;
    label.oninput = () => { saved.textContent = ""; };
    roles.onsubmit = event => {
      event.preventDefault();
      const bot = bots.find(m => m.id === picker.value);
      if (!bot) return;
      const botRole = { botId: bot.id, label: label.value.trim() };
      void submitted(roles, async () => {
        await api(path + "/settings", { botRole }, "PATCH");
        bot.responsibility = botRole.label;
        if (picker.value === bot.id && label.value.trim() === botRole.label) saved.textContent = "Saved";
      });
    };
  }
  const remove = view.querySelector<HTMLButtonElement>("[data-disband]");
  if (remove && disband) remove.onclick = async () => {
    remove.disabled = true;
    try { await disband(); } finally { remove.disabled = false; }
  };
  const learning = view.querySelector<HTMLInputElement>("#group-memory input[type=checkbox]");
  if (learning && owner) learning.onchange = async () => {
    learning.disabled = true;
    try {
      const updated = await api<GroupSettings>(path + "/settings", { learningEnabled: learning.checked }, "PATCH");
      learning.checked = !!updated.learningEnabled;
    } catch (error) {
      learning.checked = !learning.checked;
      if (live()) noticeError(error);
    } finally { learning.disabled = false; }
  };

  const list = view.querySelector<HTMLElement>("[data-decisions]");
  const refresh = view.querySelector<HTMLButtonElement>("[data-refresh-decisions]");
  const search = view.querySelector<HTMLInputElement>("#group-memory input[type=search]");
  function filterDecisions() {
    if (!search || !list) return;
    const rows = [...list.querySelectorAll("li")];
    const query = search.value.trim().toLowerCase();
    search.hidden = rows.length < 2 && !query;
    for (const row of rows) row.hidden = !row.querySelector("span")!.textContent.toLowerCase().includes(query);
    const empty = list.querySelector<HTMLElement>("[data-no-results]");
    if (empty) empty.hidden = rows.some(row => !row.hidden);
  }
  if (search) search.oninput = filterDecisions;
  let generation = 0;
  let revision: string | undefined;
  async function loadDecisions() {
    if (!list || !refresh) return;
    const request = ++generation;
    refresh.disabled = true;
    if (!list.childElementCount) list.textContent = "Loading decisions…";
    try {
      const notes = await api<Memory[]>(path + "/decisions");
      if (!live() || request !== generation) return;
      const next = JSON.stringify(notes.map(({ id, version }) => [id, version]));
      if (next === revision) return;
      revision = next;
      list.innerHTML = notes.length ? `<ul class="settings-list">${notes.map((note, i) =>
        `<li><span>${h(note.text)}</span><button type="button" data-revoke="${i}">Revoke</button></li>`).join("")}</ul>
          <p class="muted" data-no-results hidden>No matching decisions.</p>`
        : '<p class="muted">No saved decisions yet.</p>';
      filterDecisions();
      for (const button of list.querySelectorAll<HTMLButtonElement>("button[data-revoke]")) {
        const note = notes[Number(button.dataset.revoke)];
        button.onclick = async () => {
          if (!await confirmDialog({ title: "Revoke decision", body: `Remove “${note.text}” from this group’s memory?`,
            confirmLabel: "Revoke", danger: true }) || !live() || !button.isConnected) return;
          button.disabled = true;
          try {
            await api(path + "/decisions/" + segment(note.id) + "?expectedVersion=" + note.version, undefined, "DELETE");
          } catch (error) { if (live()) noticeError(error); }
          if (button.isConnected) button.disabled = false;
          if (live()) await loadDecisions();
        };
      }
    } catch (error) {
      if (!live() || request !== generation) return;
      revision = undefined;
      list.innerHTML = `<p class="muted">${h(errorMessage(error))}</p><button type="button">Retry</button>`;
      $("button", list).onclick = loadDecisions;
    } finally {
      if (request === generation) refresh.disabled = false;
    }
  }
  if (refresh) {
    refresh.onclick = loadDecisions;
    // Capture finishes after the reply. Refresh only while the owner is looking at this panel.
    const update = () => {
      if (!live()) return stop();
      if (view.dataset.activePanel === "group-memory" && !document.hidden && !refresh.disabled
        && !document.querySelector("#confirm-dialog[open]")) void loadDecisions();
    };
    const timer = window.setInterval(update, 10_000);
    function stop() {
      window.clearInterval(timer);
      window.removeEventListener("focus", update);
    }
    window.addEventListener("focus", update);
    dialog.addEventListener("close", stop, { once: true });
  }
  const memberPanel = $("#group-members", view);
  bindPanelTabs(view, undefined, id => {
    $(".settings-panels", view).scrollTop = 0;
    if (id === "group-members" && !memberPanel.childElementCount) roster(memberPanel);
    if (id === "group-memory") void loadDecisions();
  });
}
