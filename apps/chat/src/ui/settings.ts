import { confirmDialog } from "./confirm.js";
import { navIcon } from "./navigation.js";
import { bindImport, importForm } from "./memory-import.js";
import { connectorActionName } from "@hyperbot/local-app/actions";
import { locationForm, bindLocation } from "./location.js";
import type { SavedLocation, OwnerMemory, AppConnection, Bot, BotModelCatalog, BotTool, ConnectionGrant, ConnectionLink, ConnectionLinkStatus, ConnectorToolkit, Group, LocalUser, Memory,
  MemoryCaptureStatus, MemoryRevision } from "@hyperbot/contracts";
import { $, ChatError, api, avatar, choiceOptions, controls, errorMessage, formValues, h, notice, noticeError, segment, submitted } from "@hyperbot/local-app/view";

import { copyText, showCopyFeedback } from "./copy.js";
import { bindPanelTabs, panelTabBar } from "./panel-tabs.js";

const workspaceLabels = {
  workspace_chat: "Chat only",
  workspace_ask: "Ask every time",
  workspace_auto: "Auto in isolated workspace",
};
export function workspaceSetting(name: string) { return Object.hasOwn(workspaceLabels, name); }

export function workspaceField(selected = "workspace_auto") {
  return `<div data-workspace-field>
    <label>Workspace permissions<select name="workspaceMode">
      ${Object.entries(workspaceLabels).map(([name, label]) =>
        `<option value="${name}" ${name === selected ? "selected" : ""}>${label}</option>`).join("")}
    </select></label>
    <small class="muted">Controls commands and file edits. Exports need approval. Connected apps and Computer have separate permissions.</small>
  </div>`;
}

export function botAvatarUrl(bot?: Pick<Bot, "id" | "hasAvatar" | "profileVersion">) {
  return bot?.hasAvatar ? `/api/bots/${segment(bot.id)}/avatar?v=${bot.profileVersion ?? 1}` : undefined;
}

async function cropAvatar(file: File) {
  if (file.size > 8 * 1024 * 1024 || !["image/png", "image/jpeg", "image/webp"].includes(file.type)) {
    throw new ChatError(400, "invalid_avatar_image");
  }
  const image = await createImageBitmap(file).catch(() => { throw new ChatError(400, "unreadable_avatar_image"); });
  try {
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = 96;
    const side = Math.min(image.width, image.height);
    canvas.getContext("2d")!.drawImage(image, (image.width - side) / 2, (image.height - side) / 2, side, side, 0, 0, 96, 96);
    return canvas;
  } finally { image.close(); }
}

function bindAvatar(profile: HTMLFormElement, bot: Bot) {
  const file = $<HTMLInputElement>('input[name="avatar"]', profile);
  const pick = $<HTMLButtonElement>("[data-pick-avatar]", profile);
  const reset = $<HTMLButtonElement>("[data-reset-avatar]", profile);
  const save = $<HTMLButtonElement>('button[type="submit"]', profile);
  const status = $("[data-avatar-status]", profile);
  let draft: HTMLCanvasElement | null | undefined;
  function show(next: typeof draft, name?: string) {
    draft = next;
    pick.innerHTML = avatar(bot.name, "bot", draft === undefined ? botAvatarUrl(bot) : undefined);
    if (draft) $(".avatar", pick).replaceChildren(draft);
    reset.hidden = !bot.hasAvatar && draft === undefined;
    reset.textContent = draft === undefined ? "Remove avatar" : "Undo";
    $("[data-filename]", profile).textContent = name ?? "";
    status.textContent = draft ? "Save profile to apply" : draft === null ? "Save profile to remove" : "PNG, JPEG or WebP · Up to 8 MB";
  }
  show(undefined);
  pick.onclick = () => file.click();
  reset.onclick = () => {
    show(draft === undefined ? null : undefined);
    if (reset.hidden) pick.focus();
  };
  file.onchange = async () => {
    const picked = file.files?.[0];
    if (!picked) return;
    file.value = "";
    pick.disabled = reset.disabled = save.disabled = true;
    status.textContent = "Preparing preview…";
    try { show(await cropAvatar(picked), picked.name); }
    catch (error) { show(undefined); status.textContent = errorMessage(error); }
    finally { pick.disabled = reset.disabled = save.disabled = false; }
  };
  return () => draft ? draft.toDataURL("image/png").split(",")[1] : draft;
}

