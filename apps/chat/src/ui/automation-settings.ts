import type { AppConnection, AutomationDelivery, AutomationDestination, AutomationDestinations, AutomationLatestResult, Bot, ConnectorToolkit, ConnectorTrigger, ConnectorTriggerSpec, Conversation,
  Group, GroupMember, ResultDelivery, RunFailureStage, RunState, Schedule, ScheduleCadence, ScheduleEdit, ScheduleOccurrence, ScheduleSpec, WebhookAuthentication, WebhookCreation,
  WebhookRule, WebhookSpec } from "@hyperbot/contracts";
import { failure, failureStageName } from "@hyperbot/local-app/actions";
import { $, api, ChatError, choiceOptions, controls, formValues, h, labels, notice, noticeError, privateConversationLabel, segment, submitted } from "@hyperbot/local-app/view";

import { bindPanelTabs, panelTabBar } from "./panel-tabs.js";

type WebhookDialogReceipt = { id: string; authentication?: WebhookAuthentication } &
  ({ secret: string; rotated?: true } | { replayed: true; enabled: boolean });
const scheduleChatPrompt = "Help me set up a scheduled task. Ask me what should run, when, how often, and where to deliver the results.";

function scheduleCheck({ id, check }: Schedule) {
  if (!check || (!check.available.length && !check.configured)) return "";
  const { available, configured } = check;
  const missing = configured?.reads.filter(name => !available.includes(name)) ?? [];
  return `<details class="panel-disclosure"><summary>Silent check${configured
    ? ` · ${configured.checks} checks · ${configured.wakes} wakes` : ""}</summary>
    <form data-check-id="${h(id)}">
      ${configured?.summary ? `<p>${configured.summary === "error_limit"
        ? "Paused after three failed checks. Review the sources before resuming." : h(configured.summary)}</p>` : ""}
      ${missing.length ? `<p>Unavailable sources · ${h(missing.join(", "))}</p>` : ""}
      <fieldset><legend>Check before running</legend>
      ${available.map(name => `<label class="inline-form"><input type="checkbox" name="read" value="${h(name)}"
        ${configured?.reads.includes(name) ? "checked" : ""}>${h(name)}</label>`).join("")}</fieldset>
      <p class="muted">Test without saving or sending a message. Clear all sources to run the original prompt every time.</p>
      <button type="button" data-test-check>Test check</button><output role="status"></output>
      <label class="inline-form"><input type="checkbox" name="approved" required>I approve these schedule changes</label>
      <button type="submit">Save check</button>
    </form></details>`;
}

type AutomationActions = {
  createConnectorTrigger(spec: ConnectorTriggerSpec, reload: () => Promise<void>): Promise<void>;
  createSchedule(spec: ScheduleSpec, reload: () => Promise<void>): Promise<void>;
  updateSchedule(id: string, edit: ScheduleEdit, reload: () => Promise<void>): Promise<void>;
  deleteSchedule(id: string, reload: () => Promise<void>): Promise<void>;
  setupScheduleInChat(botId: string, prompt: string): Promise<void>;
  runSchedule(id: string): Promise<ScheduleOccurrence>;
  createWebhook(spec: WebhookSpec, reveal: (result: WebhookCreation) => Promise<void>): Promise<void>;
};

function webhookReceipt(issued: WebhookDialogReceipt) {
  const replayed = "replayed" in issued;
  const heading = replayed ? "Recovered Webhook" : issued.rotated ? "Webhook secret rotated" : "Webhook created";
  return `<section class="action-card"><h3 tabindex="-1">${heading}</h3>
    <label>Trigger path<input value="/v1/hooks/${h(issued.id)}" readonly></label>
    ${replayed ? `<p>${issued.enabled ? "Rotate the secret if you did not receive the original credentials. The old secret will stop working." : "This rule is disabled."}</p>` : `
    <label>${issued.authentication === "bearer" ? "Access token" : "Signing secret"} (shown once)<input value="${h(issued.secret)}" readonly></label>
    ${issued.authentication === "bearer" ? "<p>Send the token as an Authorization bearer credential and set X-Hyperbot-Event-Id.</p>" : ""}`}
    <div data-rule-list-error hidden><p role="status">${replayed ? "Rule recovered. The rules list is temporarily unavailable." : "Credentials issued. The rules list is temporarily unavailable."}</p>
      <button type="button" data-refresh-rules>Refresh automations</button></div></section>`;
}

