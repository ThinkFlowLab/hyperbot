import { confirmDialog } from "./confirm.js";
import type { Bot, VaultMetadata } from "@hyperbot/contracts";
import { api, choiceOptions, controls, h, submitted } from "@hyperbot/local-app/view";

export async function vaultLogins(bots: Bot[]) {
  const panel = controls("Website logins", '<div class="sheet-body">Loading…</div>');
  const root = panel.querySelector<HTMLElement>(".sheet-body")!;
  const choose = (selected?: string | null) => `<label>Allowed Bot<select name="botId" required>
    <option value="">Select a Bot</option>${choiceOptions(bots.filter(bot => bot.id !== selected))}</select></label>`;
  const password = '<label>Password<input type="password" name="value" autocomplete="new-password" required></label>';
  async function render() {
    const entries = await api<VaultMetadata[]>("/api/logins");
    if (!root.isConnected || !panel.open) return;
    root.innerHTML = `<p>Each login is available to one Bot. You approve each field before it is filled.</p>
      ${bots.length ? `<form class="panel-section" autocomplete="off">
        <label>Login label<input name="label" required></label>
        <label>HTTPS origin<input name="origin" type="url" required placeholder="https://example.org"></label>
        ${choose()}<label>Username (optional)<input type="password" name="username" autocomplete="off"></label>
        ${password}<button type="submit">Save login</button></form>` : "<p>Create a Bot to save a login.</p>"}
      ${entries.map((entry, i) => `<section class="panel-section" data-entry="${i}">
        <h3>${h(entry.label)}</h3><p>${h(entry.origin)} · ${h(bots.find(bot => bot.id === entry.botId)?.name ?? "Unavailable Bot")}</p>
        <p>Reference <code>${h(entry.id)}</code></p>
        <form data-action="rotate">${password}<button type="submit">Replace password</button></form>
        ${bots.some(bot => bot.id !== entry.botId) ? `<form data-action="bind">${choose(entry.botId)}<button type="submit">Assign Bot</button></form>` : ""}
        <form data-action="delete"><button type="submit">Delete login</button></form></section>`).join("")}`;
    for (const form of root.querySelectorAll("form")) form.onsubmit = async event => {
      event.preventDefault();
      const entry = entries[Number(form.closest<HTMLElement>("[data-entry]")?.dataset.entry)];
      const action = form.dataset.action;
      if (action === "delete" && !(await confirmDialog({ title: "Delete login", body: "Delete login " + entry!.label + "?", confirmLabel: "Delete login", danger: true }))) return;
      const fields = Object.fromEntries(new FormData(form));
      if (!fields.username) delete fields.username;
      form.reset();
      void submitted(form, async () => {
        await api("/api/logins" + (action ? "/" + action : ""), { ...fields, id: entry?.id, revision: entry?.revision });
        if (root.isConnected && panel.open) await render();
      });
    };
  }
  panel.addEventListener("close", () => root.replaceChildren(), { once: true });
  await render();
}