export async function botSettings(botId: string, memoryEnabled: boolean, captureAvailable: boolean, user: LocalUser, onSaved: (bot: Bot) => void, bots: Bot[], canConnect: boolean, groups: Group[], editingId?: string, initialPanel?: string, undo?: { before: Memory; version: number }, onDelete?: () => Promise<boolean>, scoped = false) {
  const path = `/api/bots/${segment(botId)}`;
  const local = bots.find(item => item.id === botId)?.harnessId;
  const availableModels = local ? undefined : api<BotModelCatalog>("/api/models").catch(() => undefined);
  const [bot, settings, memories, capture, owner, memoryUse, position] = await Promise.all([
    api<Bot>(path), api<BotTool[]>(`${path}/tools?includeWorkspace=true`), memoryEnabled ? api<Memory[]>(`${path}/memories`) : [],
    captureAvailable ? api<MemoryCaptureStatus>(`${path}/memory-capture`) : undefined,
    memoryEnabled ? api<OwnerMemory>("/api/me/memory").catch(error => {
      if (!(error instanceof ChatError && [403, 404].includes(error.status))) throw error;
      return undefined;
    }) : undefined,
    memoryEnabled ? api<{ enabled: boolean }>(path + "/memory-use") : undefined,
    api<{ location: SavedLocation | null }>(path + "/location").catch(error => {
      if (!(error instanceof ChatError && [403, 404].includes(error.status))) throw error;
      return undefined;
    }),
  ]);
  const tools = settings.filter(tool => !workspaceSetting(tool.name));
  const workspace = settings.find(tool => workspaceSetting(tool.name) && tool.enabled);
  const reopen = (memoryId?: string, previous?: typeof undo) => botSettings(botId, memoryEnabled, captureAvailable, user, onSaved, bots, canConnect, groups, memoryId, view.dataset.activePanel, previous, onDelete, scoped);
  const topics = [...new Set(memories.flatMap(note => note.tags))].sort();
  const editing = memories.find(({ id }) => id === editingId);
  const factOf = (item: Memory) => item.updatedFrom?.fact ?? item.createdFrom?.fact;
  function describe(item: Memory) {
    const fact = factOf(item);
    return fact ? [fact.key, fact.state, fact.effectiveAt].filter(Boolean).join(" · ") : "";
  }
  function memoryRow(item: Memory) {
    const fact = factOf(item);
    const date = fact?.effectiveAt?.split("T")[0];
    const tags = item.tags.filter(tag => tag !== fact?.key);
    const info = [visibility(item), fact?.key, fact?.state, date, ...tags].filter(Boolean).join(" · ");
    return `<li>
      <div class="memory-note"><span>${h(item.text)}</span>
        <small title="${h(describe(item))}">${item.pinned ? '<b>Pinned</b> ' : ""}${h(info)}</small></div>
      <div class="memory-buttons">
        <button type="button" aria-label="Edit" title="Edit" data-edit-memory="${h(item.id)}">
          ${navIcon("M4 16 17 3l4 4L8 20l-5 1z M14 6l4 4")}</button>
        <button type="button" aria-label="Revision history" title="Revision history" data-memory-history="${h(item.id)}"
          aria-expanded="false" aria-controls="memory-history-${h(item.id)}">
          ${navIcon("M3 4v5h5 M3 9a9 9 0 1 1 1 8 M12 7v5l3 2")}</button>
        <button type="button" aria-label="Delete" title="Delete" data-delete-memory="${h(item.id)}">
          ${navIcon("M3 6h18 M9 6V3h6v3 M6 6l1 15h10l1-15 M10 10v7 M14 10v7")}</button>
      </div>
      <div id="memory-history-${h(item.id)}" data-memory-revisions hidden></div></li>`;
  }
  function groupLabel(id: string) {
    const name = groups.find(group => group.id === id)?.name;
    const duplicate = name && groups.some(group => group.id !== id && group.name === name);
    return `Only group ${name ?? id}${duplicate ? " (" + id.slice(0, 8) + ")" : ""}`;
  }
  const visibility = (item: Memory) => item.createdFrom?.groupId ? groupLabel(item.createdFrom.groupId) : item.visibility === "shared" ? (scoped ? "Unscoped shared note (inactive)" : "Available in the bot’s groups") : "Private to me";
  const dialog = controls(`${bot.name} settings`, `<div class="settings-shell" data-bot-settings>
    ${panelTabBar("Bot settings", [
      { id: "bot-profile-panel", label: "Profile", iconPath: "M16 8a4 4 0 1 1-8 0 4 4 0 1 1 8 0 M4 21v-1a6 6 0 0 1 6-6h4a6 6 0 0 1 6 6v1" },
      ...(local && !tools.length ? [] : [{ id: "bot-tools-panel", label: "Tools", iconPath: "M21 7a6 6 0 0 1-8 6L6 20a2 2 0 0 1-3-3l7-7a6 6 0 0 1 7-8l-4 4 4 4 4-4z" }]),
      ...(memoryEnabled ? [{ id: "bot-memory-panel", label: "Memory", iconPath: "M5 19V6a3 3 0 0 1 3-3h11v18H8a2 2 0 0 1 0-4h11 M10 7h5 M10 11h3" }] : []),
    ])}
    <div class="sheet-body settings-panels">
    <section class="settings-section" id="bot-profile-panel"><form class="panel-section" id="bot-profile">
      <div class="profile-avatar-field">
        <input hidden aria-label="Upload avatar" name="avatar" type="file" accept="image/png,image/jpeg,image/webp">
        <button type="button" aria-label="Change avatar" title="Change avatar" data-pick-avatar></button>
        <div><h3>Avatar</h3><small data-filename></small><small role="status" data-avatar-status></small>
          <button type="button" data-reset-avatar hidden></button></div>
      </div>
      <label>Display name<input name="name" required maxlength="100" value="${h(bot.name)}"></label>
      <label>Bot instructions<textarea name="instructions" rows="3" required maxlength="4000">${h(bot.instructions)}</textarea></label>
      <label>${local ? "Local harness" : "Model"}<select name="modelId" aria-label="${local ? "Local harness" : "Model"}" disabled>
        <option>${local ? h(local) + " (local CLI)" : "Loading models…"}</option></select></label>
      <div class="panel-actions"><button class="primary" type="submit">Save profile</button></div>
    </form>
    ${position ? locationForm(position.location) : ""}
    ${onDelete ? `<div class="danger-zone">
      <p class="muted">Permanently delete this Bot and its private chats.</p>
      <button type="button" class="danger" id="delete-bot">Delete Bot</button></div>` : ""}</section>
    <section class="settings-section panel-section" id="bot-tools-panel" hidden>
    ${workspace ? workspaceField(workspace.name) + '<small class="muted">Changing this stops active runs and starts a fresh workspace.</small>' : ""}
    <div class="tools-search">
      <input id="bot-tool-query" type="search" aria-label="Find a tool" data-settings-tool-search placeholder="Search tools…" autocomplete="off">
      ${canConnect ? '<button data-cmd="connections" type="button" aria-haspopup="dialog">Manage apps</button>' : ""}
    </div>
    ${local ? '<p class="muted">Tool results go to this CLI and its model. Connected apps follow your existing permissions. Groups only receive explicitly shared reads. Writes require approval.</p>' : !tools.some(t => t.name === "computer_use") ? '<p class="muted">Screen control is unavailable in this profile.</p>' : ""}
    ${tools.some(t => t.name === "sandbox_python_file") && !tools.some(t => t.name === "sandbox_python")
      ? '<p class="muted">Python calculations are built in. File creation has a separate switch.</p>' : ""}
    <div class="panel-heading">
      <div class="tool-filter" role="group" aria-label="Filter by tool status">
        <button type="button" aria-pressed="true" data-filter="all">All</button>
        <button type="button" aria-pressed="false" data-filter="on">Enabled</button>
        <button type="button" aria-pressed="false" data-filter="off">Disabled</button>
      </div>
      <div class="tool-status muted"><span role="status" data-enabled-count></span><span>Changes save automatically</span></div>
    </div>
    <div class="panel-empty" data-settings-tool-empty hidden>
      <span role="status">No matching tools.</span> <button type="button" data-clear-tools>Clear filters</button>
    </div>
    <ul class="settings-list">${tools.map((tool) => `<li><label><input type="checkbox" data-tool="${h(tool.name)}" ${tool.enabled ? "checked" : ""}>
      <span><strong>${h(toolTitle(tool.name))}</strong><small title="${h(toolHint(tool))}">${h(toolHint(tool))}</small></span></label></li>`).join("")}</ul></section>
    ${memoryEnabled ? `<section class="settings-section" id="bot-memory-panel" hidden>
      <div class="memory-switches">
        <label class="inline-form memory-toggle"><input type="checkbox" id="memory-use" ${memoryUse?.enabled ? "checked" : ""}>Use saved memories</label>
        ${!memoryUse?.enabled ? '<p class="muted">Recall and learning are paused. Your notes are still here.</p>'
          : local ? '<p class="muted">Your local agent receives relevant notes with each message. Private notes stay out of groups.</p>'
          : '<p class="muted">Recall notes and search past chats.</p>'}
        ${capture ? `<label class="inline-form memory-toggle"><input type="checkbox" id="memory-capture" ${!memoryUse?.enabled || owner?.capture === false ? "disabled" : ""} ${capture.enabled ? "checked" : ""}>Learn from private chats</label>` : ""}
        ${capture && owner ? `<p class="muted" id="memory-paused" ${owner.capture === false ? "" : "hidden"}>Learning is off for all private Bots. Change it in More options.</p>` : ""}
        ${!local && capture?.groupEnabled !== undefined ? `<p class="muted">Group learning is <strong id="group-memory-state">${capture.groupEnabled ? "on" : "off"}</strong>.
          In groups you own, your Bot can learn decisions without a mention. Turning off learning stops both.</p>
          <button type="button" id="stop-capture" ${capture.groupEnabled && !capture.enabled ? "" : "hidden"}>Stop learning for this Bot</button>` : ""}
        ${local && capture ? '<p class="muted">Learning sends eligible private messages to Hyperbot’s memory model. Off by default for local agents.</p>' : ""}
      </div>
      <div id="memory-saved" ${editing ? "hidden" : ""}>
        <div class="memory-toolbar">
          ${memories.length ? `<select id="memory-topic" aria-label="Filter notes"><option value="">All notes (${memories.length})</option>
            <option value="pinned">Pinned preferences (${memories.filter(m => m.pinned).length})</option>
            ${topics.map((term, i) => `<option value="t${i}">${h(term)}</option>`).join("")}</select>` : "<h3>Saved notes</h3>"}
          <button type="button" class="primary" data-add-memory>+ Add memory</button>
        </div>
        ${undo && memories.some(m => m.id === undo.before.id && m.version === undo.version) ?
          '<button type="button" id="undo-memory">Undo last edit</button>' : ""}
        ${memories.length ? `<ul class="memory-list">${memories.map(memoryRow).join("")}</ul>
          <p class="muted" data-memory-empty hidden>No notes match this filter.</p>`
          : '<p class="muted">No saved memories yet.</p>'}
      </div>
    <form id="memory-form" ${editing ? "" : "hidden"}>
      <label>${editing ? "Edit memory" : "New memory"}<textarea name="text" rows="2" required maxlength="1000">${h(editing?.text)}</textarea></label>
      <div class="form-row"><label>Visibility<select name="visibility">${editing?.createdFrom?.groupId ? "" : '<option value="private">Private to me</option>'}
        ${scoped && !editing?.createdFrom?.groupId ? "" : `<option value="shared" ${editing?.visibility === "shared" ? "selected" : ""}>${editing?.createdFrom?.groupId ? h(visibility(editing)) : "Private chat and all Bot groups"}</option>`}</select></label>
      <label>Tags<input aria-label="Tags (comma-separated)" placeholder="Work, travel" name="tags" value="${h(editing?.tags.join(", "))}" maxlength="334"></label></div>
      <label class="inline-form"><input name="pinned" type="checkbox" ${editing?.pinned ? "checked" : ""}>Pin as a preference</label>
      <div class="panel-actions"><button class="primary" type="submit">${editing ? "Save changes" : "Save memory"}</button>
        <button type="button" data-close-memory-edit>Cancel</button></div>
    </form>
    <details class="memory-options"><summary>More options</summary>
      ${importForm}
      <details id="memory-recent"><summary>Recent work and unfinished tasks</summary><div role="status"></div></details>
      ${owner ? `<details><summary>My private Bots</summary>
        ${capture ? `<label class="inline-form"><input type="checkbox" id="owner-capture" ${owner.capture ? "checked" : ""}>Learn preferences across my private Bots</label>
        <p class="muted">Each Bot keeps its own notes. Turning this off pauses all automatic capture.</p>` : ""}
        <form id="owner-memory"><label>Preference shared with my private Bots
          <textarea name="preference" maxlength="1000" rows="2">${h(owner.preference)}</textarea></label>
          <label>Share this preference with<select name="audience"><option value="all">All my private Bots</option>
            <option value="selected" ${owner.preferenceBotIds ? "selected" : ""}>Selected private Bots</option></select></label>
          <fieldset id="selected-bots" ${owner.preferenceBotIds ? "" : "hidden"}><legend>Only while private</legend>
            ${bots.filter(item => !item.shared).map(item => `<label class="inline-form">
              <input type="checkbox" name="recipient" value="${h(item.id)}" ${owner.preferenceBotIds?.includes(item.id) ? "checked" : ""}>
              ${h(item.name)}</label>`).join("")}</fieldset>
          <p class="muted">Only this text is shared. Clear it and save to remove it.</p>
          <button type="submit">Save shared preference</button></form></details>` : ""}
    </details></section>` : ""}</div></div>`);
  const view = $("[data-bot-settings]", dialog);
  const panels = $(".settings-panels", view);
  bindPanelTabs(view, initialPanel, () => { panels.scrollTop = 0; });
  if (memoryEnabled) bindImport(view, path, reopen, scoped);
  const addMemory = view.querySelector<HTMLButtonElement>("[data-add-memory]");
  const form = view.querySelector<HTMLFormElement>("#memory-form");
  if (form && addMemory) addMemory.onclick = async () => {
    $("#memory-saved", view).hidden = true;
    form.hidden = false;
    $("textarea", form).focus();
    form.scrollIntoView({ block: "nearest" });
    if (!groups.length || form.dataset.loaded) return;
    // Load only common memberships, and let the API recheck them on save.
    form.dataset.loaded = "true";
    try {
      const sharedGroups = await api<Group[]>(path + "/memory-groups");
      const picker = $<HTMLSelectElement>('select[name="visibility"]', form);
      for (const group of sharedGroups) picker.add(new Option(groupLabel(group.id), "group:" + group.id));
    } catch (error) {
      delete form.dataset.loaded;
      if (dialog.open) noticeError(error);
    }
  };
  if (workspace) {
    const field = $<HTMLSelectElement>("[name=workspaceMode]", view);
    let saved = workspace.name;
    field.onchange = async () => {
      field.disabled = true;
      try {
        await api(`${path}/tools`, { name: field.value, enabled: true }, "PUT");
        saved = field.value;
      } catch (error) { field.value = saved; noticeError(error); }
      finally { field.disabled = false; }
    };
  }
  const search = $<HTMLInputElement>("[data-settings-tool-search]", view);
  const noMatch = $("[data-settings-tool-empty]", view);
  const filters = [...view.querySelectorAll<HTMLButtonElement>(".tool-filter button")];
  const toolRows = [...view.querySelectorAll<HTMLElement>("#bot-tools-panel li")].map(row => {
    const box = $<HTMLInputElement>("[data-tool]", row);
    return { row, box, keywords: (row.textContent + " " + box.dataset.tool).toLowerCase() };
  });
  let mode = "all";
  function filterTools() {
    const terms = search.value.trim().toLowerCase().split(/\s+/);
    for (const button of filters) button.setAttribute("aria-pressed", String(mode === button.dataset.filter));
    for (const { row, box, keywords } of toolRows) {
      row.hidden = !terms.every(term => keywords.includes(term)) || (mode !== "all" && box.checked !== (mode === "on"));
    }
    const enabled = toolRows.filter(({ box }) => box.checked).length;
    $("[data-enabled-count]", view).textContent = `${enabled} of ${tools.length} enabled`;
    noMatch.hidden = toolRows.some(({ row }) => !row.hidden);
  }
  for (const button of filters) button.onclick = () => {
    mode = button.dataset.filter!;
    filterTools();
  };
  $("[data-clear-tools]", view).onclick = () => {
    mode = "all";
    search.value = "";
    filterTools();
    search.focus();
  };
  search.oninput = filterTools;
  filterTools();
  const profile = $<HTMLFormElement>("#bot-profile", dialog);
  const model = $<HTMLSelectElement>('select[name="modelId"]', profile);
  void availableModels?.then((catalog) => {
    if (!dialog.open || !model.isConnected) return;
    const models = catalog?.models ?? [];
    const currentMissing = bot.modelId && !models.some(({ id }) => id === bot.modelId);
    model.innerHTML = `<option value="">Deployment default${catalog ? ` (${h(catalog.defaultModelId)})` : ""}</option>
      ${currentMissing ? `<option value="${h(bot.modelId)}" selected>${h(bot.modelId)} (current)</option>` : ""}
      ${models.map(({ id }) => `<option value="${h(id)}" ${id === bot.modelId ? "selected" : ""}>${h(id)}</option>`).join("")}`;
    model.disabled = !catalog && !bot.modelId;
  });
  const readAvatar = bindAvatar(profile, bot);
  profile.onsubmit = (event) => {
    event.preventDefault();
    void submitted(profile, async () => {
      const value = formValues(profile);
      const chosenModel = value("modelId") || null;
      const modelId = model.disabled || chosenModel === (bot.modelId ?? null) ? undefined : chosenModel;
      const avatar = readAvatar();
      profile.inert = true;
      const updated = await api<Bot>(path, {
        name: value("name"), instructions: value("instructions"), avatar, expectedVersion: bot.profileVersion,
        modelId,
      }, "PATCH").finally(() => { profile.inert = false; });
      onSaved(updated);
      if (dialog.open && profile.isConnected) await reopen(editingId);
    });
  };
  for (const { box, row } of toolRows) box.onchange = async () => {
    const focused = document.activeElement === box;
    box.disabled = true;
    try { await api(`${path}/tools`, { name: box.dataset.tool, enabled: box.checked }, "PUT"); }
    catch (error) { box.checked = !box.checked; noticeError(error); }
    finally {
      box.disabled = false;
      filterTools();
      if (focused && document.activeElement === document.body && dialog.open && view.isConnected) {
        if (row.hidden) filters.find(button => button.dataset.filter === mode)?.focus();
        else box.focus();
      }
    }
  };
  let lastEnabled = capture?.enabled ?? false;
  const stop = dialog.querySelector<HTMLButtonElement>("#stop-capture");
  function showCapture({ enabled, groupEnabled }: MemoryCaptureStatus) {
    const state = dialog.querySelector("#group-memory-state");
    if (state) state.textContent = groupEnabled ? "on" : "off";
    if (stop) stop.hidden = !groupEnabled || enabled;
    lastEnabled = enabled;
    if (captureBox) captureBox.checked = enabled;
  }
  const useBox = dialog.querySelector<HTMLInputElement>("#memory-use");
  if (useBox) useBox.onchange = async () => {
    useBox.disabled = true;
    try {
      await api(path + "/memory-use", { enabled: useBox.checked }, "PUT");
      await reopen();
    } catch (error) { useBox.checked = !useBox.checked; noticeError(error); }
    finally { useBox.disabled = false; }
  };
  const globalBox = dialog.querySelector<HTMLInputElement>("#owner-capture");
  if (globalBox) globalBox.onchange = async () => {
    globalBox.disabled = true;
    try {
      await api("/api/me/memory", { capture: globalBox.checked }, "PATCH");
      const current = await api<MemoryCaptureStatus>(path + "/memory-capture");
      if (captureBox) {
        captureBox.disabled = !memoryUse?.enabled || !globalBox.checked;
        const paused = view.querySelector<HTMLElement>("#memory-paused");
        if (paused) paused.hidden = globalBox.checked;
        showCapture(current);
      }
    } catch (error) { globalBox.checked = !globalBox.checked; noticeError(error); }
    finally { globalBox.disabled = false; }
  };
  const shared = dialog.querySelector<HTMLFormElement>("#owner-memory");
  const audience = shared?.querySelector<HTMLSelectElement>("[name=audience]");
  if (audience) audience.onchange = () => { $("#selected-bots", view).hidden = audience.value !== "selected"; };
  if (shared) shared.onsubmit = event => {
    event.preventDefault();
    void submitted(shared, async () => {
      const preferenceBotIds = audience?.value === "selected" ? new FormData(shared).getAll("recipient") : null;
      await api("/api/me/memory", { preference: formValues(shared)("preference"), preferenceBotIds }, "PATCH");
      notice("Shared preference saved.");
    });
  };
  if (position) bindLocation(dialog, path, position.location);
  const deleteButton = dialog.querySelector<HTMLButtonElement>("#delete-bot");
  if (deleteButton && onDelete) deleteButton.onclick = async () => {
    deleteButton.disabled = true;
    try {
      if (await onDelete() && dialog.open) dialog.close();
    } finally {
      if (deleteButton.isConnected) deleteButton.disabled = false;
    }
  };
  const captureBox = dialog.querySelector<HTMLInputElement>("#memory-capture");
  if (captureBox) {
    const saveCapture = async (enabled: boolean) => {
      if (stop) stop.disabled = true;
      captureBox.disabled = true;
      try { showCapture(await api<MemoryCaptureStatus>(`${path}/memory-capture`, { enabled }, "PUT")); }
      catch (error) { captureBox.checked = lastEnabled; noticeError(error); }
      finally { captureBox.disabled = false; if (stop) stop.disabled = false; }
    };
    if (stop) stop.onclick = () => saveCapture(false);
    captureBox.onchange = () => saveCapture(captureBox.checked);
  }
  const filter = view.querySelector<HTMLSelectElement>("#memory-topic");
  if (filter) filter.onchange = () => {
    const topic = filter.value;
    let matches = 0;
    for (const [i, row] of [...view.querySelectorAll<HTMLElement>(".memory-list > li")].entries()) {
      row.hidden = topic === "pinned" ? !memories[i].pinned
        : !!topic && !memories[i].tags.includes(topics[Number(topic.slice(1))]);
      if (!row.hidden) matches++;
    }
    $("[data-memory-empty]", view).hidden = matches > 0;
  };
  const recent = view.querySelector<HTMLDetailsElement>("#memory-recent");
  if (recent) recent.ontoggle = async () => {
    if (!recent.open) return;
    const target = $("div", recent);
    target.textContent = "Loading recent tasks…";
    try {
      const tasks = await api<{ id: string; state: string; title: string; open: boolean }[]>(path + "/recent-work");
      target.innerHTML = tasks.map(task => `<button type="button" data-cmd="open-action" data-id="${h(task.id)}">
        ${task.open ? "Unfinished" : h(task.state)} · ${h(task.title)}</button>`).join("") || "No recent private tasks.";
    } catch (error) { target.textContent = errorMessage(error); }
  };
  const undoButton = view.querySelector<HTMLButtonElement>("#undo-memory");
  if (undoButton && undo) undoButton.onclick = async () => {
    undoButton.disabled = true;
    const { id, text, pinned, tags, visibility } = undo.before;
    try {
      await api(path + "/memories/" + segment(id), { text, pinned, tags, visibility, fact: factOf(undo.before), expectedVersion: undo.version }, "PATCH");
      await reopen();
    } catch (error) { noticeError(error); undoButton.disabled = false; }
  };
  if (!form) return;
  form.onsubmit = (event) => {
    event.preventDefault();
    void submitted(form, async () => {
      const field = formValues(form);
      const visibility = field("visibility");
      const data = {
        text: field("text"), pinned: new FormData(form).has("pinned"),
        ...(visibility.startsWith("group:") ? { visibility: "shared", groupId: visibility.slice(6) } : { visibility }),
        tags: field("tags").split(/[,\uff0c]/).map((tag) => tag.trim()).filter(Boolean),
      };
      if (editing) {
        const saved = await api<Memory>(path + "/memories/" + segment(editing.id), { ...data, fact: factOf(editing), expectedVersion: editing.version }, "PATCH");
        await reopen(undefined, { before: editing, version: saved.version });
      } else {
        await api(path + "/memories", data);
        await reopen();
      }
    });
  };
  for (const button of dialog.querySelectorAll<HTMLButtonElement>("[data-edit-memory]")) button.onclick = () =>
    void reopen(button.dataset.editMemory).catch(noticeError);
  for (const button of dialog.querySelectorAll<HTMLButtonElement>("[data-memory-history]")) button.onclick = async () => {
    const panel = $<HTMLElement>("[data-memory-revisions]", button.closest("li")!);
    panel.hidden = !panel.hidden;
    button.setAttribute("aria-expanded", String(!panel.hidden));
    if (panel.hidden) return;
    panel.innerHTML = '<p role="status">Loading revision history…</p>';
    button.disabled = true;
    try {
      const revisions = await api<MemoryRevision[]>(`${path}/memories/${segment(button.dataset.memoryHistory!)}/history`);
      if (dialog.open && panel.isConnected) panel.innerHTML = memoryHistory(revisions, user);
    } catch (error) {
      if (dialog.open && panel.isConnected) panel.textContent = errorMessage(error);
    } finally { button.disabled = false; }
  };
  for (const button of dialog.querySelectorAll<HTMLButtonElement>("[data-delete-memory]")) button.onclick = async () => {
    const item = memories.find(({ id }) => id === button.dataset.deleteMemory);
    if (!item || !(await confirmDialog({
      title: "Delete memory", body: `Delete “${item.text}” from ${bot.name}’s saved memories?`,
      confirmLabel: "Delete", danger: true,
    }))) return;
    button.disabled = true;
    try {
      await api(`${path}/memories/${segment(item.id)}?expectedVersion=${item.version}`, undefined, "DELETE");
      if (dialog.open && button.isConnected) await reopen();
    } catch (error) {
      if (!dialog.open || !button.isConnected) return;
      if (error instanceof ChatError && error.code === "memory_version_conflict") await reopen().catch(() => {});
      noticeError(error);
    } finally { button.disabled = false; }
  };
  $("[data-close-memory-edit]", form).onclick = () => {
    if (editing) return void reopen().catch(noticeError);
    form.reset();
    form.hidden = true;
    $("#memory-saved", view).hidden = false;
    addMemory?.focus();
  };
  if (editing) form.querySelector("textarea")?.focus();
}

