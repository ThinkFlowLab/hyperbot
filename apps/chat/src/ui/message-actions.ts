// Message actions for issue #370: the hover/focus toolbar, the expanded "⋯" menu and deep links to a message.
// This module only builds markup and parses/builds URL fragments; apps/chat/src/ui/main.ts owns the behavior.

export interface MessageActionTarget {
  id: string;
  /** The signed-in user's own message: only those offer Edit. */
  own: boolean;
  pinned: boolean;
  edited: boolean;
  /** A run id is known for the message, so "Copy request ID" is offered. */
  hasRequestId: boolean;
}

const escape = (value: string) => value.replace(/[&<>"']/g, (char) =>
  ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char]!);

function item(cmd: string, id: string, label: string, extra = "") {
  return `<button type="button" role="menuitem" tabindex="-1" data-cmd="${cmd}" data-id="${escape(id)}"${extra}>${label}</button>`;
}

function actionIcon(path: string) {
  return `<span aria-hidden="true"><svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor"
    stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="${path}"/></svg></span>`;
}

/**
 * Hover/focus toolbar: Quote reply, Copy and the expanded ⋯ menu. The toolbar's own Copy icon is the single
 * Copy control; `copyKey` names the #367 raw-text registry entry it copies (no second Copy button is rendered).
 */
export function messageActions(target: MessageActionTarget, copyKey = "") {
  const id = escape(target.id);
  const menuId = `message-menu-${id}`;
  return `<div class="message-actions" role="toolbar" aria-label="Message actions" data-actions-for="${id}"${copyKey ? ` data-copy-key="${escape(copyKey)}"` : ""}>
    <button class="message-action" type="button" data-cmd="quote-message" data-id="${id}" aria-label="Quote reply" title="Quote reply">${actionIcon("M10 5 3 11l7 6v-4c5 0 8 1 11 6 0-8-4-10-11-10z")}<span class="message-action-label">Quote reply</span></button>
    <button class="message-action" type="button" data-cmd="copy-message" data-id="${id}" aria-label="Copy text" title="Copy text">${actionIcon("M10 9h9a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2h-9a2 2 0 0 1-2-2v-8a2 2 0 0 1 2-2z M4 15a2 2 0 0 1-1-2V5a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2")}</button>
    <button class="message-action" type="button" data-cmd="message-menu" data-id="${id}" aria-label="More message actions" title="More actions"
      aria-haspopup="menu" aria-expanded="false" aria-controls="${menuId}">${actionIcon("M4 12h1m6.5 0h1m6.5 0h1")}</button>
    <div class="message-menu" id="${menuId}" role="menu" aria-label="Message actions" hidden>
      ${item("reply-message", target.id, "Reply")}
      ${item("quote-message", target.id, "Quote reply")}
      ${item("copy-message", target.id, "Copy text")}
      ${target.hasRequestId ? item("copy-request-id", target.id, "Copy request ID") : ""}
      ${item("copy-message-link", target.id, "Copy link")}
      ${item("read-aloud", target.id, "Read aloud")}
      <button type="button" role="menuitem" tabindex="-1" data-cmd="message-submenu" data-id="${id}" aria-haspopup="menu" aria-expanded="false">More actions <span aria-hidden="true">▸</span></button>
      <div class="message-menu message-submenu" role="menu" aria-label="More actions" hidden>
        ${item("share-message", target.id, "Forward/Share")}
        ${item("pin-message", target.id, target.pinned ? "Unpin" : "Pin")}
        ${target.own ? item("edit-message", target.id, "Edit") : ""}
        ${item("delete-message", target.id, "Delete", ' class="danger"')}
        ${item("report-message", target.id, "Report")}
      </div>
    </div>
  </div>`;
}

export interface ChatRoute {
  kind: "bot" | "group";
  id: string;
  conversationId?: string;
  messageId?: string;
}

const ROUTE = /^#(bot|group)\/([a-zA-Z0-9-]+)(?:\/([a-zA-Z0-9-]+))?(?:\/message\/([a-zA-Z0-9-]+))?$/;

/** Parses `#bot/<bot>/<conversation>`, `#group/<group>` and the `/message/<id>` deep-link suffix. */
export function parseChatRoute(hash: string): ChatRoute | undefined {
  const match = ROUTE.exec(hash);
  if (!match) return undefined;
  const kind = match[1] as ChatRoute["kind"];
  // Groups have no conversation segment, so "#group/<id>/message/<m>" puts "message" in the third group.
  if (kind === "group") {
    if (match[3] === undefined) return { kind, id: match[2]!, ...(match[4] ? { messageId: match[4] } : {}) };
    if (match[3] === "message" && match[4]) return { kind, id: match[2]!, messageId: match[4] };
    return undefined;
  }
  if (match[3] === "message") return match[4] ? { kind, id: match[2]!, messageId: match[4] } : undefined;
  return { kind, id: match[2]!, ...(match[3] ? { conversationId: match[3] } : {}), ...(match[4] ? { messageId: match[4] } : {}) };
}

export function chatRouteHash(route: { kind: "bot" | "group"; id: string; conversationId?: string }, messageId?: string) {
  const base = `#${route.kind}/${route.id}${route.conversationId ? `/${route.conversationId}` : ""}`;
  return messageId ? `${base}/message/${messageId}` : base;
}

/** Plain text read aloud / copied / shared for a message, prefixed with the quoted excerpt when present. */
export function messagePlainText(author: string, text: string, quote?: { authorName: string; text: string }) {
  const body = text.trim();
  return quote ? `${author ? author + ": " : ""}(replying to ${quote.authorName}: ${quote.text.replace(/\s+/g, " ").trim()}) ${body}`.trim() : body;
}