export async function automations(bots: Bot[], groups: Group[], features: readonly string[],
                                  actions: AutomationActions, issued?: WebhookDialogReceipt,
                                  previousView?: HTMLElement, selectedBotId?: string): Promise<void> {
  const schedulesEnabled = features.includes("schedules");
  const webhooksEnabled = features.includes("webhooks");
  const bearerEnabled = features.includes("webhook-bearer");
  const connectorsEnabled = features.includes("connector-triggers");
  const authorizedDestinations = features.includes("automation-destination-options");
  const [schedules, hooks, triggers, accounts, toolkits] = await Promise.all([
    schedulesEnabled ? api<Schedule[]>("/api/schedules") : [],
    webhooksEnabled ? api<WebhookRule[]>("/api/webhooks") : [],
    connectorsEnabled ? api<ConnectorTrigger[]>("/api/connector-triggers") : [],
    connectorsEnabled || (schedulesEnabled && features.includes("app-connections")) ? api<AppConnection[]>("/api/connections") : [],
    connectorsEnabled ? api<ConnectorToolkit[]>("/api/connectors") : [],
  ]);
  if (previousView && (!previousView.isConnected || !previousView.closest("dialog")?.open)) return;
  const readable = accounts.filter(a => a.status === "active" && a.automaticTools).map(a => a.toolkit);
  function appPicker(selected: string[] = []) {
    const apps = [...new Set([...selected, ...readable])];
    if (!apps.length) return "";
    return `<fieldset data-read-apps hidden><legend>Connected apps</legend>
      <small>Allow verified reads on every run. Writes need separate approval.</small>
      ${apps.map(slug => `<label class="inline-form"><input type="checkbox" name="readApps" value="${h(slug)}"
        ${selected.includes(slug) ? "checked" : ""}>${h(slug)}${readable.includes(slug) ? "" : " (unavailable)"}</label>`).join("")}
    </fieldset>`;
  }
  function appSelection(form: HTMLFormElement, previous?: string[]) {
    const selected = formValues(form)("destination").startsWith("private:")
      ? [...form.querySelectorAll<HTMLInputElement>('[name="readApps"]:checked')].map(input => input.value) : [];
    return selected.length || previous?.length ? { readApps: selected } : {};
  }
  const triggerChoices = (toolkit: string) => toolkits.find(({ slug }) => slug === toolkit)?.triggers ?? [];
  const triggerAccounts = accounts.filter(({ status, toolkit }) => status === "active" && triggerChoices(toolkit).length > 0);
  const botOptions = choiceOptions(bots, '<option value="">Select a Bot</option>');
  const defaultBotId = bots.find(({ id }) => id === selectedBotId)?.id ?? (bots.length === 1 ? bots[0].id : "");
  const chatSetupBotId = defaultBotId || bots[0]?.id || "";
  const cadenceLabel = (cadence: ScheduleCadence) => ({ once: "Once", daily: "Daily", weekdays: "Weekdays", weekly: "Weekly" })[cadence];
  const destinationOptions = (conversations: Conversation[] = [], eligibleGroups: Group[] = authorizedDestinations ? [] : groups) => choiceOptions([
    ...conversations.map(({ id, preview }) => ({ id: `private:${id}`, name: privateConversationLabel(id, preview) })),
    ...eligibleGroups.map(({ id, name }) => ({ id: `group:${id}`, name })),
  ], '<option value="">Store task output only</option>');
  const botName = (id: string) => bots.find((bot) => bot.id === id)?.name ?? "Bot";
  type Rule = Schedule | WebhookRule | ConnectorTrigger;
  const destination = ({ groupId, conversationId, handoffBotId, conversationPreview }: Rule) => {
    const channel = conversationId ? privateConversationLabel(conversationId, conversationPreview)
      : groupId ? groups.find(({ id }) => id === groupId)?.name ?? "Group chat" : "Task output";
    return handoffBotId ? `${channel} · Handoff Bot ${botName(handoffBotId)}` : channel;
  };
  const privateLink = ({ botId, conversationId, conversationPreview }: Rule) => conversationId && conversationPreview !== undefined
    ? `<button type="button" data-cmd="open-private-conversation" data-id="${h(botId)}"
        data-conversation="${h(conversationId)}">Open destination chat</button>` : "";
  const emptyHandoff = '<option value="">No handoff</option>';
  const common = `<label>Name<input name="name" required maxlength="100" placeholder="Weekly report"></label>
    <div class="form-row"><label>Run Bot<select name="botId" required>${botOptions}</select></label>
    <label>Deliver to<select name="destination">${destinationOptions()}</select></label></div>
    ${features.includes("bot-handoff") ? `<label data-handoff hidden>Handoff Bot<select name="handoffBotId">${emptyHandoff}</select></label>` : ""}
    <label>Task instructions<textarea name="instruction" rows="3" required maxlength="4000" placeholder="What should the Bot do?"></textarea></label>`;
  const payload = '<label>Allowed payload fields, comma-separated<input name="payload" placeholder="event, title, url"></label>';
  const dialog = controls("Automations", `<div class="sheet-body" data-automation-view>
    ${panelTabBar("Automation types", [
      ...(schedulesEnabled ? [{ id: "schedule-panel", label: "Schedules" }] : []),
      ...(webhooksEnabled ? [{ id: "webhook-panel", label: "Webhooks" }] : []),
      ...(connectorsEnabled ? [{ id: "app-events-panel", label: "App events" }] : []),
    ])}
    <div data-webhook-receipt ${issued ? "" : "hidden"}>${issued ? webhookReceipt(issued) : ""}</div>
    ${schedulesEnabled ? `<section class="settings-section panel-section" id="schedule-panel">${!webhooksEnabled && !connectorsEnabled ? "<h3>Schedules</h3>" : ""}
    ${bots.length ? `<div class="schedule-chat-setup" data-schedule-chat-setup>
      <p class="muted">Tell a Bot what to run and when. You approve the schedule before it starts.</p>
      <div class="schedule-chat-setup-controls">
        ${bots.length > 1 ? `<select name="chatSetupBotId" aria-label="Bot for chat setup">${choiceOptions(bots)}</select>` : ""}
        <button type="button" class="primary" data-setup-schedule-in-chat>Set up in chat</button>
      </div>
    </div>` : ""}
    ${schedules.length ? `<ul class="settings-list panel-list">${schedules.map((schedule) => `<li class="stacked" data-schedule-row="${h(schedule.id)}"><strong>${h(schedule.name)}</strong>
      <small>${h(botName(schedule.botId))} · ${h(destination(schedule))} · ${h(cadenceLabel(schedule.cadence))}</small>
      <small data-next-run>Next run · ${schedule.enabled ? h(localSchedule(schedule)) : "Paused"}</small>
      ${latestSummary(schedule.latestResult)}
      ${schedule.readApps?.length ? `<small>Verified reads · ${h(schedule.readApps.join(", "))}</small>` : ""}
      ${scheduleCheck(schedule)}
      <div class="actions"><button type="button" data-schedule="${h(schedule.id)}" data-mode="toggle" data-enabled="${schedule.enabled}">
        ${schedule.enabled ? "Pause" : "Resume"}</button><button type="button" data-schedule="${h(schedule.id)}" data-mode="run">Run now</button>
        <button type="button" data-schedule="${h(schedule.id)}" data-mode="edit">Edit</button>
        <button type="button" data-schedule="${h(schedule.id)}" data-mode="delete">Delete</button>
        <button type="button" data-schedule="${h(schedule.id)}" data-mode="history">Run history</button>${privateLink(schedule)}</div>
      <div class="schedule-editor" data-schedule-editor hidden></div>
      <div class="schedule-delete-confirm" data-schedule-delete-confirm hidden></div>
      <div class="history" hidden></div></li>`).join("")}</ul>` : '<p class="panel-empty">No schedules yet.</p>'}
    ${bots.length ? `<details class="panel-disclosure"><summary>New schedule</summary><form id="new-schedule">${common}${appPicker()}
      <div class="form-row"><label>Start time<input name="startAtLocal" type="datetime-local" required></label>
      <label>Time zone<input name="timeZone" required value="${h(Intl.DateTimeFormat().resolvedOptions().timeZone)}"></label></div>
      <label>Repeat<select name="cadence"><option value="once">Once</option><option value="daily">Daily</option><option value="weekdays">Weekdays</option>
        <option value="weekly">Weekly</option></select></label><div class="panel-actions"><button type="submit" class="primary">Create schedule</button></div></form></details>` : ""}</section>` : ""}
    ${webhooksEnabled ? `<section class="settings-section panel-section" id="webhook-panel"><h3>Webhook</h3>${hooks.length ? `<ul class="settings-list panel-list">${hooks.map((hook) => `<li class="stacked">
      <strong>${h(hook.name)}</strong><small>${h(botName(hook.botId))} · ${h(destination(hook))} · ${hook.authentication === "bearer" ? "Bearer" : "HMAC"} · ${hook.enabled ? "Enabled" : "Disabled"}</small>
      <code>/v1/hooks/${h(hook.id)}</code>${latestSummary(hook.latestResult)}<div class="actions">
        <button type="button" data-event-history="webhooks" data-id="${h(hook.id)}">Run history</button>${privateLink(hook)}
        ${hook.enabled ? `<button type="button" data-disable-event="webhooks" data-id="${h(hook.id)}">Disable</button>` : ""}</div>
      ${hook.enabled ? `<details><summary>${hook.authentication === "bearer" ? "Rotate access token" : "Rotate signing secret"}</summary>
        <p>${hook.authentication === "bearer" ? "After rotation, send the new token in the Authorization header." : "Sign requests with the new secret after rotation."}</p>
        <button type="button" data-rotate-hook="${h(hook.id)}">Rotate and revoke old secret</button></details>` : ""}
      <div class="history" hidden></div></li>`).join("")}</ul>`
      : '<p class="panel-empty">No webhooks yet.</p>'}
      ${bots.length ? `<details class="panel-disclosure"><summary>New Webhook</summary><form id="new-hook">${common}${payload}
        ${bearerEnabled ? `<label>Authentication<select name="authentication"><option value="bearer">Bearer token</option>
          <option value="hmac-sha256">HMAC-SHA256 signature</option></select></label>` : ""}
        <div class="panel-actions"><button type="submit" class="primary">Create Webhook</button></div></form></details>` : ""}</section>` : ""}
    ${connectorsEnabled ? `<section class="settings-section panel-section" id="app-events-panel"><h3>Composio app events</h3>
      ${triggers.length ? `<ul class="settings-list panel-list">${triggers.map((trigger) => `<li class="stacked"><strong>${h(trigger.name)}</strong>
        <small>${h(botName(trigger.botId))} · ${h(destination(trigger))} · ${trigger.enabled ? "Enabled" : "Disabled"}</small><code>${h(trigger.trigger)}</code>
        ${latestSummary(trigger.latestResult)}
        <div class="actions"><button type="button" data-event-history="connector-triggers" data-id="${h(trigger.id)}">Run history</button>${privateLink(trigger)}
          ${trigger.enabled || trigger.remoteDisable === "pending" ? `<button type="button" data-disable-event="connector-triggers"
            data-id="${h(trigger.id)}">${trigger.enabled ? "Disable" : "Retry remote disable"}</button>` : ""}</div>
        ${trigger.remoteDisable === "pending" ? '<small>Disabled locally. Waiting for Composio confirmation.</small>' : ""}
        <div class="history" hidden></div></li>`).join("")}</ul>` : '<p class="panel-empty">No app event rules yet.</p>'}
      ${triggerAccounts.length && bots.length ? `<details class="panel-disclosure"><summary>Subscribe to app events</summary><form id="new-trigger">
        <label>Connected account<select name="connectionId" required>${choiceOptions(triggerAccounts.map(({ id, toolkit }) => ({
          id, name: `${toolkit} · ${id.slice(0, 8)}`,
        })), '<option value="">Select an account</option>')}</select></label>
        <label>Event type<select name="trigger" required><option value="">Select an event type</option></select></label>
        <label>Event configuration (JSON)<textarea name="triggerConfig" rows="2" placeholder='{"owner":"team","repo":"example"}'></textarea></label>
        ${common}${payload}<div class="panel-actions"><button type="submit" class="primary">Subscribe</button></div></form></details>` : ""}
      ${!triggerAccounts.length ? '<p class="muted">Connect an account that supports event subscriptions in Connected apps to create a rule.</p>' : ""}</section>` : ""}
    </div>`);

  const view = $("[data-automation-view]", dialog);
  bindPanelTabs(view, issued ? "webhook-panel" : previousView?.dataset.activePanel);
  for (const editor of view.querySelectorAll<HTMLDetailsElement>("section > .panel-disclosure")) {
    editor.ontoggle = () => {
      if (editor.open) editor.scrollIntoView({ block: "start" });
    };
  }
  const receipt = $("[data-webhook-receipt]", view);
  const active = () => dialog.open && view.isConnected;
  const reload = (webhook?: WebhookDialogReceipt) => automations(bots, groups, features, actions, webhook, view, selectedBotId);
  dialog.onclose = () => {
    if (dialog.open) return;
    receipt.replaceChildren();
    dialog.onclose = null;
  };
  if (issued) $("h3", receipt).focus();

  async function revealWebhook(webhook: WebhookDialogReceipt) {
    if (!active()) return;
    receipt.innerHTML = webhookReceipt(webhook);
    receipt.hidden = false;
    $("h3", receipt).focus();
    const warning = $("[data-rule-list-error]", receipt);
    const refresh = $<HTMLButtonElement>("[data-refresh-rules]", warning);
    const retry = async () => {
      refresh.disabled = true;
      try { await reload(webhook); }
      catch { if (active() && warning.isConnected) warning.hidden = false; }
      finally { refresh.disabled = false; }
    };
    refresh.onclick = () => void retry();
    await retry();
  }

  function bindDestinations(form: HTMLFormElement | null, initial?: { destination?: string; handoffBotId?: string }) {
    if (!form) return;
    const bot = $<HTMLSelectElement | HTMLInputElement>('[name="botId"]', form);
    if (!initial && defaultBotId) bot.value = defaultBotId;
    const target = $<HTMLSelectElement>('select[name="destination"]', form);
    const handoffField = form.querySelector<HTMLElement>("[data-handoff]");
    const submit = $<HTMLButtonElement>('button[type="submit"]', form);
    let revision = 0;
    let handoffRevision = 0;
    let destinations: AutomationDestinations | undefined;
    if (authorizedDestinations) target.disabled = true;
    async function refreshHandoff(preferredHandoff?: string) {
      const picker = form?.querySelector<HTMLElement>("[data-read-apps]");
      if (picker) picker.hidden = !target.value.startsWith("private:");
      if (!handoffField) return;
      const current = ++handoffRevision;
      const selection = $<HTMLSelectElement>("select", handoffField);
      const previous = preferredHandoff ?? selection.value;
      const value = target.value;
      selection.innerHTML = emptyHandoff;
      handoffField.hidden = true;
      if (!bot.value || !value.startsWith("group:")) return;
      try {
        const groupId = value.slice("group:".length);
        const candidates = authorizedDestinations ? destinations?.groups.find(({ id }) => id === groupId)?.handoffBots ?? []
          : (await api<GroupMember[]>(`/api/groups/${segment(groupId)}/members`)).filter(({ kind, id }) => kind === "bot" && id !== bot.value);
        if (current !== handoffRevision || !form?.isConnected) return;
        if (!candidates.length) return;
        selection.innerHTML = choiceOptions(candidates, emptyHandoff);
        if (candidates.some(({ id }) => id === previous)) selection.value = previous;
        handoffField.hidden = false;
      } catch (error) {
        if (current === handoffRevision && form?.isConnected) noticeError(error);
      }
    }
    async function refreshDestinations(preferred?: { destination?: string; handoffBotId?: string }) {
      const current = ++revision;
      const desired = preferred?.destination ?? (target.value.startsWith("group:") ? target.value : "");
      if (authorizedDestinations) {
        destinations = undefined;
        target.innerHTML = bot.value ? '<option value="">Loading destinations…</option>' : destinationOptions();
        target.disabled = true;
        submit.disabled = !!bot.value;
        void refreshHandoff();
        if (!bot.value) return;
        try {
          const options = await api<AutomationDestinations>(`/api/bots/${segment(bot.value)}/automation-destinations`);
          if (current !== revision || !form?.isConnected) return;
          destinations = options;
          target.innerHTML = destinationOptions(options.conversations, options.groups);
          if (desired && Array.from(target.options).some(({ value }) => value === desired)) target.value = desired;
          target.disabled = false;
          void refreshHandoff(preferred?.handoffBotId);
        } catch (error) {
          if (current !== revision || !form?.isConnected) return;
          target.innerHTML = destinationOptions();
          target.disabled = false;
          noticeError(error);
        } finally {
          if (current === revision && form?.isConnected) submit.disabled = false;
        }
        return;
      }
      target.innerHTML = destinationOptions();
      if (desired && Array.from(target.options).some(({ value }) => value === desired)) target.value = desired;
      void refreshHandoff(preferred?.handoffBotId);
      if (!bot.value || !features.includes("automation-private-destination")) return;
      try {
        const conversations = await api<Conversation[]>(`/api/bots/${segment(bot.value)}/conversations`);
        if (current !== revision || !form?.isConnected) return;
        const previous = preferred?.destination ?? target.value;
        target.innerHTML = destinationOptions(conversations);
        if (previous && Array.from(target.options).some(({ value }) => value === previous)) target.value = previous;
        void refreshHandoff(preferred?.handoffBotId);
      } catch (error) {
        if (current === revision && form?.isConnected) noticeError(error);
      }
    }
    target.onchange = () => void refreshHandoff();
    if (bot instanceof HTMLSelectElement) {
      bot.onchange = () => void refreshDestinations();
    }
    if (bot.value) void refreshDestinations(initial);
    const disclosure = form.closest("details");
    if (disclosure) {
      disclosure.addEventListener("toggle", () => {
        if (disclosure.open && bot.value && !destinations && authorizedDestinations) {
          void refreshDestinations(initial);
        }
      });
    }
  }

  function deliveryTarget(value: ReturnType<typeof formValues>): AutomationDestination {
    const dest = value("destination");
    if (dest.startsWith("private:")) return { conversationId: dest.slice("private:".length) };
    if (dest.startsWith("group:")) return { groupId: dest.slice("group:".length), handoffBotId: value("handoffBotId") || undefined };
    return {};
  }

  const inputFields = (value: ReturnType<typeof formValues>) => ({
    name: value("name"), botId: value("botId"), ...deliveryTarget(value), instruction: value("instruction"),
  });
  const payloadFields = (input: string) => input.split(/[,\uff0c]/).map((field) => field.trim()).filter(Boolean);
  const chatSetup = dialog.querySelector<HTMLElement>("[data-schedule-chat-setup]");
  if (chatSetup) {
    const botPicker = chatSetup.querySelector<HTMLSelectElement>('select[name="chatSetupBotId"]');
    if (botPicker && chatSetupBotId) botPicker.value = chatSetupBotId;
    const setupButton = $<HTMLButtonElement>("[data-setup-schedule-in-chat]", chatSetup);
    setupButton.onclick = async () => {
      const targetBotId = botPicker?.value || chatSetupBotId;
      if (!targetBotId) return;
      setupButton.disabled = true;
      try {
        dialog.close();
        await actions.setupScheduleInChat(targetBotId, scheduleChatPrompt);
      } catch (error) { noticeError(error); }
      finally { setupButton.disabled = false; }
    };
  }
  for (const form of dialog.querySelectorAll<HTMLFormElement>("form[data-check-id]")) {
    const path = "/api/schedules/" + segment(form.dataset.checkId!) + "/check";
    const preview = $<HTMLButtonElement>("[data-test-check]", form);
    const approved = $<HTMLInputElement>('input[name="approved"]', form);
    const result = $("output", form);
    const reads = () => new FormData(form).getAll("read").map(String);
    function changed() {
      approved.checked = false;
      result.textContent = "";
      preview.disabled = !reads().length;
    }
    changed();
    for (const box of form.querySelectorAll<HTMLInputElement>('[name="read"]')) box.onchange = changed;
    preview.onclick = async () => {
      const selected = reads();
      preview.disabled = true;
      try {
        const test = await api<{ wake: boolean; summary: string }>(path + "/test", { reads: selected });
        if (selected.join() === reads().join()) result.textContent = (test.wake ? "Would run" : "Would stay silent") + " · " + test.summary;
      } catch (error) { noticeError(error); }
      finally { preview.disabled = !reads().length; }
    };
    form.onsubmit = event => {
      event.preventDefault();
      if (!approved.checked) return;
      void submitted(form, async () => {
        const selected = reads();
        await api(path, { reads: selected.length ? selected : null, approved: true }, "PUT");
        if (active()) await reload();
      });
    };
  }
  const scheduleForm = dialog.querySelector<HTMLFormElement>("#new-schedule");
  bindDestinations(scheduleForm);
  let zoneReady = Promise.resolve();
  if (scheduleForm) {
    const bot = $<HTMLSelectElement>('[name="botId"]', scheduleForm);
    const zone = $<HTMLInputElement>('[name="timeZone"]', scheduleForm);
    const target = $<HTMLSelectElement>('[name="destination"]', scheduleForm);
    const fallback = zone.defaultValue;
    let pending = 0;
    let edited = false;
    async function inherit() {
      const version = ++pending;
      if (edited) return;
      zone.value = fallback;
      if (!bot.value || target.value.startsWith("group:")) return;
      try {
        const saved = await api<{ timeZone: string | null }>(`/api/bots/${segment(bot.value)}/time-zone`);
        if (version === pending && saved.timeZone && !edited) zone.value = saved.timeZone;
      } catch (error) {
        if (version === pending && !(error instanceof ChatError && error.status === 404)) noticeError(error);
      }
    }
    zone.oninput = () => { edited = true; };
    bot.addEventListener("change", () => { edited = false; zoneReady = inherit(); });
    target.addEventListener("change", () => { zoneReady = inherit(); });
    zoneReady = inherit();
  }

  if (scheduleForm) scheduleForm.onsubmit = (event) => {
    event.preventDefault();
    void submitted(scheduleForm, async () => {
      await zoneReady;
      const value = formValues(scheduleForm);
      await actions.createSchedule({
        ...appSelection(scheduleForm),
        ...inputFields(value),
        startAtLocal: value("startAtLocal"), timeZone: value("timeZone"), cadence: value("cadence") as ScheduleCadence,
      }, reload);
    });
  };
  const hookForm = dialog.querySelector<HTMLFormElement>("#new-hook");
  bindDestinations(hookForm);
  if (hookForm) hookForm.onsubmit = (event) => {
    event.preventDefault();
    void submitted(hookForm, async () => {
      const value = formValues(hookForm);
      const authentication = value("authentication") as WebhookAuthentication;
      await actions.createWebhook({
        ...inputFields(value), payloadFields: payloadFields(value("payload")),
        ...(bearerEnabled ? { authentication } : {}),
      }, async (result) => {
        hookForm.reset();
        const creation = hookForm.closest("details");
        if (creation) creation.open = false;
        const { id, authentication, enabled } = result.rule;
        await revealWebhook("replayed" in result ? { id, authentication, replayed: true, enabled }
          : { id, authentication, secret: result.secret });
      });
    });
  };
  const triggerForm = dialog.querySelector<HTMLFormElement>("#new-trigger");
  bindDestinations(triggerForm);
  if (triggerForm) {
    const account = $<HTMLSelectElement>('select[name="connectionId"]', triggerForm);
    const trigger = $<HTMLSelectElement>('select[name="trigger"]', triggerForm);
    account.onchange = () => {
      const selected = triggerAccounts.find(({ id }) => id === account.value);
      const choices = selected ? triggerChoices(selected.toolkit) : [];
      trigger.innerHTML = choiceOptions(choices.map((name) => ({ id: name, name })), '<option value="">Select an event type</option>');
    };
    triggerForm.onsubmit = (event) => {
      event.preventDefault();
      void submitted(triggerForm, async () => {
        const value = formValues(triggerForm);
        const triggerConfig = triggerConfiguration(value("triggerConfig"));
        await actions.createConnectorTrigger({
          ...inputFields(value), connectionId: value("connectionId"), trigger: value("trigger"),
          triggerConfig, payloadFields: payloadFields(value("payload")),
        }, reload);
      });
    };
  }
  const scheduleMap = new Map(schedules.map((item) => [item.id, item]));
  function openScheduleEditor(row: HTMLElement, schedule: Schedule) {
    const slot = row.querySelector<HTMLElement>("[data-schedule-editor]");
    const confirmSlot = row.querySelector<HTMLElement>("[data-schedule-delete-confirm]");
    if (confirmSlot) { confirmSlot.hidden = true; confirmSlot.replaceChildren(); }
    if (!slot) return;
    if (!slot.hidden) {
      slot.hidden = true;
      slot.replaceChildren();
      return;
    }
    const currentDest = schedule.conversationId ? `private:${schedule.conversationId}`
      : schedule.groupId ? `group:${schedule.groupId}` : "";
    slot.innerHTML = `<form class="schedule-edit-form" data-edit-schedule="${h(schedule.id)}">
      <input type="hidden" name="botId" value="${h(schedule.botId)}">
      <label>Name<input name="name" required maxlength="100" value="${h(schedule.name)}"></label>
      <label>Deliver to<select name="destination">${destinationOptions()}</select></label>
      ${features.includes("bot-handoff") ? `<label data-handoff hidden>Handoff Bot<select name="handoffBotId">${emptyHandoff}</select></label>` : ""}
      ${appPicker(schedule.readApps)}
      <label>Task instructions<textarea name="instruction" rows="3" required maxlength="8000">${h(schedule.instruction)}</textarea></label>
      <div class="form-row"><label>Start time<input name="startAtLocal" type="datetime-local" required value="${h(schedule.startAtLocal)}"></label>
      <label>Time zone<input name="timeZone" required value="${h(schedule.timeZone)}"></label></div>
      <label>Repeat<select name="cadence">
        <option value="once"${schedule.cadence === "once" ? " selected" : ""}>Once</option>
        <option value="daily"${schedule.cadence === "daily" ? " selected" : ""}>Daily</option>
        <option value="weekdays"${schedule.cadence === "weekdays" ? " selected" : ""}>Weekdays</option>
        <option value="weekly"${schedule.cadence === "weekly" ? " selected" : ""}>Weekly</option>
      </select></label>
      <div class="actions">
        <button type="submit" class="primary">Save changes</button>
        <button type="button" data-cancel-edit>Cancel</button>
      </div>
    </form>`;
    slot.hidden = false;
    const editForm = $<HTMLFormElement>("form", slot);
    bindDestinations(editForm, { destination: currentDest, handoffBotId: schedule.handoffBotId ?? undefined });
    $<HTMLButtonElement>("[data-cancel-edit]", editForm).onclick = () => {
      slot.hidden = true;
      slot.replaceChildren();
    };
    editForm.onsubmit = (event) => {
      event.preventDefault();
      void submitted(editForm, async () => {
        const value = formValues(editForm);
        const dest = value("destination");
        const destinationPatch: Pick<ScheduleEdit, "conversationId" | "groupId" | "handoffBotId"> = dest.startsWith("private:")
          ? { conversationId: dest.slice("private:".length), groupId: null, handoffBotId: null }
          : dest.startsWith("group:")
            ? { conversationId: null, groupId: dest.slice("group:".length), handoffBotId: value("handoffBotId") || null }
            : { conversationId: null, groupId: null, handoffBotId: null };
        await actions.updateSchedule(schedule.id, {
          ...appSelection(editForm, schedule.readApps),
          name: value("name"),
          instruction: value("instruction"),
          startAtLocal: value("startAtLocal"),
          timeZone: value("timeZone"),
          cadence: value("cadence") as ScheduleCadence,
          ...destinationPatch,
        }, reload);
      });
    };
  }

  function openScheduleDeleteConfirm(row: HTMLElement, schedule: Schedule) {
    const slot = row.querySelector<HTMLElement>("[data-schedule-delete-confirm]");
    const editorSlot = row.querySelector<HTMLElement>("[data-schedule-editor]");
    if (editorSlot) { editorSlot.hidden = true; editorSlot.replaceChildren(); }
    if (!slot) return;
    if (!slot.hidden) {
      slot.hidden = true;
      slot.replaceChildren();
      return;
    }
    slot.innerHTML = `<div class="schedule-confirm-box" role="alertdialog" aria-label="Confirm delete schedule">
      <p>Delete <strong>${h(schedule.name)}</strong>? This stops future runs and removes its run history.</p>
      <div class="actions">
        <button type="button" class="danger" data-confirm-delete-schedule>Confirm delete</button>
        <button type="button" data-cancel-delete-schedule>Cancel</button>
      </div>
    </div>`;
    slot.hidden = false;
    const cancel = $<HTMLButtonElement>("[data-cancel-delete-schedule]", slot);
    const confirm = $<HTMLButtonElement>("[data-confirm-delete-schedule]", slot);
    cancel.onclick = () => { slot.hidden = true; slot.replaceChildren(); };
    confirm.onclick = async () => {
      confirm.disabled = true;
      cancel.disabled = true;
      try { await actions.deleteSchedule(schedule.id, reload); }
      catch (error) { noticeError(error); }
      finally {
        if (confirm.isConnected) confirm.disabled = false;
        if (cancel.isConnected) cancel.disabled = false;
      }
    };
  }

  for (const button of dialog.querySelectorAll<HTMLButtonElement>("button[data-schedule]")) button.onclick = async () => {
    const id = button.dataset.schedule!;
    const mode = button.dataset.mode;
    const row = button.closest<HTMLElement>("li");
    const rule = scheduleMap.get(id);
    if (mode === "edit") {
      if (row && rule) openScheduleEditor(row, rule);
      return;
    }
    if (mode === "delete") {
      if (row && rule) openScheduleDeleteConfirm(row, rule);
      return;
    }
    button.disabled = true;
    const path = `/api/schedules/${segment(id)}`;
    try {
      if (mode === "toggle") {
        await api(path, { enabled: button.dataset.enabled !== "true" }, "PUT");
        await reload();
      } else {
        const receipt = mode === "run" ? await actions.runSchedule(id) : undefined;
        if (receipt?.status === "authorization_revoked") notice("Review the schedule destination and reconnect or remove unavailable apps.");
        await showAutomationHistory(button, async () => {
          const history = await api<ScheduleOccurrence[]>(`${path}/history`).catch((error: unknown) => {
            if (!receipt) throw error;
            if (button.isConnected) notice("Run submitted. Run history is temporarily unavailable.");
            return [receipt];
          });
          return history.map((item) => ({
            at: item.scheduledAt, label: item.runState ? runOutcome(item.runState, item.replyDeliveryStatus) : occurrence(item.status),
            runId: item.runId, runAttempt: item.runAttempt, error: item.runError, failureStage: item.failureStage, canRetry: item.canRetry,
          }));
        });
      }
    } catch (error) { noticeError(error); }
    finally { button.disabled = false; }
  };
  for (const button of dialog.querySelectorAll<HTMLButtonElement>("button[data-event-history], button[data-disable-event], button[data-rotate-hook]")) {
    let rotation: { key: string; replacement: string } | undefined;
    button.onclick = async () => {
      button.disabled = true;
      try {
        const { disableEvent, eventHistory, id, rotateHook } = button.dataset;
        if (rotateHook) {
          if (features.includes("webhook-rotation-idempotency")) {
            rotation ??= {
              key: crypto.randomUUID(),
              replacement: Array.from(crypto.getRandomValues(new Uint8Array(32)), (byte) => byte.toString(16).padStart(2, "0")).join(""),
            };
          }
          const { secret } = await api<{ secret: string }>(`/api/webhooks/${segment(rotateHook)}/rotate-secret`, rotation, "POST");
          rotation = undefined;
          const confirmation = button.closest("details");
          if (confirmation) confirmation.open = false;
          await revealWebhook({ id: rotateHook, secret, rotated: true,
            authentication: hooks.find(({ id }) => id === rotateHook)?.authentication });
        } else if (disableEvent) {
          try {
            await api(`/api/${disableEvent}/${segment(id!)}`, undefined, "DELETE");
          } catch (error) {
            if (!(error instanceof ChatError) || error.code !== "connector_trigger_disabled_locally") throw error;
          }
          await reload();
        } else {
          await showAutomationHistory(button, async () => (await api<AutomationDelivery[]>(`/api/${eventHistory}/${segment(id!)}/history`)).map((item) => ({
            at: item.acceptedAt, eventId: item.eventId, label: runOutcome(item.runState, item.replyDeliveryStatus),
            runId: item.runId, error: item.runError, runAttempt: item.runAttempt, canRetry: item.canRetry, failureStage: item.failureStage,
          })));
        }
      } catch (error) {
        if (error instanceof ChatError && error.status >= 400 && error.status < 500
          && error.status !== 408 && error.status !== 429) rotation = undefined;
        noticeError(error);
      } finally { button.disabled = false; }
    };
  }
}