function memoryHistory(revisions: MemoryRevision[], user: LocalUser) {
  const kinds = { legacy: "Imported", manual: "Manual", conversation: "Private chat instruction", agent: "Bot suggestion" };
  const operations = { created: "Create", updated: "Update", deleted: "Delete" };
  const dateTime = new Intl.DateTimeFormat("en-US", { dateStyle: "medium", timeStyle: "short" });
  return `<ul class="settings-list">${revisions.toReversed().map(({ at, operation, source, version }) => {
    const actor = source.userId === user.id ? user.name : source.userId;
    return `<li class="stacked"><strong>${h(operations[operation])} · ${h(kinds[source.kind])}</strong>
      <small>Version ${h(version)}${actor ? ` · ${h(actor)}` : ""}${at ? ` · <time datetime="${h(at)}">${h(dateTime.format(new Date(at)))}</time>` : ""}</small>
      ${source.runId ? `<button type="button" data-cmd="open-action" data-id="${h(source.runId)}">Open source task</button>` : ""}</li>`;
  }).join("")}</ul>`;
}

export function toolTitle(tool: string) {
  const names: Record<string, string> = {
    computer_use: "Use the Bot computer", computer_use_reset: "Reset computer session", computer_request_takeover: "Request human takeover",
    computer_export_file: "Save a computer file as an artifact", computer_stage_artifact: "Copy an attachment to the computer",
    computer_read_task_file: "Read files from the Bot computer", computer_browser_fill_secret: "Fill saved logins in the browser",
    harness_connectors: "Connected apps and MCP tools", ask_user: "Ask for clarification", save_text_artifact: "Save text files", get_utc_time: "Get UTC time",
    web_search: "Search the web", fetch_webpage: "Read public webpages", schedule_follow_up: "Schedule a follow-up",
    generate_pptx: "Create a PowerPoint file", generate_xlsx: "Create an Excel workbook",
    generate_docx: "Create a Word document", sandbox_python_file: "Generate files with Python",
    sandbox_python: "Run sandboxed Python", sandbox_bash: "Run sandboxed Bash", computer_shell: "Run commands on the Bot computer",
  };
  return Object.hasOwn(names, tool) ? names[tool]! : tool.replaceAll("_", " ").replace(/^./, c => c.toUpperCase());
}

