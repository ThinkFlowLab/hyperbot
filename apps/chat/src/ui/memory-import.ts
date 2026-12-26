import type { Memory, MemoryImportItem, MemoryImportResult } from "@hyperbot/contracts";
import { $, api, h, notice, noticeError, submitted } from "@hyperbot/local-app/view";

const key = (text: string) => text.normalize("NFKC").toLowerCase().replace(/\s+/g, " ").trim();

function parse(text: string): MemoryImportItem[] {
  const rows = /^[\[{]/.test(text.trim()) ? JSON.parse(text) : text.split(/\r?\n/)
    .map(line => line.trim().replace(/^(?:[-*+•]|\d+[.)])\s+/, "").trim())
    .filter(Boolean).map(text => ({ text, tags: ["imported"] }));
  if (!Array.isArray(rows) || !rows.length || rows.length > 100) throw new Error();
  return rows.map(row => {
    if (!row || typeof row.text !== "string" || row.createdFrom?.groupId || row.createdFrom?.fact
      || row.updatedFrom?.fact || "groupId" in row || "fact" in row || "expiresAt" in row
      || (row.visibility !== undefined && !["shared", "private"].includes(row.visibility))
      || (row.pinned !== undefined && typeof row.pinned !== "boolean")
      || (row.tags !== undefined && (!Array.isArray(row.tags) || row.tags.some((v: unknown) => typeof v !== "string")))) {
      throw new Error();
    }
    return { text: row.text, tags: row.tags ?? [], visibility: row.visibility ?? "private", pinned: row.pinned ?? false };
  });
}

export const importForm = `<details><summary>Import memories</summary><form id="import-notes">
  <label>Paste notes or a Hyperbot JSON array<textarea rows="4" placeholder="One note per line"></textarea></label>
  <p class="muted">Preview up to 100 notes. Only selected notes will be saved. Group-specific, temporary and structured notes cannot be copied.</p>
  <button type="button">Preview notes</button><p role="status"></p><div data-rows></div>
  <button type="submit" class="primary" hidden disabled>Import selected</button></form></details>`;

export function bindImport(view: HTMLElement, path: string, refresh: () => Promise<unknown>, scoped = false) {
  const form = $<HTMLFormElement>("#import-notes", view);
  const input = $<HTMLTextAreaElement>("textarea", form);
  const preview = $<HTMLButtonElement>("button", form);
  const submit = $<HTMLButtonElement>('button[type="submit"]', form);
  const status = $('[role="status"]', form);
  const list = $("[data-rows]", form);
  let rows: MemoryImportItem[] = [];
  let generation = 0;
  input.oninput = () => {
    generation++;
    rows = [];
    list.replaceChildren();
    submit.hidden = submit.disabled = true;
    status.textContent = "";
  };
  preview.onclick = async () => {
    let drafts: MemoryImportItem[];
    if (form.inert) return;
    try { drafts = parse(input.value); }
    catch { status.textContent = "Paste 1–100 ordinary notes as text or a valid Hyperbot export."; return; }
    const version = ++generation;
    preview.disabled = true;
    try {
      const current = await api<Memory[]>(path + "/memories/export");
      if (version !== generation || !view.isConnected) return;
      const existing = new Set(current.map(note => key(note.text)));
      list.innerHTML = drafts.map((note, i) => `<fieldset><legend>Note ${i + 1}</legend>
        <label class="inline-form"><input type="checkbox" name="include" checked>Include note</label>
        <label>Note text<textarea rows="2"></textarea></label>
        <div class="form-row"><label>Visibility<select><option value="private">Private to me</option>
          ${scoped ? "" : `<option value="shared" ${note.visibility === "shared" ? "selected" : ""}>Bot groups</option>`}</select></label>
        <label>Tags<input name="tags" value="${h(note.tags!.join(", "))}"></label></div>
        <label class="inline-form"><input type="checkbox" name="pin" ${note.pinned ? "checked" : ""}>Pin note</label>
        <span class="muted"></span></fieldset>`).join("");
      const fields = [...list.querySelectorAll("fieldset")];
      fields.forEach((field, i) => { $<HTMLTextAreaElement>("textarea", field).value = drafts[i]!.text; });
      function update(initial = false) {
        const seen = new Set(existing);
        rows = [];
        let invalid = false;
        fields.forEach((field, i) => {
          const include = $<HTMLInputElement>('[name="include"]', field);
          const text = $<HTMLTextAreaElement>("textarea", field).value.trim();
          const raw = $<HTMLInputElement>('[name="tags"]', field).value;
          const original = drafts[i]!.tags!;
          const tags = raw === original.join(", ") ? original : raw.split(/[,，]/).map(s => s.trim()).filter(Boolean);
          const duplicate = seen.has(key(text));
          const problem = !text ? "Enter a note." : text.length > 1000 ? "Over 1,000 characters. Shorten this note."
            : tags.length > 8 || tags.some(tag => !tag.trim() || tag.length > 40) ? "Use up to 8 tags of 1–40 characters." : "";
          $("span", field).textContent = problem || (duplicate ? "Duplicate · will be skipped" : "");
          if (initial && duplicate) include.checked = false;
          if (!include.checked || duplicate) return;
          if (problem) { invalid = true; return; }
          seen.add(key(text));
          rows.push({ text, tags, visibility: $<HTMLSelectElement>("select", field).value === "shared" ? "shared" : "private",
            pinned: $<HTMLInputElement>('[name="pin"]', field).checked });
        });
        status.textContent = invalid ? "Edit or deselect invalid notes." : rows.length + " ready to import";
        submit.hidden = false;
        submit.disabled = invalid || !rows.length;
      }
      list.oninput = () => update();
      update(true);
    } catch (error) { noticeError(error); }
    finally { preview.disabled = false; }
  };
  form.onsubmit = event => {
    event.preventDefault();
    if (!rows.length || preview.disabled || form.inert) return;
    void submitted(form, async () => {
      form.inert = true;
      try {
        const result = await api<MemoryImportResult>(path + "/memories/import", { notes: rows });
        rows = [];
        submit.hidden = true;
        if (view.isConnected) await refresh();
        notice(`Imported ${result.imported.length} notes. Skipped ${result.duplicates.length} duplicates.`);
      } finally { form.inert = false; }
    });
  };
}
