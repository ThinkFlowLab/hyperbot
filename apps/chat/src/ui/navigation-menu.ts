export type RowCommand = { label: string; run: () => void; children?: RowCommand[]; checked?: boolean; danger?: boolean; separatorBefore?: boolean };
let menu: HTMLElement | undefined;
let trigger: HTMLButtonElement | undefined;

export function dismissNavigationMenu() {
  trigger?.removeAttribute("aria-expanded");
  trigger = undefined;
  menu?.remove();
  menu = undefined;
}

export function navigationMenu(commands: (row: HTMLButtonElement) => RowCommand[]) {
  function open(event: Event, pointer?: MouseEvent) {
    if (!(event.target instanceof Element)) return;
    const source = event.target.closest<HTMLButtonElement>("#nav-items button");
    const row = source?.closest(".nav-row")?.querySelector<HTMLButtonElement>('[data-cmd="select"]');
    if (!source || !row) return;
    event.preventDefault();
    showNavigationMenu(source, commands(row), pointer, row.dataset.id);
  }
  document.addEventListener("contextmenu", event => open(event, event));
  document.addEventListener("keydown", event => {
    if (event.key === "ContextMenu" || event.key === "F10" && event.shiftKey) open(event);
  });
  document.addEventListener("click", event => {
    if (event.target instanceof Element && event.target.closest(".nav-more")) open(event);
  });
  for (const type of ["pointerdown", "focusin"]) document.addEventListener(type, event => {
    if (menu && !menu.contains(event.target as Node)) dismissNavigationMenu();
  });
}

export function showNavigationMenu(source: HTMLButtonElement, commands: RowCommand[], pointer?: MouseEvent, rowId?: string) {
  dismissNavigationMenu();
  const panel = document.createElement("div");
  panel.className = "nav-menu";
  panel.setAttribute("role", "menu");
  const composer = source.id === "attach-files";
  panel.setAttribute("aria-label", composer ? "Message actions" : rowId ? "Conversation actions" : "Create");
  trigger = source;
  source.setAttribute("aria-expanded", "true");
  menu = panel;
  function close() {
    dismissNavigationMenu();
    const replacement = document.querySelector<HTMLElement>(`#nav-items [data-cmd="select"][data-id="${CSS.escape(rowId ?? "")}"]`);
    const more = source.classList.contains("nav-more") && replacement?.closest(".nav-row")?.querySelector<HTMLElement>(".nav-more");
    (source.isConnected ? source : more || replacement)?.focus({ preventScroll: true });
  }
  const root = commands;
  const title = panel.getAttribute("aria-label")!;
  function show(commands: RowCommand[], parent?: number) {
    panel.replaceChildren();
    panel.setAttribute("aria-label", parent === undefined ? title : composer ? root[parent].label : "Move to");
    const items = commands.map(({ label, run, danger, children, checked, separatorBefore }, index) => {
      const prev = commands[index - 1];
      if (separatorBefore || (danger && prev && !prev.danger)) {
        const sep = document.createElement("hr");
        sep.className = "nav-menu-sep";
        sep.setAttribute("role", "separator");
        panel.append(sep);
      }
      const item = document.createElement("button");
      item.type = "button";
      item.setAttribute("role", "menuitem");
      if (danger) item.className = "danger";
      item.tabIndex = -1;
      item.textContent = label;
      if (children) item.setAttribute("aria-haspopup", "menu");
      if (checked !== undefined) {
        item.setAttribute("role", "menuitemradio");
        item.setAttribute("aria-checked", String(checked));
      }
      item.onclick = () => {
        if (children) show([{ label: "Back", run() {} }, ...children], index);
        else if (parent !== undefined && index === 0) show(root);
        else { close(); run(); }
      };
      panel.append(item);
      return item;
    });
    panel.onkeydown = e => {
      if (parent !== undefined && ["ArrowLeft", "Escape"].includes(e.key)) {
        e.preventDefault();
        e.stopPropagation();
        show(root);
        panel.querySelectorAll("button")[parent]?.focus();
        return;
      }
      if (e.key === "ArrowRight" && e.target instanceof HTMLButtonElement && e.target.hasAttribute("aria-haspopup")) {
        e.preventDefault();
        e.target.click();
        return;
      }
      if (e.key === "Escape" || e.key === "Tab") {
        if (e.key === "Escape") e.preventDefault();
        close();
        return;
      }
      const step = e.key === "ArrowUp" ? -1 : e.key === "ArrowDown" ? 1 : 0;
      if (!step && e.key !== "Home" && e.key !== "End") return;
      e.preventDefault();
      const index = items.indexOf(e.target as HTMLButtonElement);
      items[e.key === "Home" ? 0 : e.key === "End" ? items.length - 1 : (index + step + items.length) % items.length]?.focus();
    };
    if (!panel.isConnected) document.body.append(panel);
    const rect = source.getBoundingClientRect();
    panel.style.left = Math.max(6, Math.min(pointer?.clientX ?? rect.left, innerWidth - panel.offsetWidth - 6)) + "px";
    panel.style.top = Math.max(6, Math.min(pointer?.clientY ?? (composer ? rect.top - panel.offsetHeight - 6 : rect.bottom), innerHeight - panel.offsetHeight - 6)) + "px";
    items[0]?.focus({ preventScroll: true });
  }
  show(root);
}