function toolHint(tool: BotTool) {
  switch (tool.name) {
    case "harness_connectors": return "Use authorized connections and granted MCP tools";
    case "ask_user": return "Pause to ask a question";
    case "get_utc_time": return "Check the current date and time";
    case "save_text_artifact": return "Attach a downloadable file";
    case "web_search": return "Find public pages by keyword";
    case "fetch_webpage": return "Read text from a public URL";
    case "schedule_follow_up": return "Propose a reminder for later";
    default: return { read: "Read information", write: "Can make changes", user_input: "Ask for input",
      desktop: "Use the Bot computer", handoff: "Delegate to another Bot" }[tool.effect];
  }
}

function isGitHubUrl(url: URL) {
  return url.hostname === "github.com" || url.hostname.endsWith(".github.com");
}

/** Device-code sign-in (GitHub CLI): the one-time code is the focal point, with copy, steps and a live waiting state. */
function deviceAuthorizationPanel(link: ConnectionLink, url: URL) {
  const github = isGitHubUrl(url);
  const provider = github ? "GitHub" : "the app";
  return `<section class="action-card device-auth" aria-label="${github ? "GitHub sign-in" : "Device sign-in"}">
    <h3>${github ? "Sign in to GitHub" : "App authorization"}</h3>
    <ol class="device-auth-steps">
      <li><span class="device-auth-step-no" aria-hidden="true">1</span><span>Copy your one-time code</span></li>
      <li><span class="device-auth-step-no" aria-hidden="true">2</span><span>Open ${provider} and enter it to authorize</span></li>
    </ol>
    <div class="device-code-box">
      <code class="device-code" data-device-code aria-label="One-time code ${h(link.deviceCode!)}">${h(link.deviceCode!)}</code>
      <button type="button" class="device-code-copy" data-copy-auth="deviceCode">Copy code</button>
    </div>
    <div class="device-auth-actions">
      <a class="button primary device-auth-open" href="${h(url.href)}" target="_blank" rel="noopener noreferrer">${github ? "Open GitHub" : "Open authorization page"}<span aria-hidden="true"> ↗</span></a>
      <button type="button" data-copy-auth="url">Copy link</button>
      <button type="button" class="device-auth-cancel" data-cancel-auth>Cancel</button>
    </div>
    <footer class="device-auth-foot">
      <p class="device-auth-wait" role="status"><span class="device-auth-pulse" aria-hidden="true"></span>Waiting for ${github ? "GitHub " : ""}authorization…</p>
      <button id="refresh-connections" type="button" class="device-auth-refresh">Refresh after authorizing</button>
    </footer>
  </section>`;
}

function authorizationPanel(link: ConnectionLink, status: ConnectionLinkStatus["status"]) {
  const labels = { pending: "Waiting for authorization.", active: "Authorization complete. Account connected.", expired: "The authorization link expired. Get a new link.",
    revoked: "The authorized account was revoked." };
  const url = status === "pending" ? new URL(link.url) : undefined;
  if (url?.protocol === "https:" && link.deviceCode) return deviceAuthorizationPanel(link, url);
  return `<section class="action-card"><h3>App authorization</h3><p role="status">${labels[status]}</p>
    ${url?.protocol === "https:" ? `<a class="button primary" href="${h(url.href)}" target="_blank" rel="noopener noreferrer">Open authorization page</a>
      <button type="button" data-copy-auth="url">Copy link</button>
      <button type="button" data-cancel-auth>Cancel</button>
      <button id="refresh-connections" type="button">Refresh after authorizing</button>` : ""}</section>`;
}

let catalogCache: {
  expiresAt: number;
  request: Promise<ConnectorToolkit[]>;
  refresh?: Promise<ConnectorToolkit[]>;
} | undefined;

export function loadConnectorCatalog(): Promise<ConnectorToolkit[]> {
  if (catalogCache && catalogCache.expiresAt > Date.now()) return catalogCache.request;
  const entry = {
    expiresAt: Number.POSITIVE_INFINITY,
    request: api<ConnectorToolkit[]>("/api/connectors").then((items) => {
      entry.expiresAt = Date.now() + 5 * 60_000;
      return items;
    }).catch((error: unknown) => {
      if (catalogCache === entry) catalogCache = undefined;
      throw error;
    }),
  };
  catalogCache = entry;
  return entry.request;
}

function updatedConnectorCatalog() {
  const entry = catalogCache;
  if (!entry) return;
  entry.refresh ??= api<ConnectorToolkit[]>("/api/connectors?fresh=1").then((items) => {
    entry.request = Promise.resolve(items);
    entry.expiresAt = Date.now() + 5 * 60_000;
    return items;
  }).catch((error: unknown) => {
    entry.refresh = undefined;
    throw error;
  });
  return entry.refresh;
}

export function resetConnectorCatalog() {
  catalogCache = undefined;
}

const githubPresets = [
  { title: "repository and issue reads", tools: ["GITHUB_GET_A_REPOSITORY", "GITHUB_GET_AN_ISSUE",
    "GITHUB_LIST_REPOSITORY_ISSUES", "GITHUB_GET_A_PULL_REQUEST", "GITHUB_LIST_PULL_REQUESTS"] },
  { title: "issue comments (top-level issue or PR)", tools: ["GITHUB_CREATE_AN_ISSUE_COMMENT"] },
  { title: "PR reviews and inline comments", tools: ["GITHUB_LIST_PULL_REQUESTS_FILES",
    "GITHUB_CREATE_A_REVIEW_FOR_A_PULL_REQUEST", "GITHUB_CREATE_A_REVIEW_COMMENT_FOR_A_PULL_REQUEST"] },
  { title: "issue creation", tools: ["GITHUB_CREATE_AN_ISSUE"] },
];

