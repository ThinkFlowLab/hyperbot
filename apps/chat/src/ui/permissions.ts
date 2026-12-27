import { connectorActionName } from "@hyperbot/local-app/actions";
import { toolTitle } from "./settings.js";
import { confirmDialog } from "./confirm.js";
import type { Bot, BotPermissions } from "@hyperbot/contracts";
import { $, api, choiceOptions, controls, h, noticeError, segment } from "@hyperbot/local-app/view";

type Grant = { name: string; label?: string; detail: string; revoke?: () => Promise<unknown> };

function grants(snapshot: BotPermissions) {
  const automatic: Grant[] = [], review: Grant[] = [], restricted: Grant[] = [];
  const path = "/api/bots/" + segment(snapshot.botId);
  const remove = (url: string) => () => api(url, undefined, "DELETE");
  const rules = snapshot.rules ?? [];
  const denied = new Set(rules.filter(rule => rule.provider !== "mcp" && rule.decision === "deny"
    && !rule.groupId && !rule.automationSource).map(rule => rule.tool));
  function grant(item: Grant, effect: string) {
    (denied.has(item.name) ? restricted : effect === "read" || effect === "handoff" ? automatic : review).push(item);
  }
  for (const { name, effect } of snapshot.tools) {
    grant({ name, label: toolTitle(name), detail: "Bot tool · " + effect.replaceAll("_", " "),
      revoke: () => api(path + "/tools", { name, enabled: false }, "PUT") }, effect);
  }
  if (snapshot.location) automatic.push({ name: "Saved location", detail: "Private · current app", revoke: remove(path + "/location") });
  for (const c of snapshot.connections ?? []) {
    const scope = c.groupId ? "Group " + c.groupId : "Private";
    grant({ name: c.tool, label: connectorActionName(c.toolkit, c.tool), detail: [c.toolkit, c.effect, scope, c.constrained && "Fixed arguments"].filter(Boolean).join(" · "),
      revoke: remove("/api/connections/" + segment(c.connectionId) + "/grants/" + segment(c.id)) }, c.effect);
  }
  for (const rule of rules) {
    const scope = [rule.groupId ? "Group " + rule.groupId : "Private", rule.automationSource].filter(Boolean).join(" · ");
    if (rule.provider === "mcp") {
      const kind = rule.resource ? "resource" : rule.effect;
      grant({ name: rule.tool, detail: `MCP · ${rule.server} · ${kind} · ${scope}` }, rule.effect);
    } else {
      const detail = rule.provider === "hook" ? "Hook · deny · " + scope
        : "Review policy · " + rule.risk + " risk · " + rule.decision;
      (rule.decision === "deny" ? restricted : review).push({ name: rule.tool, detail });
    }
  }
  return { "Runs automatically": automatic, [snapshot.ownerAutoApproval ? "Approval depends on the request or input" : "Requires approval or input"]: review, "Restricted or denied": restricted };
}

