import type { Message } from "@hyperbot/contracts";

// Keep publication order in the timeline. A late reply to an older question
// must not replace the current discussion in either lazy or live previews.
export function groupPreview<T extends Pick<Message, "id" | "authorKind" | "replyTo">>(messages: readonly T[]) {
  const last = messages.at(-1);
  if (last?.authorKind !== "bot" || !last.replyTo) return last;
  const request = messages.findLast(m => m.authorKind === "user");
  if (!request || last.replyTo.messageId === request.id) return last;
  return messages.findLast(m => m.authorKind === "bot" && m.replyTo?.messageId === request.id) ?? request;
}

export function navIcon(path: string) {
  return `<span aria-hidden="true"><svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor"
    stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="${path}"/></svg></span>`;
}

const tile = "h5a1 1 0 0 1 1 1v5a1 1 0 0 1-1 1h-5a1 1 0 0 1-1-1v-5a1 1 0 0 1 1-1z";
const shortcuts = {
  connections: { name: "Connected apps", short: "Apps", icon: `M4 3${tile} M15 3${tile} M4 14${tile} M14.5 17.5h6m-3-3v6` },
  usage: { name: "Model usage", short: "Usage", icon: "M4 3v15a2 2 0 0 0 2 2h15 M9 15v-4m5 4V5m5 10V8" },
  trajectory: { name: "Trajectory", short: "Trajectory", icon: "M8 5a2.5 2.5 0 1 1-5 0 2.5 2.5 0 1 1 5 0z M16 19a2.5 2.5 0 1 1 5 0 2.5 2.5 0 1 1-5 0z M8 5h9a3.5 3.5 0 0 1 0 7H7a3.5 3.5 0 0 0 0 7h9" },
};

export type EnabledLinks = Record<keyof typeof shortcuts, boolean>;

export function navigationLinks(enabled: EnabledLinks) {
  function link(command: keyof typeof shortcuts) {
    if (!enabled[command]) return "";
    const { name, short, icon } = shortcuts[command];
    return `<button type="button" data-cmd="${command}" aria-label="${name}">
      ${navIcon(icon)}<span class="full-label">${name}</span><span class="short-label" aria-hidden="true">${short}</span></button>`;
  }
  return link("connections") + link("usage") + link("trajectory");
}