const appPresets = new Map([
  ["gmail", { title: "email and thread lookup", tools: ["GMAIL_FETCH_EMAILS", "GMAIL_LIST_THREADS",
    "GMAIL_FETCH_MESSAGE_BY_MESSAGE_ID", "GMAIL_FETCH_MESSAGE_BY_THREAD_ID", "GMAIL_LIST_LABELS"] }],
  ["googlecalendar", { title: "calendar and availability lookup", tools: ["GOOGLECALENDAR_LIST_CALENDARS",
    "GOOGLECALENDAR_FIND_EVENT", "GOOGLECALENDAR_FIND_FREE_SLOTS"] }],
  ["googledrive", { title: "file search and reading", tools: ["GOOGLEDRIVE_FIND_FILE", "GOOGLEDRIVE_LIST_FILES",
    "GOOGLEDRIVE_GET_FILE_METADATA", "GOOGLEDRIVE_GET_DOCUMENT"] }],
  ["slack", { title: "message and thread lookup", tools: ["SLACK_SEARCH_MESSAGES",
    "SLACK_FETCH_MESSAGE_THREAD_FROM_A_CONVERSATION", "SLACK_RETRIEVE_MESSAGE_PERMALINK_URL"] }],
  ["notion", { title: "page and database lookup", tools: ["NOTION_SEARCH_NOTION_PAGE", "NOTION_RETRIEVE_PAGE",
    "NOTION_GET_PAGE_MARKDOWN", "NOTION_QUERY_DATABASE"] }],
]);

function suggestedTools(toolkit: string, slugs: string[]) {
  const preset = appPresets.get(toolkit);
  if (preset && preset.tools.some(tool => slugs.includes(tool))) return [preset];
  // Ranking affects the preview only. The provider controls actual execution policy.
  const prefix = toolkit.toUpperCase() + "_";
  const verbs = ["SEARCH", "FIND", "LIST", "FETCH", "LOOKUP", "READ", "GET"];
  const ranked = verbs.flatMap(verb => slugs.filter(slug => slug === prefix + verb || slug.startsWith(prefix + verb + "_")));
  return [{ title: "suggested tools", tools: ranked.slice(0, 6) }];
}

function offerGrants(form: HTMLFormElement, path: string, account: AppConnection, slugs: string[], refresh: () => Promise<void>,
                     grants: () => ConnectionGrant[] | undefined) {
  const updateCards: Array<(active: Map<string, ConnectionGrant> | undefined) => void> = [];
  const bot = $<HTMLSelectElement>('[name="botId"]', form);
  const scope = $<HTMLSelectElement>('[name="groupId"]', form);
  function update() {
    const current = grants()?.filter(g => g.botId === bot.value && g.groupId === (scope.value || null));
    const active = current && new Map(current.map(g => [g.tool, g]));
    for (const render of updateCards) render(active);
  }
  const { toolkit, automaticTools, readTools } = account;
  const group = !!scope.value;
  const panel = $("[data-presets]", form);
  const advanced = $<HTMLDetailsElement>("details", form);
  panel.replaceChildren();
  if (automaticTools && !group) advanced.querySelector("summary")!.after(panel);
  else advanced.before(panel);
  const offered = new Set(slugs);
  const result = document.createElement("p");
  result.setAttribute("role", "status");
  if (!group && toolkit === "gmail" && offered.has("GMAIL_FETCH_EMAILS")) {
    const hint = document.createElement("small");
    hint.textContent = "This grants ongoing access. For a one-time Gmail search, review the exact query in your Bot’s private chat instead.";
    panel.append(hint);
  }
  // Account-wide inventory requires an individual grant under Advanced.
  const groupReads = readTools?.filter(name => name !== "GITHUB_LIST_REPOSITORIES_FOR_THE_AUTHENTICATED_USER");
  const presets = group ? [{ title: "group reads", tools: groupReads ?? [] }]
    : toolkit === "github" ? githubPresets : suggestedTools(toolkit, slugs);
  for (const { title, tools } of presets) {
    const available = tools.filter(tool => offered.has(tool));
    if (!available.length) continue;
    if (!group && tools.includes("GITHUB_CREATE_A_REVIEW_FOR_A_PULL_REQUEST") &&
      !available.some(tool => tool.startsWith("GITHUB_CREATE_"))) continue;
    const button = document.createElement("button");
    button.type = "button";
    const preview = document.createElement("small");
    const describe = (tool: string) => tool.slice(toolkit.length + 1).replaceAll("_", " ").toLowerCase();
    updateCards.push(active => {
      const remaining = available.filter(tool => !active?.has(tool));
      const complete = remaining.length === 0;
      button.disabled = bot.disabled || complete;
      button.textContent = group ? (complete ? "Group reads enabled" : "Allow group reads")
        : (complete ? "Granted · " : "Grant ") + title;
      const lines = [];
      const label = automaticTools && !group ? "Optional · " : "To grant · ";
      if (remaining.length) lines.push((active ? label : "") + remaining.map(describe).join(", "));
      const enabled = available.flatMap(tool => {
        const grant = active?.get(tool);
        if (!grant) return [];
        return [describe(tool) + (Object.keys(grant.fixedArguments).length ? " (restricted)" : "")];
      });
      if (enabled.length) lines.push("Granted · " + enabled.join(", "));
      preview.textContent = lines.join("\n");
    });
    const card = document.createElement("div");
    card.className = "action-card";
    card.append(preview, button);
    panel.append(card);
    button.onclick = async () => {
      const value = formValues(form);
      const botId = value("botId");
      const groupId = value("groupId") || null;
      if (!!groupId !== group) return;
      if (value("args")) {
        result.textContent = "Use Advanced to authorize a tool with fixed arguments.";
        return;
      }
      const controls = [...form.querySelectorAll<HTMLButtonElement | HTMLSelectElement | HTMLInputElement>(
        "button:enabled, select:enabled, input:enabled")];
      controls.forEach(control => control.disabled = true);
      let granted = 0;
      result.textContent = "Checking existing grants…";
      try {
        const existing = await api<ConnectionGrant[]>(path + "/grants");
        for (const tool of available) {
          if (!form.isConnected || !form.closest("dialog[open]")) return;
          if (existing.some(g => g.botId === botId && (g.groupId ?? null) === groupId && g.tool === tool)) continue;
          result.textContent = "Enabling " + describe(tool) + "…";
          await api(path + "/grants", { botId, groupId: groupId ?? undefined, tool, readOnly: group || undefined });
          granted++;
        }
        result.textContent = granted + " granted, " + (available.length - granted) + " unchanged.";
      } catch {
        result.textContent = "Could not finish. " + granted + " granted. Check the list before retrying.";
      } finally {
        await refresh();
        controls.forEach(control => control.disabled = false);
        update();
      }
    };
  }
  if (group && !panel.childElementCount) {
    panel.textContent = "No verified read-only actions are available. Review individual tools in Advanced.";
  } else if (group) {
    panel.prepend(toolkit === "github"
      ? "Group members can ask this Bot about all repositories accessible to this account. Existing restrictions still apply."
      : "Group members can ask this Bot to read data from this account. Existing restrictions still apply.");
  } else if (automaticTools) {
    panel.prepend("Private chat works without manual grants. Manual permissions and revocations override automatic access.");
  } else if (panel.childElementCount) {
    panel.prepend(toolkit === "github" ? "Applies across repositories accessible to this account."
      : "Review these actions before granting access to this account.");
  } else {
    panel.hidden = true;
    return;
  }
  form.onchange = () => { result.textContent = ""; update(); };
  panel.append(result);
  panel.hidden = false;
  update();
  return update;
}

function filterConnectorOptions(form: HTMLFormElement, select: HTMLSelectElement) {
  const input = $<HTMLInputElement>("[data-filter-tool]", form);
  const status = $("[data-tool-results]", form);
  const identifier = $("[data-tool-id]", form);
  const selectedTool = () => { identifier.textContent = select.value; };
  select.onchange = selectedTool;
  // Searching should never submit a grant for the first matching tool.
  input.onkeydown = event => {
    if (event.key === "Enter" && !event.isComposing) {
      event.preventDefault();
      if (!select.disabled) select.focus();
    }
  };
  const options = Array.from(select.options);
  const submit = select.form?.querySelector<HTMLButtonElement>('button[type="submit"]');
  const normalize = (value: string) => value.toLowerCase().replace(/[_-]+/g, " ").trim();
  const searchable = options.map((option) => ({
    option, text: normalize(`${option.textContent} ${option.value}`),
  }));
  const update = () => {
    const terms = normalize(input.value).split(/\s+/);
    const selected = select.value;
    const matches = searchable.filter(({ text }) => terms.every(term => text.includes(term))).map(({ option }) => option);
    select.replaceChildren(...matches);
    if (matches.some(({ value }) => value === selected)) select.value = selected;
    select.disabled = matches.length === 0;
    if (submit) submit.disabled = select.disabled;
    status.textContent = select.disabled ? "No matching tools." : `${matches.length} of ${options.length} tools`;
    selectedTool();
  };
  input.oninput = update;
  update();
}

type CatalogApp = ConnectorToolkit & { description?: unknown; categories?: unknown };

function appCategories(item: CatalogApp): string[] {
  if (!Array.isArray(item.categories)) return [];
  const labels: string[] = [];
  for (const category of item.categories as unknown[]) {
    const label = typeof category === "string" ? category
      : category && typeof category === "object" && typeof (category as { name?: unknown }).name === "string"
        ? (category as { name: string }).name : "";
    if (label.trim() && !labels.includes(label.trim())) labels.push(label.trim());
  }
  return labels;
}

function appName(item: Pick<CatalogApp, "slug" | "name">) {
  if (typeof item.name === "string" && item.name && item.name !== item.slug) return item.name;
  if (item.slug === "github_native") return "GitHub CLI";
  if (item.slug === "github") return "GitHub";
  if (item.slug === "gmail") return "Gmail";
  return item.slug;
}

const normalizeAppText = (value: string) => value.toLowerCase().replace(/[_-]+/g, " ").trim();