function triggerConfiguration(source: string): Record<string, unknown> {
  let value: unknown;
  try { value = source ? JSON.parse(source) : {}; } catch { throw new ChatError(400, "invalid_trigger_config"); }
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new ChatError(400, "invalid_trigger_config");
  return value as Record<string, unknown>;
}

type HistoryRow = {
  at: string; eventId?: string; label: string; runId: string | null; runAttempt?: number; error?: string | null; canRetry?: true;
  failureStage?: RunFailureStage;
};

const historyPageSize = 10;

function recentResult(at: string, label: string): string {
  return `Latest result · ${label} · ${new Date(at).toLocaleString("en-US")}`;
}

function runOutcome(state: RunState, replyDeliveryStatus?: ResultDelivery["status"]): string {
  return replyDeliveryStatus === "pending" ? "Reply pending delivery" : labels[state];
}

function latestSummary(result: AutomationLatestResult | null | undefined): string {
  const summary = result ? recentResult(result.at, "runState" in result
    ? runOutcome(result.runState, result.replyDeliveryStatus) : occurrence(result.occurrenceStatus)) : result === null ? "No runs yet" : "";
  return `<small data-latest-result ${summary ? "" : "hidden"}>${h(summary)}</small>`;
}

async function showAutomationHistory(button: HTMLButtonElement, load: () => Promise<HistoryRow[]>, count = historyPageSize,
                                     focusRunId?: string) {
  const rows = await load();
  const rule = button.closest("li");
  const slot = rule?.querySelector<HTMLElement>(".history");
  if (!slot?.isConnected) return;
  const latest = rule?.querySelector<HTMLElement>("[data-latest-result]");
  if (latest) {
    latest.textContent = rows.length ? recentResult(rows[0].at, rows[0].label) : "No runs yet";
    latest.hidden = false;
  }
  slot.hidden = false;
  if (!rows.length) {
    slot.innerHTML = "<p>No runs yet.</p>";
    return;
  }
  slot.innerHTML = '<div data-history-rows></div><button type="button" data-history-more hidden>Show more</button>';
  const list = $("[data-history-rows]", slot);
  const more = $<HTMLButtonElement>("[data-history-more]", slot);

  const append = (pageSize: number) => {
    for (const row of rows.slice(list.childElementCount, list.childElementCount + pageSize)) {
      const { runId, runAttempt: expectedAttempt } = row;
      list.insertAdjacentHTML("beforeend", `<p tabindex="-1">${h(new Date(row.at).toLocaleString("en-US"))} · ${h(row.label)}
        ${row.eventId ? `<code>${h(row.eventId)}</code>` : ""}
        ${runId ? `<button type="button" data-cmd="open-action" data-id="${h(runId)}">Open task</button>` : ""}
        ${row.canRetry && runId ? '<button type="button" data-retry-run>Retry task</button>' : ""}
        ${row.failureStage ? `<small>${h(failureStageName[row.failureStage])}</small>` : ""}
        ${row.error && row.error !== "cancelled" ? `<small>${h(failure(row.error))}</small>` : ""}</p>`);
      const retry = list.lastElementChild?.querySelector<HTMLButtonElement>("[data-retry-run]");
      if (!retry || !runId) continue;
      const key = crypto.randomUUID();
      retry.onclick = async () => {
        retry.disabled = true;
        try {
          await api(`/api/runs/${segment(runId)}/retry-automation`, { key, expectedAttempt });
          await showAutomationHistory(button, load, list.childElementCount, runId);
        } catch (error) { noticeError(error); }
        finally { retry.disabled = false; }
      };
    }
    more.hidden = list.childElementCount >= rows.length;
  };

  more.onclick = () => {
    const firstAdded = list.childElementCount;
    append(historyPageSize);
    list.querySelectorAll<HTMLParagraphElement>("p")[firstAdded]?.focus();
  };
  const focusedRow = focusRunId ? rows.findIndex(({ runId }) => runId === focusRunId) : -1;
  append(Math.max(count, focusedRow + 1));
  if (focusRunId) {
    (list.children[focusedRow]?.querySelector<HTMLButtonElement>('button[data-cmd="open-action"]') ?? button).focus();
  }
}
function localSchedule(schedule: Schedule) {
  if (!schedule.nextRunAt) return "No upcoming run";
  return new Intl.DateTimeFormat("en-US", { dateStyle: "short", timeStyle: "short", timeZone: schedule.timeZone })
    .format(new Date(schedule.nextRunAt)) + " " + schedule.timeZone;
}

function occurrence(status: ScheduleOccurrence["status"]) {
  return { enqueued: "Enqueued", missed: "Missed", busy: "A task is already running", authorization_revoked: "Authorization revoked",
    capability_unavailable: "Delivery capability disabled" }[status];
}
