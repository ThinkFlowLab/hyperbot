// Clipboard helpers for the Copy buttons on messages and fenced code blocks (issue #367).

export type CopyResult = "copied" | "failed";

/** How long a Copy button shows its "Copied" confirmation. */
export const COPIED_FEEDBACK_MS = 1_500;

interface ClipboardLike {
  writeText?(text: string): Promise<void>;
}

interface DocumentLike {
  createElement(tag: "textarea"): HTMLTextAreaElement;
  body: { append(node: Node): void } | null;
  execCommand?(command: string): boolean;
  activeElement?: Element | null;
}

/**
 * Copies text with the asynchronous Clipboard API when it is available (secure contexts), and
 * otherwise falls back to a temporary off-screen textarea plus the legacy copy command, so copying
 * still works over plain http:// or when the Clipboard API rejects the write.
 */
export async function copyText(text: string, clipboard: ClipboardLike | undefined = globalThis.navigator?.clipboard,
  doc: DocumentLike | undefined = globalThis.document): Promise<CopyResult> {
  if (clipboard?.writeText) {
    try {
      await clipboard.writeText(text);
      return "copied";
    } catch {
      // Fall through to the legacy path.
    }
  }
  return legacyCopy(text, doc) ? "copied" : "failed";
}

function legacyCopy(text: string, doc: DocumentLike | undefined): boolean {
  if (!doc?.body || typeof doc.execCommand !== "function") return false;
  const previous = doc.activeElement;
  const area = doc.createElement("textarea");
  area.value = text;
  area.setAttribute("readonly", "");
  area.setAttribute("aria-hidden", "true");
  area.style.position = "fixed";
  area.style.top = "0";
  area.style.left = "-9999px";
  area.style.opacity = "0";
  doc.body.append(area);
  try {
    area.select();
    area.setSelectionRange(0, text.length);
    return doc.execCommand("copy") === true;
  } catch {
    return false;
  } finally {
    area.remove();
    if (previous instanceof HTMLElement) previous.focus({ preventScroll: true });
  }
}

/**
 * Returns the exact text of a rendered fenced code block. The Markdown renderer appends one
 * trailing newline after non-empty code so the block ends cleanly; that newline is not part of the
 * code and is removed, while any other trailing whitespace is kept.
 */
export function codeBlockText(code: { textContent: string | null } | null | undefined): string {
  const text = code?.textContent ?? "";
  return text.endsWith("\n") ? text.slice(0, -1) : text;
}

const originalLabels = new WeakMap<HTMLButtonElement, string>();
const resetTimers = new WeakMap<HTMLButtonElement, ReturnType<typeof setTimeout>>();

/** Briefly changes a Copy button label to "Copied" (or "Copy failed") and restores it afterwards. */
export function showCopyFeedback(button: HTMLButtonElement, result: CopyResult, label: string): void {
  const pending = resetTimers.get(button);
  if (pending) clearTimeout(pending);
  const copied = result === "copied";
  button.textContent = copied ? "Copied" : "Copy failed";
  button.classList.toggle("copied", copied);
  button.classList.toggle("copy-failed", !copied);
  if (!originalLabels.has(button)) originalLabels.set(button, button.getAttribute("aria-label") ?? label);
  button.setAttribute("aria-label", copied ? "Copied" : "Copy failed");
  resetTimers.set(button, setTimeout(() => {
    resetTimers.delete(button);
    if (!button.isConnected) return;
    button.textContent = label;
    button.classList.remove("copied", "copy-failed");
    button.setAttribute("aria-label", originalLabels.get(button) ?? label);
    originalLabels.delete(button);
  }, COPIED_FEEDBACK_MS));
}