function projectSetup(local: boolean, configured: boolean, personal = false) {
  return `<section class="settings-section panel-section project-setup">
    <h3>${configured ? "Replace project key" : "Connect Composio"}</h3>
    <p>Get a project API key from <a href="https://platform.composio.dev" target="_blank" rel="noopener noreferrer">the Composio dashboard</a>.
      Each app still needs its own account authorization.</p>
    ${local ? `<form method="post" data-project-key>
      <label>Project API key<input type="password" autocomplete="new-password" spellcheck="false" required
        minlength="12" maxlength="512" placeholder="Paste your Composio key"></label>
      <small>${personal ? "Verified and saved on the server for your account only. Each member uses their own key." : "Verified with Composio before saving on this computer."}</small>
      <button class="primary" type="submit">Verify and save</button>
      <p role="status" hidden></p></form>`
    : `<p>Ask your server administrator to set <code>HYPERBOT_COMPOSIO_API_KEY</code> and restart the API.</p>
       <button type="button" data-copy-variable>Copy variable name</button>`}
    </section>`;
}

function bindProjectSetup(dialog: HTMLDialogElement, refresh: () => void, setup?: { configured: boolean; personal?: boolean }) {
  const copy = dialog.querySelector<HTMLButtonElement>("[data-copy-variable]");
  if (copy) copy.onclick = async () => showCopyFeedback(copy, await copyText("HYPERBOT_COMPOSIO_API_KEY"), "Copy variable name");
  const form = dialog.querySelector<HTMLFormElement>("[data-project-key]");
  if (!form || !setup) return;
  const input = $<HTMLInputElement>("input", form);
  const status = $('[role="status"]', form);
  function message(text: string) { status.textContent = text; status.hidden = false; }
  dialog.addEventListener("close", () => { input.value = ""; }, { once: true });
  form.onsubmit = event => {
    event.preventDefault();
    void submitted(form, async () => {
      const key = input.value.trim();
      input.value = "";
      if (!/^[!-~]{12,512}$/.test(key)) return message("Paste only the project key, without spaces.");
      input.disabled = true;
      message("Verifying with Composio…");
      try {
        await api("/api/local/composio-key", { key });
        setup.configured = true;
        resetConnectorCatalog();
        if (form.isConnected && dialog.open) {
          refresh();
          notice("Project key verified and saved.");
        }
      } catch (error) {
        message(error instanceof ChatError && error.code === "invalid_project_key"
          ? "Composio rejected this key. Check the project and try again."
          : "Could not verify or save this key. Nothing changed. Try again.");
      }
      finally { input.disabled = false; }
    });
  };
}