export function permissions(bots: Bot[]) {
  const dialog = controls("Permissions", `<div class="sheet-body">
    <label>Bot<select>${choiceOptions(bots)}</select></label>
    <p class="muted">Providers check permissions each time a tool runs.</p>
    <div class="settings-section" data-grants aria-live="polite"></div></div>`);
  const select = $<HTMLSelectElement>("select", dialog);
  const list = $("[data-grants]", dialog);
  const active = () => dialog.open && list.isConnected;
  let rows: BotPermissions[] = [];
  function render() {
    const row = rows.find(item => item.botId === select.value);
    list.replaceChildren();
    if (!row) { list.textContent = "No owned Bot available."; return; }
    const change = async (update: () => Promise<unknown>) => {
      select.disabled = list.inert = true;
      try { await update(); if (active()) await refresh(); }
      catch (error) { if (active()) noticeError(error); }
      finally { select.disabled = list.inert = false; }
    };
    if (row.ownerAutoApproval !== undefined) {
      const enabled = row.ownerAutoApproval;
      const section = document.createElement("section");
      section.innerHTML = `<h3>Auto-approval</h3>
        <div class="permission-item"><div><strong>Owner requests</strong>
        <p class="muted">Skip approval for authorized writes in new private and group messages you send.
        Other members and automations keep their usual checks.</p></div>
        <button type="button" role="switch" aria-label="Auto-approve owner requests" aria-checked="${enabled}">${enabled ? "On" : "Off"}</button></div>`;
      list.append(section);
      $("button", section).onclick = async () => {
        if (!enabled && !await confirmDialog({
          title: "Turn on auto-approval?",
          body: `${select.selectedOptions[0]!.text} can use your existing permissions to publish files, write to connected apps, merge pull requests and control its desktop without asking. Group messages, attachments and web pages may influence its actions. Only enable this for a Bot you trust.`,
          confirmLabel: "Turn on", danger: true,
        })) return;
        if (active() && row.botId === select.value) return change(() =>
          api("/api/bots/" + segment(row.botId) + "/owner-auto-approval", { enabled: !enabled }, "PUT"));
      };
    }
    const policy = row.approvalSettings;
    if (policy) {
      const path = "/api/bots/" + segment(row.botId) + "/approval-rules";
      const section = document.createElement("section");
      const manual = policy.mode === "manual";
      section.innerHTML = `<h3>Approval rules</h3><div class="permission-item">
        <strong>${manual ? "Manual" : "Auto-review"}</strong>
        <button type="button">Use ${manual ? "auto-review" : "manual review"}</button></div>
        <p class="muted">Ask first takes priority. Removing a Never ask rule switches unmatched calls to manual review.</p>`;
      list.append(section);
      $("button", section).onclick = async () => {
        if (manual && !(await confirmDialog({ title: "Use auto-review", body: "Review eligible calls automatically for this Bot?", confirmLabel: "Use auto-review" }))) return;
        return change(() => api(path, { mode: manual ? "auto_review" : "manual" }, "PUT"));
      };
      for (const rule of policy.rules) {
        const item = document.createElement("div");
        item.className = "permission-item";
        item.innerHTML = `<div><strong>${rule.effect === "ask_first" ? "Ask first" : "Never ask"} · ${h(rule.tool)}</strong>
          <p class="muted">Private · exact plan ${h(rule.fingerprint.slice(0, 12))}</p></div>
          <button type="button" aria-label="Remove rule for ${h(rule.tool)}">Remove</button>`;
        $("button", item).onclick = () => change(() => api(path + "/" + segment(rule.id), undefined, "DELETE"));
        section.append(item);
      }
    }
    const groups = Object.entries(grants(row)).filter(([, items]) => items.length);
    if (!groups.length) list.insertAdjacentHTML("beforeend", '<p class="panel-empty">No tool permissions yet.</p>');
    for (const [heading, items] of groups) {
      const title = document.createElement("h3");
      title.textContent = heading + " · " + items.length;
      list.append(title);
      for (const { name, label = name, detail, revoke } of items) {
        const item = document.createElement("div");
        item.className = "permission-item";
        item.innerHTML = `<div><strong title="${h(name)}">${h(label)}</strong><p class="muted">${h(detail)}</p></div>`;
        list.append(item);
        if (!revoke) continue;
        const button = document.createElement("button");
        button.type = "button";
        button.textContent = "Revoke";
        button.setAttribute("aria-label", "Revoke " + label);
        item.append(button);
        button.onclick = async () => {
          const target = label === name ? name : `${label} (${name})`;
          if (!(await confirmDialog({
            title: "Revoke permission", body: `Revoke ${target} for ${select.selectedOptions[0]!.text}?`,
            confirmLabel: "Revoke", danger: true,
          }))) return;
          select.disabled = list.inert = true;
          try { await revoke(); if (active()) await refresh(); }
          catch (error) { if (active()) noticeError(error); }
          finally { select.disabled = list.inert = false; }
        };
      }
    }
  }
  async function refresh() {
    list.textContent = "Loading permissions…";
    try { rows = await api<BotPermissions[]>("/api/permissions"); if (active()) render(); }
    catch (error) { if (active()) { list.textContent = "Permissions unavailable."; noticeError(error); } }
  }
  select.onchange = render;
  void refresh();
}