export function connections(bots: Bot[], groups: Group[], activeBotId?: string, configured = true,
                            setup?: { configured: boolean; personal?: boolean }, request?: { toolkit: string; resume(): Promise<void> },
                            activeGroupId?: string) {
  const refresh = () => connections(bots, groups, activeBotId, true, setup, request, activeGroupId);
  if (!configured && !setup?.configured) {
    const dialog = controls("Connected apps", `<div class="sheet-body">${projectSetup(!!setup, false, setup?.personal)}</div>`);
    bindProjectSetup(dialog, refresh, setup);
    return;
  }
  const dialog = controls("Connected apps", '<div class="sheet-body apps-sheet" data-connection-view>'
    + (setup ? `<details><summary>Composio project key</summary>${projectSetup(true, setup.configured, setup.personal)}</details>` : "")
    + '<div data-authorization hidden></div>'
    + (request ? '<div data-return-to-chat hidden></div>' : "")
    + '<section class="apps-browse" data-apps-browse aria-label="App catalog">'
    + '<input type="search" aria-label="Find an app" id="filter-toolkit" autocomplete="off" placeholder="Search apps">'
    + '<div class="apps-categories" data-app-categories role="group" aria-label="Filter apps by category" hidden></div>'
    + '<p role="status" class="muted" data-catalog-status>Loading the app catalog…</p>'
    + '<button type="button" data-catalog-retry hidden>Retry loading apps</button>'
    + '<ul class="apps-grid" data-app-grid></ul>'
    + '</section>'
    + '<section class="settings-section apps-accounts" data-apps-accounts aria-labelledby="connected-accounts-title" hidden>'
    + '<div class="apps-accounts-bar"><button type="button" data-show-catalog aria-label="Back to apps">‹ Back to apps</button></div>'
    + '<h3 id="connected-accounts-title">Connected accounts</h3>'
    + '<div data-accounts><p role="status">Loading connected accounts…</p></div>'
    + '</section>'
    + '</div>');
  bindProjectSetup(dialog, refresh, setup);
  dialog.classList.add("apps-dialog");
  const heading = $(".sheet-heading", dialog);
  const connectedToggle = document.createElement("button");
  connectedToggle.type = "button";
  connectedToggle.className = "apps-connected-toggle";
  connectedToggle.dataset.showAccounts = "";
  heading.insertBefore(connectedToggle, $("[data-close]", heading));
  const view = $("[data-connection-view]", dialog);
  const authorization = $("[data-authorization]", view);
  const accounts = $("[data-accounts]", view);
  const browse = $("[data-apps-browse]", view);
  const accountsView = $("[data-apps-accounts]", view);
  const filter = $<HTMLInputElement>("#filter-toolkit", view);
  if (request) filter.value = request.toolkit;
  const categoryBar = $("[data-app-categories]", view);
  const grid = $("[data-app-grid]", view);
  const catalogStatus = $("[data-catalog-status]", view);
  const retryCatalog = $<HTMLButtonElement>("[data-catalog-retry]", view);
  let pending: ConnectionLink | undefined;
  let deviceTimer: number | undefined;
  dialog.addEventListener("close", () => {
    window.clearInterval(deviceTimer);
    if (deviceTimer !== undefined && pending) {
      void api("/api/connections/link/" + segment(pending.id), undefined, "DELETE").catch(() => {});
    }
  }, { once: true });
  let accountRevision = 0;
  let catalog: CatalogApp[] | undefined;
  let connectedToolkits = new Set<string>();
  let connectedCount: number | undefined;
  let category = "";
  let connecting: string | undefined;
  const isOpen = () => dialog.open && view.isConnected;
  dialog.addEventListener("close", () => {
    if (!dialog.open) { view.remove(); connectedToggle.remove(); dialog.classList.remove("apps-dialog"); }
  }, { once: true });

  function updateConnectedToggle() {
    connectedToggle.textContent = connectedCount === undefined ? "Connected accounts ›" : connectedCount + " connected ›";
    connectedToggle.setAttribute("aria-label", connectedCount === undefined ? "Show connected accounts"
      : "Show connected accounts, " + connectedCount + " connected");
  }
  updateConnectedToggle();

  // Transient feedback belongs to the view it was raised in: switching between the
  // catalog and Connected accounts drops a finished authorization banner and any toast.
  function clearTransientFeedback() {
    if (!authorization.hidden && pending === undefined) {
      authorization.hidden = true;
      authorization.replaceChildren();
    }
    const toast = dialog.querySelector<HTMLElement>("#notice");
    if (toast) toast.hidden = true;
  }

  function showView(next: "browse" | "accounts", focus = true) {
    const accountsShown = next === "accounts";
    if (view.dataset.appsView !== undefined && view.dataset.appsView !== next) clearTransientFeedback();
    browse.hidden = accountsShown;
    accountsView.hidden = !accountsShown;
    connectedToggle.hidden = accountsShown;
    view.dataset.appsView = next;
    if (focus) (accountsShown ? $<HTMLButtonElement>("[data-show-catalog]", view) : connectedToggle).focus();
  }
  connectedToggle.onclick = () => showView("accounts");
  $<HTMLButtonElement>("[data-show-catalog]", view).onclick = () => showView("browse");
  showView("browse", false);

  function renderCategories(items: CatalogApp[]) {
    const labels = [...new Set(items.flatMap(appCategories))].sort((a, b) => a.localeCompare(b));
    if (category && !labels.includes(category)) category = "";
    categoryBar.hidden = labels.length === 0;
    categoryBar.innerHTML = labels.length ? ["", ...labels].map((label) => '<button type="button" class="apps-category"'
      + ' data-app-category="' + h(label) + '" aria-pressed="' + (label === category) + '">' + h(label || "All") + "</button>").join("") : "";
    for (const pill of categoryBar.querySelectorAll<HTMLButtonElement>("[data-app-category]")) pill.onclick = () => {
      category = pill.dataset.appCategory ?? "";
      renderCategories(items);
      applyCatalogFilter();
      categoryBar.querySelector<HTMLButtonElement>('[data-app-category="' + CSS.escape(category) + '"]')?.focus();
    };
  }

  function applyCatalogFilter() {
    if (!catalog) return;
    const query = normalizeAppText(filter.value);
    let visible = 0;
    for (const row of grid.querySelectorAll<HTMLElement>("[data-app]")) {
      const matches = (!query || (row.dataset.appSearch ?? "").includes(query))
        && (!category || (row.dataset.appCategories ?? "").split("\n").includes(category));
      row.hidden = !matches;
      if (matches) visible++;
    }
    const empty = catalog.length === 0 ? "No apps are available." : visible === 0 ? "No matching apps." : "";
    if (empty || catalogStatus.dataset.state === "empty") {
      catalogStatus.textContent = empty;
      catalogStatus.hidden = !empty;
      catalogStatus.dataset.state = empty ? "empty" : "";
    }
  }
  filter.oninput = () => {
    if (catalog && category && filter.value.trim()) {
      category = "";
      renderCategories(catalog);
      categoryBar.scrollLeft = 0;
    }
    clearTransientFeedback();
    applyCatalogFilter();
  };

  function renderCatalog(toolkits: ConnectorToolkit[]) {
    catalog = Array.isArray(toolkits) ? toolkits.filter((item) => item && typeof item.slug === "string") : [];
    renderCategories(catalog);
    grid.innerHTML = catalog.map((item) => {
      const name = appName(item);
      const description = typeof item.description === "string" ? item.description.trim() : "";
      const categories = appCategories(item);
      const connected = connectedToolkits.has(item.slug);
      const key = item.authMode === "key" && item.keyUrl ? URL.parse(item.keyUrl) : null;
      const needsClient = !connected && item.authStatus === "needs-client";
      return '<li class="app-row" data-app="' + h(item.slug) + '" data-app-categories="' + h(categories.join("\n")) + '"'
        + ' data-app-search="' + h(normalizeAppText([name, item.slug, description].join(" "))) + '">'
        + avatar(name, "app") + '<span class="app-copy"><strong class="app-name">' + h(name) + "</strong>"
        + (description ? '<small class="app-description" title="' + h(description) + '">' + h(description) + "</small>" : "")
        + (key?.protocol === "https:" && !key.username && !key.password
          ? `<a href="${h(key.href)}" target="_blank" rel="noopener noreferrer">Get ${h(name)} API key</a>` : "")
        + (needsClient ? '<small>Ask the operator to configure an OAuth client ID.</small>' : "")
        + '</span><button type="button" class="app-connect' + (connected ? " is-connected" : "") + '" data-connect-app="' + h(item.slug) + '"'
        + ' aria-label="' + (connected ? "Manage " : "Connect ") + h(name) + '"'
        + (connecting !== undefined || needsClient ? " disabled" : "") + ">" + (connected ? "✓ Manage" : "Connect") + "</button></li>";
    }).join("");
    for (const button of grid.querySelectorAll<HTMLButtonElement>("[data-connect-app]")) button.onclick = () => void connectApp(button);
    if (catalogStatus.dataset.state !== "empty") { catalogStatus.textContent = ""; catalogStatus.hidden = true; }
    applyCatalogFilter();
  }

  async function connectApp(button: HTMLButtonElement) {
    const slug = button.dataset.connectApp!;
    if (connecting !== undefined) return;
    if (pending && !connectedToolkits.has(slug)) {
      notice("Finish or cancel the pending authorization first.");
      authorization.querySelector<HTMLElement>("a")?.focus();
      return;
    }
    if (connectedToolkits.has(slug)) {
      showView("accounts");
      const matches = accounts.querySelectorAll<HTMLElement>('[data-toolkit="' + CSS.escape(slug) + '"]');
      accounts.prepend(...matches);
      const access = matches.length === 1 && matches[0]?.querySelector("details");
      if (access) {
        if (!matches[0].querySelector("[data-automatic-tools]")) access.open = true;
        access.querySelector("summary")?.focus();
      }
      return;
    }
    // Reserve a window during the click. Only navigate to GitHub's fixed device URL.
    let popup: Window | null = null;
    if (slug === "github_native") {
      popup = window.open("about:blank", "_blank", "popup,width=560,height=680");
      if (popup) {
        popup.opener = null;
        popup.document.title = "GitHub sign-in";
        popup.document.body.textContent = "Starting GitHub sign-in… Your device code will appear in Hyperbot.";
      }
    }
    connecting = slug;
    for (const other of grid.querySelectorAll<HTMLButtonElement>("[data-connect-app]")) other.disabled = true;
    try {
      const link = await api<ConnectionLink>("/api/connections", { toolkit: slug });
      if (!isOpen()) {
        if (slug === "github_native") await api("/api/connections/link/" + segment(link.id), undefined, "DELETE");
        return;
      }
      if (!link.url) {
        // A finished OAuth banner from an earlier app would duplicate this confirmation.
        if (!authorization.hidden && pending === undefined) {
          authorization.hidden = true;
          authorization.replaceChildren();
        }
        notice("App connected.");
        await showAccounts();
        return;
      }
      showAuthorization(link, "pending");
      if (slug === "github_native" && link.deviceCode) {
        const warning = document.createElement("p");
        warning.className = "device-auth-note";
        warning.textContent = "Enter this code on GitHub to authorize access to your repositories, including private ones. Keep this dialog open and don’t share the code.";
        authorization.querySelector("h3")?.after(warning);
        if (popup && !popup.closed && link.url === "https://github.com/login/device") {
          popup.location.replace(link.url);
          popup = null;
        }
        window.clearInterval(deviceTimer);
        deviceTimer = window.setInterval(() => {
          if (!isOpen() || pending !== link) window.clearInterval(deviceTimer);
          else checkOnReturn();
        }, 2000);
      }
      authorization.querySelector<HTMLElement>("a")?.focus();
    } catch (error) {
      if (isOpen()) {
        authorization.hidden = false;
        const app = catalog?.find(item => item.slug === slug);
        authorization.innerHTML = `<p role="alert"><strong>${h(app ? appName(app) : slug)}</strong> · ${h(errorMessage(error))}</p>`;
      }
    } finally {
      popup?.close();
      connecting = undefined;
      if (isOpen() && catalog) renderCatalog(catalog);
    }
  }

  async function showCatalog() {
    catalogStatus.hidden = false;
    catalogStatus.dataset.state = "";
    catalogStatus.textContent = "Loading the app catalog…";
    retryCatalog.hidden = true;
    try {
      const toolkits = await loadConnectorCatalog();
      if (!isOpen()) return;
      renderCatalog(toolkits);
      void updatedConnectorCatalog()?.then((latest) => {
        if (isOpen() && JSON.stringify(latest) !== JSON.stringify(toolkits)) renderCatalog(latest);
      }).catch(() => {});
    } catch (error) {
      if (!isOpen()) return;
      catalogStatus.textContent = error instanceof ChatError && error.code !== "connector_catalog_unavailable"
        ? errorMessage(error) : "Could not load the app catalog.";
      retryCatalog.hidden = false;
    }
  }
  retryCatalog.onclick = () => void showCatalog();

  function checkOnReturn() {
    if (isOpen() && pending) authorization.querySelector<HTMLButtonElement>("#refresh-connections")?.click();
  }
  window.addEventListener("focus", checkOnReturn);
  dialog.addEventListener("close", () => window.removeEventListener("focus", checkOnReturn), { once: true });

  function showAuthorization(link: ConnectionLink, status: ConnectionLinkStatus["status"]) {
    pending = status === "pending" ? link : undefined;
    authorization.innerHTML = authorizationPanel(link, status);
    authorization.hidden = false;
    if (!pending) return;
    const open = $<HTMLAnchorElement>("a", authorization);
    open.onclick = () => {
      open.textContent = "Open again";
      // Opening the device page also puts the one-time code on the clipboard, ready to paste.
      const copy = link.deviceCode ? authorization.querySelector<HTMLButtonElement>('[data-copy-auth="deviceCode"]') : null;
      if (copy && link.deviceCode) void copyText(link.deviceCode).then((result) => {
        if (copy.isConnected) showCopyFeedback(copy, result, "Copy code");
      });
    };
    for (const button of authorization.querySelectorAll<HTMLButtonElement>("[data-copy-auth]")) {
      const label = button.textContent!;
      button.onclick = async () => {
        const result = await copyText(button.dataset.copyAuth === "url" ? link.url : link.deviceCode!);
        showCopyFeedback(button, result, label);
        if (result === "failed") notice("Copy failed. Select the code or use Copy link address on the authorization link.");
      };
    }
    const cancel = $<HTMLButtonElement>("[data-cancel-auth]", authorization);
    cancel.onclick = async () => {
      cancel.disabled = true;
      try {
        await api("/api/connections/link/" + segment(link.id), undefined, "DELETE");
        if (!isOpen() || pending !== link) return;
        window.clearInterval(deviceTimer);
        deviceTimer = undefined;
        pending = undefined;
        authorization.replaceChildren();
        authorization.hidden = true;
        filter.focus();
      } catch (error) { if (isOpen() && pending === link) noticeError(error); }
      finally { cancel.disabled = false; }
    };
    const refresh = authorization.querySelector<HTMLButtonElement>("#refresh-connections");
    if (refresh) refresh.onclick = async () => {
      refresh.disabled = true;
      try {
        const next = await api<ConnectionLinkStatus>("/api/connections/link/" + segment(link.id));
        if (!isOpen() || pending !== link) return;
        if (next.status === "pending" && deviceTimer !== undefined) return;
        window.clearInterval(deviceTimer);
        deviceTimer = undefined;
        if (next.status === "active") showView("accounts");
        showAuthorization(link, next.status);
        if (next.status === "active") await showAccounts(next.connectionId);
      } catch (error) { if (isOpen()) noticeError(error); }
      finally { refresh.disabled = false; }
    };
  }

  function showResume() {
    if (!request) return;
    const prompt = $("[data-return-to-chat]", view);
    prompt.hidden = !connectedToolkits.has(request.toolkit);
    if (prompt.hidden || prompt.childElementCount) return;
    const name = catalog?.find(app => app.slug === request.toolkit);
    if (!pending) authorization.hidden = true;
    prompt.className = "desktop-bar";
    prompt.innerHTML = `<strong>${h(name ? appName(name) : request.toolkit)} is connected</strong>
      <button type="button" class="primary">Continue chat</button>`;
    const resume = $<HTMLButtonElement>("button", prompt);
    resume.onclick = async () => {
      resume.disabled = true;
      try {
        await request.resume();
        if (isOpen()) dialog.close();
      } catch (error) {
        if (isOpen()) noticeError(error);
        resume.disabled = false;
      }
    };
  }

  async function showAccounts(newAccountId?: string) {
    const revision = ++accountRevision;
    let list: AppConnection[];
    try { list = await api<AppConnection[]>("/api/connections"); }
    catch {
      if (!isOpen() || accountRevision !== revision) return;
      accounts.innerHTML = '<p role="status">Could not load connected accounts.</p><button type="button">Retry loading accounts</button>';
      $("button", accounts).onclick = () => void showAccounts(newAccountId);
      return;
    }
    if (!isOpen() || accountRevision !== revision) return;
    const active = list.filter(({ status }) => status === "active");
    const newest = active.findIndex(account => account.id === newAccountId);
    if (newest > 0) active.unshift(...active.splice(newest, 1));
    const unconfirmed = list.filter(({ status, remoteRevocation }) => status === "revoked" && remoteRevocation === "pending");
    connectedToolkits = new Set(active.map(({ toolkit }) => toolkit));
    connectedCount = active.length;
    showResume();
    updateConnectedToggle();
    if (catalog) renderCatalog(catalog);
    accounts.innerHTML = (active.length ? active.map((account) => '<section class="settings-section" data-account="' + h(account.id) + '" data-toolkit="' + h(account.toolkit) + '">'
      + '<div class="desktop-bar"><h3>' + h(appName(catalog?.find(item => item.slug === account.toolkit) ?? { slug: account.toolkit })) + '</h3>'
      + '<button type="button" data-disconnect="' + h(account.id) + '">Disconnect account</button></div>'
      + '<p class="muted step-source">' + h(account.accountLabel ?? "Account #" + account.id.slice(0, 8)) + '</p>'
      + (account.automaticTools ? '<p class="muted" data-automatic-tools>'
        + (account.toolkit.startsWith("github_native_")
          ? "Read-only access in your own Bots’ private chats. Ask your Bot to check repository metadata or read a file. Disconnecting leaves the GitHub credential intact."
          : "All tools follow your restrictions in private chats with your own Bots. Verified reads run directly. Writes, deletions and unclassified actions need approval.")
        + (["github", "github_native"].includes(account.toolkit) ? " Ask your Bot to list your repositories." : "")
        + (bots.some(bot => bot.harnessId) ? " Local agents need Connected apps and MCP tools enabled in Bot settings → Tools." : "")
        + " Group chats and automations need separate access.</p>" : "")
      + (bots.length ? '<details><summary>' + (account.automaticTools ? "Manage group access and restrictions" : "Grant Bot tool access")
        + '</summary><form data-grant="' + h(account.id) + '">'
        + '<div class="form-row"><label>Bot<select name="botId" required>' + choiceOptions(bots) + '</select></label>'
        + '<label>Scope<select name="groupId">' + choiceOptions(groups, '<option value="">Private</option>') + '</select></label></div>'
        + '<p role="status" class="muted" data-tool-status>Loading available tools…</p>'
        + '<button type="button" data-tool-retry hidden>Retry loading tools</button>'
        + '<div data-presets hidden></div><details hidden><summary>Advanced</summary>'
        + '<label>Find a tool<input type="search" data-filter-tool autocomplete="off" placeholder="Search by action or ID"></label>'
        + '<small role="status" data-tool-results></small>'
        + '<label>Tools<select name="tool" required disabled></select></label><small data-tool-id></small>'
        + '<label>Fixed arguments (JSON, optional)<input name="args" placeholder=\'{"owner":"team","repo":"example"}\'></label>'
        + '<button type="submit" disabled>Authorize</button></details></form></details>' : "")
      + '<details data-manual hidden><summary>Manual permissions</summary>'
      + (account.automaticTools ? '<small>Revoking a private permission also turns off automatic access to that action for this Bot.</small>' : "")
      + '<ul class="settings-list" data-grants></ul></details></section>').join("")
      : '<p class="panel-empty">No connected accounts yet.</p>')
      + (unconfirmed.length ? '<section class="settings-section"><h3>Pending remote revocations</h3>'
        + '<ul class="settings-list">' + unconfirmed.map((account) => '<li><strong>' + h(account.toolkit) + '</strong>'
          + '<button type="button" data-disconnect="' + h(account.id) + '">Retry remote revocation</button></li>').join("") + "</ul></section>" : "");
    for (const section of accounts.querySelectorAll<HTMLElement>("[data-account]")) {
      const id = section.dataset.account!;
      const path = "/api/connections/" + segment(id);
      const account = active.find(item => item.id === id)!;
      const toolkit = account.toolkit;
      const manual = $<HTMLDetailsElement>("[data-manual]", section);
      const grants = $("[data-grants]", section);
      let latest: ConnectionGrant[] | undefined;
      let updateCards: (() => void) | undefined;
      let revision = 0;
      async function showGrants() {
        const request = ++revision;
        try {
          const items = await api<ConnectionGrant[]>(path + "/grants");
          if (request !== revision || !isOpen() || !section.isConnected) return;
          manual.hidden = items.length === 0;
          $("summary", manual).textContent = "Manual permissions (" + items.length + ")";
          latest = items;
          updateCards?.();
          grants.innerHTML = items.map((grant) => '<li><span><strong>' + h(connectorActionName(toolkit, grant.tool)) + '</strong>'
            + '<small>' + h(grant.tool) + '</small>'
            + '<small>' + h(bots.find(({ id }) => id === grant.botId)?.name ?? "Bot") + (grant.groupId
              ? " · " + h(groups.find(({ id }) => id === grant.groupId)?.name ?? "Group chat") : " · Private")
            + (Object.keys(grant.fixedArguments).length ? " · Restricted" : "") + '</small></span>'
            + '<button type="button" data-revoke="' + h(grant.id) + '">Revoke tool</button></li>').join("");
          for (const button of grants.querySelectorAll<HTMLButtonElement>("[data-revoke]")) button.onclick = async () => {
            button.disabled = true;
            try { await api(path + "/grants/" + segment(button.dataset.revoke!), undefined, "DELETE"); await showGrants(); }
            catch (error) { if (isOpen()) noticeError(error); }
            finally { button.disabled = false; }
          };
        } catch {
          if (request !== revision || !isOpen() || !section.isConnected) return;
          manual.hidden = false;
          manual.open = true;
          latest = undefined;
          updateCards?.();
          grants.innerHTML = '<li><span>Could not load tool grants.</span><button type="button">Retry</button></li>';
          $("button", grants).onclick = () => void showGrants();
        }
      }
      void showGrants();
      const grant = section.querySelector<HTMLFormElement>("form[data-grant]");
      if (!grant) continue;
      if (activeBotId && bots.some(bot => bot.id === activeBotId)) $<HTMLSelectElement>('[name="botId"]', grant).value = activeBotId;
      const scope = $<HTMLSelectElement>('[name="groupId"]', grant);
      if (activeGroupId && groups.some(group => group.id === activeGroupId)) scope.value = activeGroupId;
      const details = $<HTMLDetailsElement>("details", section);
      const tools = $<HTMLSelectElement>('select[name="tool"]', grant);
      const toolStatus = $("[data-tool-status]", grant);
      const retryTools = $<HTMLButtonElement>("[data-tool-retry]", grant);
      let requested = false;
      async function showTools() {
        requested = true;
        toolStatus.textContent = "Loading available tools…";
        retryTools.hidden = true;
        try {
          const slugs = await api<string[]>(path + "/tools");
          if (!isOpen() || !section.isConnected) return;
          tools.innerHTML = slugs.map((slug) => '<option value="' + h(slug) + '">' + h(connectorActionName(toolkit, slug)) + "</option>").join("");
          toolStatus.hidden = true;
          filterConnectorOptions(grant!, tools);
          const advanced = $<HTMLDetailsElement>("details", grant!);
          const renderAccess = () => {
            updateCards = offerGrants(grant!, path, account, slugs, showGrants, () => latest);
            advanced.open = $("[data-presets]", grant!).hidden;
          };
          scope.onchange = renderAccess;
          renderAccess();
          advanced.hidden = false;
          advanced.ontoggle = () => {
            if (advanced.open && isOpen() && details.open) advanced.scrollIntoView({ block: "nearest" });
          };
        } catch {
          if (!isOpen() || !section.isConnected) return;
          toolStatus.textContent = "Could not load available tools.";
          retryTools.hidden = false;
        }
      }
      details.ontoggle = () => { if (details.open && !requested) void showTools(); };
      if (newAccountId === id && !section.querySelector("[data-automatic-tools]")) details.open = true;
      retryTools.onclick = () => void showTools();
      grant.onsubmit = (event) => {
        event.preventDefault();
        void submitted(grant, async () => {
          const value = formValues(grant);
          const raw = value("args");
          let fixedArguments: unknown;
          try { fixedArguments = raw ? JSON.parse(raw) : undefined; }
          catch { throw new ChatError(400, "invalid_fixed_arguments"); }
          if (fixedArguments !== undefined && (!fixedArguments || typeof fixedArguments !== "object" || Array.isArray(fixedArguments)
            || Object.values(fixedArguments).some((item) => typeof item !== "string"))) {
            throw new ChatError(400, "invalid_fixed_arguments");
          }
          await api(path + "/grants", { botId: value("botId"), tool: value("tool"),
            groupId: value("groupId") || undefined, fixedArguments });
          await showGrants();
        });
      };
    }
    for (const button of accounts.querySelectorAll<HTMLButtonElement>("[data-disconnect]")) button.onclick = async () => {
      button.disabled = true;
      try {
        const nativeGitHub = button.closest<HTMLElement>("[data-toolkit]")?.dataset.toolkit?.startsWith("github_native");
        let unconfirmed = false;
        try { await api("/api/connections/" + segment(button.dataset.disconnect!), undefined, "DELETE"); }
        catch (error) {
          if (!(error instanceof ChatError) || error.code !== "connection_revoked_locally") throw error;
          unconfirmed = true;
        }
        if (!isOpen()) return;
        await showAccounts();
        if (isOpen()) notice(unconfirmed ? "Local access was revoked. Check Composio to confirm the remote account was disconnected."
          : nativeGitHub ? "Disconnected from Hyperbot. The GitHub credential remains active."
          : "Account disconnected. Remote revocation confirmed.");
      } catch (error) { if (isOpen()) noticeError(error); }
      finally { button.disabled = false; }
    };
  }

  void showAccounts();
  void showCatalog();
}
