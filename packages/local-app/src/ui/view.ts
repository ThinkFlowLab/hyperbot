import type { Run, RunOutputChange, RunState } from "@hyperbot/contracts";

export const $ = <E extends HTMLElement = HTMLElement>(selector: string, root: ParentNode = document) =>
  root.querySelector<E>(selector)!;

const encoded = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
export const h = (value: unknown) => String(value ?? "").replace(/[&<>"']/g, (char) => encoded[char as keyof typeof encoded]);
const timeFormatter = new Intl.DateTimeFormat("en-US", { hour: "2-digit", minute: "2-digit" });
export const time = (value: string) => timeFormatter.format(new Date(value));
export const segment = (value: string) => encodeURIComponent(value);
export const isDone = (state: RunState) => ["succeeded", "failed", "interrupted", "cancelled"].includes(state);
export const labels: Record<RunState, string> = {
  queued: "Queued", running: "Running", waiting_user: "Needs your attention", waiting_computer: "Waiting for computer", waiting_child: "Handing off",
  succeeded: "Done", failed: "Execution failed", interrupted: "Interrupted", cancelled: "Cancelled",
};

export function applyOutputChange(run: Run, change: RunOutputChange): Run | undefined {
  const current = run.outputRevision ?? 0;
  if (change.revision <= current) return run;
  if (change.delta !== null && !change.replace && change.revision !== current + 1) return undefined;
  return { ...run, outputRevision: change.revision,
    outputPreview: change.delta === null || change.replace ? change.delta : (run.outputPreview ?? "") + change.delta };
}

export function mergeRunPreview(snapshot: Run, current?: Run): Run {
  if (!current || isDone(snapshot.state) || (current.outputRevision ?? 0) <= (snapshot.outputRevision ?? 0)) return snapshot;
  return { ...snapshot, outputPreview: current.outputPreview, outputRevision: current.outputRevision };
}

export function privateConversationLabel(id: string, preview?: string | null): string {
  const title = preview && (preview.length > 48 ? preview.slice(0, 48).toWellFormed() + "…" : preview);
  return `Private chat · ${title ? title + " · " : ""}${id.slice(0, 8)}`;
}

export function automationLabel(run: Pick<Run, "triggerSource" | "triggerName">): string | undefined {
  if (!run.triggerSource) return undefined;
  const label = { schedule: "Schedules", webhook: "Webhook", composio: "Composio" }[run.triggerSource];
  return run.triggerName ? `${label} · ${run.triggerName}` : label;
}

const errors: Record<string, string> = {
  // Connection, sign-in and request validation.
  hyperbot_unavailable: "Could not reach the Hyperbot server. Check that it is running.",
  server_shutting_down: "Hyperbot is restarting or shutting down. Reconnect once it is running.",
  network_offline: "Connection lost. Retry when back online.",
  invalid_response: "Hyperbot returned an unreadable response. Refresh to check whether your last action took effect.",
  internal_error: "Hyperbot could not complete the request. Refresh to check whether your last action took effect.",
  invalid_access_key: "The app access key is incorrect. Check your key and try again.",
  human_session_required: "Sign in with a human account to use this app.",
  human_action_required: "An authorized human account must handle this request.",
  human_required: "Sign in with a human account to make this change.",
  unauthorized: "The server credentials are invalid. Check the app configuration.",
  sign_in_required: "Your session expired. Refresh and sign in again.",
  local_address_required: "Open the app from the local address it was started on.",
  same_origin_required: "Open the app directly at its configured address.",
  origin_not_allowed: "This app address is not authorized. Ask an administrator to check the app’s allowed origins.",
  scope_required: "This app lacks permission for this action. Ask an administrator to check its access.",
  scope_revoked: "Access for this app was revoked. Ask an administrator to review its permissions.",
  app_scope_required: "Use an authorized app account for this action.",
  owner_required: "Only the owner can make this change.",
  capability_unavailable: "This feature is disabled or unavailable in this deployment. Ask an administrator to check the profile.",
  invalid_request: "Check your input and try again.",
  invalid_json: "The request contains invalid JSON. Check the request format.",
  request_too_large: "The request is too large. Reduce its size and try again.",
  unsupported_media_type: "This request uses an unsupported content type. Check the request requirements.",
  route_not_found: "This action is unavailable at the current app address. Refresh and try again.",
  invalid_idempotency_key: "The submission key is invalid. Refresh and open the form again.",
  invalid_run_or_idempotency_key: "The task submission is invalid. Check the request and its submission key.",
  idempotency_conflict: "This submission key was already used. Refresh to check the result before submitting again.",
  invalid_message_key: "The message submission key is invalid. Refresh the conversation and check whether it was sent.",
  invalid_message_or_idempotency_key: "Check the message and its submission key before trying again.",
  invalid_message_format: "Enter a message or attach a supported file.",
  invalid_cursor: "The page position is invalid. Refresh to load the latest data.",
  invalid_event_cursor: "The live updates cursor is invalid. Refresh to load the latest state.",
  invalid_event_filter: "The live updates filter is invalid. Refresh to load the latest state.",
  invalid_message_cursor: "The message page is invalid. Refresh the conversation.",
  invalid_run_cursor: "The task page is invalid. Refresh the task list.",
  invalid_run_query: "The task filters are invalid. Check the filters and try again.",
  invalid_usage_query: "The usage query is invalid. Check the selected task attempt.",

  // Bots, conversations, groups and memory.
  bot_not_found: "This Bot is unavailable to your account. Refresh the Bot list or check access.",
  bot_avatar_not_found: "This Bot’s avatar is unavailable. Try refreshing the Bot list.",
  bot_not_in_group: "The Bot is no longer in the group. Choose another.",
  invalid_bot_harness: "Select a local harness without Hyperbot tools.",
  local_harness_unavailable: "This harness is unavailable. Check the server’s CLI path and refresh Chat.",
  invalid_bot: "Check the name, instructions, and avatar. Use a PNG up to 40 KB and 256 × 256 pixels.",
  invalid_bot_model: "That model is unavailable for this Bot. Choose a model from the current list.",
  model_catalog_unavailable: "Could not load the model list. Check the Worker and try again.",
  invalid_bot_tools: "The Bot’s tools are invalid. Refresh the tool list and select available tools.",
  tool_not_found: "This tool is unavailable. Refresh the tool list.",
  invalid_tool_state: "The tool’s requested state is invalid. Reopen its settings.",
  bot_version_conflict: "The Bot profile was updated elsewhere. Reopen Settings before editing.",
  invalid_avatar_image: "Choose a PNG, JPEG, or WebP image up to 8 MB.",
  unreadable_avatar_image: "This image could not be read. Choose another avatar.",
  conversation_not_found: "This private conversation is unavailable. Reopen it from the conversation list.",
  invalid_conversation_id: "Select a valid conversation and try again.",
  group_not_found: "This group is unavailable to your account. Check your membership.",
  invalid_group: "Enter a valid group name.",
  invalid_member_kind: "Select a user or Bot as the member.",
  member_not_found: "This member is unavailable. Refresh the member list.",
  cannot_remove_group_owner: "The group owner cannot be removed.",
  invalid_mentions: "Choose up to eight Bots from this group.",
  group_routing_unavailable: "The group could not dispatch tasks. Refresh and check group membership.",
  invalid_handoff: "Choose a different Bot in the same group as the handoff recipient.",
  handoff_policy_denied: "The current policy does not allow a handoff between these Bots. Choose a permitted recipient.",
  handoff_retry_unavailable: "This handoff cannot be retried. Check group membership and existing tool results.",
  quoted_message_not_found: "This message cannot be quoted. Select a message in the current conversation.",
  invalid_message_reference: "The quote is invalid. Select the message again.",
  invalid_memory: "Check memory text and tags. Each tag can contain up to 40 characters, with up to 8 items.",
  memory_not_found: "This memory is unavailable. Refresh the memory list.",
  memory_version_conflict: "This memory was updated elsewhere. Review the latest version and try again.",
  invalid_memory_capture_setting: "The automatic memory setting is invalid. Reopen Bot Settings.",

  // Tasks, approvals and files.
  run_not_found: "This account cannot access the task. Reopen it from the task list or check access.",
  run_context_not_found: "Context is unavailable for this attempt. Review the task’s execution history.",
  run_attempt_changed: "This task has a new execution attempt. Check its current status and try again.",
  invalid_run_attempt: "Reload the task and select its current attempt.",
  steering_unavailable: "This task no longer accepts additional instructions. Send a new message if needed.",
  steering_limit: "This task has reached its limit of eight additional instructions.",
  invalid_steering: "Enter an instruction for the current task of up to 2,000 characters.",
  action_not_found: "This request is no longer available to your account. Refresh the inbox.",
  action_already_closed: "This request was already answered. Refresh the task to see what happened.",
  action_unavailable: "This request expired or is no longer available. Refresh the task.",
  approval_retry_unavailable: "This expired approval can no longer be reopened. Copy the saved details or edit and retry the task.",
  invalid_action_response: "Use one of the available actions or enter a valid answer.",
  artifact_not_found: "This file is currently unavailable. Select another file.",
  invalid_artifact_upload: "Select a file with a valid name up to 120 characters.",
  upload_too_large: "A file can be up to 8 MB.",
  artifact_content_unavailable: "File content is unavailable. Refresh the task or upload the file again if you have a copy.",
  artifact_preview_unavailable: "This file cannot be previewed. Download it to open it.",
  invalid_artifact_references: "Check that the attached files are accessible. You can reference up to 8 files.",
  artifact_has_no_group: "This file has no group destination. Open the group conversation to share it there.",
  result_delivery_pending: "Group delivery is pending. Saved files are available and delivery can be retried.",
  delivery_not_found: "This delivery is unavailable. Refresh the task to see its current delivery status.",
  delivery_destination_unavailable: "Could not deliver to the original group. Check group membership and app permissions.",

  // Desktop.
  computer_already_leased: "Someone is already controlling this computer. Try again after they return control.",
  computer_frame_unavailable: "Could not read the computer screen. Refresh the desktop view.",
  computer_backend_unavailable: "The desktop service is temporarily unavailable. Check that the desktop host is running.",
  computer_in_use: "This computer is running a task. Open it from the active task or wait for it to finish.",
  computer_backend_changed: "The desktop backend changed. Review saved files, then continue in a new task.",
  computer_reserved_for_run: "This computer is reserved for a task. Open it from that task.",
  computer_lease_required: "Take over to see the desktop.",
  computer_lease_invalid: "The takeover lease expired or is no longer valid. Reopen the desktop to take over again.",
  computer_not_found: "This account cannot access this computer. Check the Bot and your access.",
  computer_capacity_reached: "All desktop slots are busy. Try again when one is available.",
  computer_not_ready: "The desktop is still starting or unavailable. Refresh its status.",
  computer_handback_required: "Return control of the computer to the Bot before continuing the task.",
  computer_taken_over: "Someone has taken over this computer. Wait for them to return control.",
  computer_input_cancelled: "Desktop input was cancelled. Check who has control before trying again.",
  invalid_computer_input: "The desktop did not accept this input. Check the input and try again.",
  invalid_takeover_target: "The selected desktop action is invalid. Reopen the active task.",

  // Connectors and automations.
  gmail_search_in_progress: "This Gmail search is already running.",
  gmail_search_unavailable: "Could not search Gmail through Composio. Check the connected account and retry.",
  connection_required: "Finish connecting the requested app in Connected apps first.",
  connection_not_found: "This connected account is unavailable. Refresh Connections and check its authorization.",
  connection_grant_not_found: "This access grant is unavailable. Refresh Connections.",
  connection_grant_conflict: "This access grant changed or already exists. Review the current grants before editing.",
  connection_grant_unavailable: "This grant cannot be created. Check the Bot, tool, group, and account authorization.",
  connection_revoked_locally: "Local access was revoked. Check Composio to confirm the remote account was disconnected.",
  connector_account_not_active: "This connected account is inactive. Reauthorize it before trying again.",
  github_sign_in_unavailable: "Could not start GitHub sign-in. Install GitHub CLI (gh) on the API host or configure a GitHub OAuth client with device flow enabled.",
  github_sign_in_pending: "GitHub is already connected or waiting for sign-in. Finish or cancel the current sign-in first.",
  connector_account_unavailable: "Composio could not verify this account. Check the connection and try again.",
  connector_auth_config_required: "Composio has no enabled authorization configuration for this app. Ask an administrator to enable one.",
  connector_catalog_unavailable: "Could not load connected apps. Check the Composio configuration and try again.",
  connector_dns_failed: "Could not resolve the provider address. Check DNS and try again.",
  connector_auth_rejected: "The provider rejected authorization. Check the app credentials.",
  connector_rate_limited: "The provider is rate limiting requests. Wait before trying again.",
  connector_timeout: "The provider timed out. Check connectivity and try again.",
  connector_link_unavailable: "Could not create an authorization link. Try again or check the Composio configuration.",
  connector_schema_unavailable: "Could not load this tool’s configuration. Check the connection and try again.",
  connector_tool_or_arguments_not_allowed: "This tool or its arguments are outside the current grant. Review the allowed tool and arguments.",
  connector_toolkit_not_found: "This connected app is unavailable. Refresh the app list.",
  invalid_connection_callback: "This authorization link is invalid or expired. Start a new connection.",
  invalid_connection_grant: "Check the selected Bot, tool, and grant settings.",
  invalid_fixed_arguments: "Fixed arguments must be a JSON object with string values.",
  automation_destination_unavailable: "The Bot or its delivery target is unavailable. Check the conversation and group membership.",
  automation_retry_unavailable: "This task cannot be retried. Check execution access and the previous tool operations.",
  invalid_automation_source: "Select a supported automation trigger.",
  invalid_schedule: "Check the schedule name, instructions, date, and time zone.",
  invalid_schedule_state: "The requested schedule state is invalid. Refresh Automations.",
  schedule_app_unavailable: "Select a private conversation and reconnect the required apps, or remove them from the schedule.",
  schedule_apps_confirmation_required: "Review app access before changing the delivery conversation.",
  schedule_must_be_in_future: "Choose a scheduled time in the future.",
  schedule_not_found: "This schedule is unavailable. Refresh Automations.",
  invalid_webhook_rule: "Check the Webhook name, instructions, authentication and destination.",
  invalid_webhook_rotation: "The rotation request is invalid. Reopen the Webhook before rotating its credential.",
  webhook_authentication_unavailable: "This deployment does not support this Webhook authentication method. Select an available method.",
  webhook_not_found: "This Webhook is unavailable. Refresh Automations.",
  webhook_rotation_superseded: "A newer credential replaced this rotation. Start a new rotation if needed.",
  invalid_connector_trigger: "Check the connected account, event configuration and destination.",
  invalid_trigger_config: "Event configuration must be a JSON object.",
  connector_trigger_unavailable: "Could not subscribe to app events. Check account authorization and event configuration.",
  connector_trigger_not_allowed: "This event is unavailable for the selected account. Choose an allowed event.",
  connector_trigger_not_found: "This subscription is unavailable. Refresh Automations.",
  connector_trigger_conflict: "This event subscription already exists or changed. Review the current subscriptions.",
  connector_trigger_disabled_locally: "The subscription is disabled locally. Check Composio to confirm remote cleanup.",
  connector_trigger_change_in_progress: "This account's event subscriptions are being updated. Try again shortly.",
  connector_trigger_creation_superseded: "This subscription was updated. Refresh Automations to see its current state.",
  connector_trigger_creation_outcome_unknown: "The remote subscription outcome is unknown. Check the subscription in Composio.",
};

const requestMessages: Record<number, string> = {
  400: "The request is invalid. Check your input and try again.",
  401: "Sign-in failed or expired. Refresh and check your access.",
  403: "Your account cannot perform this action. Check its permissions.",
  404: "The requested item is unavailable. Refresh the list or check your access.",
  408: "The request timed out. Refresh to check whether your last action took effect.",
  409: "The item changed or this action was already submitted. Refresh to check its current state.",
  413: errors.request_too_large,
  415: errors.unsupported_media_type,
  429: "Too many requests. Wait a moment and try again.",
};
const unexpectedError = "Could not complete the action. Refresh and check its current state before trying again.";

export class ChatError extends Error {
  constructor(readonly status: number, readonly code: string) {
    super((Object.hasOwn(errors, code) ? errors[code] : undefined)
      ?? requestMessages[status] ?? (status >= 500 ? errors.internal_error : unexpectedError));
  }
}

// Only messages composed by the application are suitable for display as-is.
export class UserInputError extends Error {}

export function errorMessage(error: unknown): string {
  return error instanceof ChatError || error instanceof UserInputError ? error.message : unexpectedError;
}

export async function readJson<T>(response: Response, signal?: AbortSignal): Promise<T> {
  const result: unknown = await response.json().catch(() => undefined);
  signal?.throwIfAborted();
  if (!result || typeof result !== "object") throw new ChatError(502, "invalid_response");
  return result as T;
}

export async function request(path: string, { method = "GET", body, signal, headers }: {
  method?: string; body?: object; signal?: AbortSignal; headers?: Record<string, string>;
} = {}) {
  const data = body instanceof Blob ? body : body ? JSON.stringify(body) : undefined;
  const contentType = body instanceof Blob ? "application/octet-stream" : "application/json";
  const response = await fetch(path, { method, signal, headers: body ? { ...headers, "content-type": contentType } : headers,
    body: data,
  }).catch((error: unknown) => {
    if (error instanceof TypeError) throw new ChatError(0, "network_offline");
    throw error;
  });
  if (!response.ok) {
    const result = await response.json().catch(() => null) as { error?: unknown } | null;
    signal?.throwIfAborted();
    const code = typeof result?.error === "string" ? result.error : "request_failed";
    throw new ChatError(response.status, code);
  }
  return response;
}

export async function api<T = void>(path: string, body?: object, method = body === undefined ? "GET" : "POST"): Promise<T> {
  const response = await request(path, { method, body });
  return response.status === 204 ? undefined as T : await readJson<T>(response);
}

let noticeTimer: ReturnType<typeof setTimeout> | undefined;
export function notice(message: string) {
  const node = $("#notice");
  const dialog = [...document.querySelectorAll<HTMLDialogElement>("dialog[open]")].at(-1);
  (dialog ?? document.body).append(node);
  node.textContent = message;
  node.hidden = false;
  clearTimeout(noticeTimer);
  noticeTimer = setTimeout(() => { node.hidden = true; }, 5_500);
}

export function noticeError(error: unknown) {
  notice(errorMessage(error));
}

export function avatar(name: string, kind: "bot" | "user" | "group" | "app" = "bot", source?: string) {
  const colors = ["plum", "mint", "amber", "sky", "rose"];
  const index = Array.from(name).reduce((sum, char) => sum + char.codePointAt(0)!, 0) % colors.length;
  const glyph = kind === "group" ? "#" : Array.from(name.trim())[0]?.toUpperCase() ?? "?";
  return `<span class="avatar ${colors[index]} ${kind}" aria-hidden="true">${source ? `<img src="${h(source)}" alt="">` : h(glyph)}</span>`;
}

export function controls(title: string, content: string, element = $("#sheet", document) as HTMLDialogElement) {
  if (element.contains($("#notice"))) document.body.append($("#notice"));
  const id = `${element.id}-title`;
  element.innerHTML = `<header class="sheet-heading"><h2 id="${id}">${h(title)}</h2><button type="button" class="icon-button" data-close aria-label="Close">×</button></header>${content}`;
  element.querySelector("[data-close]")?.addEventListener("click", () => element.close());
  if (!element.open) element.showModal();
  return element;
}

export function formValues(form: HTMLFormElement) {
  const data = new FormData(form);
  return (name: string) => String(data.get(name) ?? "").trim();
}

type PendingSubmission = { fingerprint: string; key: string; conversationId?: string };

export class PendingSubmissions {
  private entries = new Map<string, Omit<PendingSubmission, "fingerprint">>();

  constructor(private storageKey: string) {
    try {
      const entries = JSON.parse(sessionStorage.getItem(storageKey) ?? "[]") as [string, PendingSubmission | string][];
      for (const [fingerprint, stored] of entries) {
        const entry = typeof stored === "string" ? { key: stored } : stored;
        if (/^[a-f0-9]{64}$/.test(fingerprint) && /^[a-f0-9-]{36}$/.test(entry?.key)) this.entries.set(fingerprint, entry);
      }
    } catch { /* Retry keys still work in memory when session storage is unavailable. */ }
  }

  async prepare(fields: readonly unknown[]): Promise<PendingSubmission> {
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify(fields)));
    const fingerprint = Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
    const existing = this.entries.get(fingerprint);
    if (existing) return { ...existing, fingerprint };
    const submission = { fingerprint, key: crypto.randomUUID() };
    this.save(submission);
    return submission;
  }

  save({ fingerprint, ...entry }: PendingSubmission): void {
    this.entries.set(fingerprint, entry);
    this.persist();
  }

  complete({ fingerprint, key }: PendingSubmission): void {
    if (this.entries.get(fingerprint)?.key !== key) return;
    this.entries.delete(fingerprint);
    this.persist();
  }

  clear(): void {
    this.entries.clear();
    this.persist();
  }

  private persist(): void {
    try {
      if (this.entries.size) sessionStorage.setItem(this.storageKey, JSON.stringify([...this.entries]));
      else sessionStorage.removeItem(this.storageKey);
    } catch { /* Retry keys still work in memory when session storage is unavailable. */ }
  }
}

export async function submitted(form: HTMLFormElement, action: () => Promise<unknown>) {
  const submit = form.querySelector<HTMLButtonElement>('button[type="submit"]');
  if (submit?.disabled) return;
  if (submit) submit.disabled = true;
  try { await action(); } catch (error) { noticeError(error); }
  finally { if (submit) submit.disabled = false; }
}

export function choiceOptions(items: { id: string; name: string }[], initial = "") {
  return initial + items.map(({ id, name }) => `<option value="${h(id)}">${h(name)}</option>`).join("");
}

export type EventFeed = { close(): void };
export type FeedStatus = "connected" | "reconnecting" | "offline" | "unavailable";

type LocalSub = {
  path: string;
  cursor: number;
  receive: (event: { id: number }) => void;
  status: (state: FeedStatus, reconnected?: boolean) => void;
  open: boolean;
  connectedBefore: boolean;
  lastStatus?: FeedStatus;
};

type HubMessage =
  | { type: "hello"; tabId: string }
  | { type: "leader"; tabId: string; state: "connected" | "reconnecting" | "offline"; ping?: boolean }
  | { type: "pong"; tabId: string }
  | { type: "request_sync"; tabId: string }
  | { type: "sync"; tabId: string; subs: { path: string; cursor: number }[] }
  | { type: "event"; tabId: string; path: string; event: { id: number } }
  | { type: "status"; tabId: string; to?: string; status: "connected" | "reconnecting" | "offline"; reconnected: boolean; paths?: string[] }
  | { type: "unavailable"; tabId: string; path: string }
  | { type: "bye"; tabId: string };

export type EventHubEnv = {
  EventSource?: typeof EventSource;
  BroadcastChannel?: typeof BroadcastChannel;
  origin?: string;
  isOnline?: () => boolean;
  onOnline?: (fn: () => void) => () => void;
  onOffline?: (fn: () => void) => () => void;
  onPageHide?: (fn: () => void) => () => void;
  onVisibilityVisible?: (fn: () => void) => () => void;
  tabId?: string;
  discoveryMs?: number;
  debounceMs?: number;
  heartbeatMs?: number;
  leaderTimeoutMs?: number;
  followerTimeoutMs?: number;
};

export type EventHub = {
  observe<T extends { id: number }>(
    path: string,
    after: number,
    receive: (event: T) => void,
    status: (state: FeedStatus, reconnected?: boolean) => void,
  ): EventFeed;
  isLeader(): boolean;
  destroy(): void;
};

function tabHash(id: string): number {
  let value = 0;
  for (let i = 0; i < id.length; i++) value = (value * 31 + id.charCodeAt(i)) >>> 0;
  return value;
}

export function createEventHub(muxPath: string, env: EventHubEnv = {}): EventHub {
  const ES = env.EventSource ?? globalThis.EventSource;
  const BC = env.BroadcastChannel ?? (typeof BroadcastChannel === "function" ? BroadcastChannel : undefined);
  const origin = env.origin ?? (typeof window !== "undefined" ? window.location.origin : "http://127.0.0.1");
  const isOnline = env.isOnline ?? (() => (typeof navigator !== "undefined" ? navigator.onLine : true));
  const tabId = env.tabId ?? (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
    ? crypto.randomUUID()
    : `${Date.now()}-${Math.random().toString(36).slice(2)}`);
  const discoveryMs = env.discoveryMs ?? 60;
  const debounceMs = env.debounceMs ?? 20;
  const heartbeatMs = env.heartbeatMs ?? 1500;
  const leaderTimeoutMs = env.leaderTimeoutMs ?? 4500;
  const followerTimeoutMs = env.followerTimeoutMs ?? 15000;

  let destroyed = false;
  let leader = false;
  let leaderId: string | null = null;
  let leaderLastSeen = 0;
  let currentSource: EventSource | undefined;
  let sourceConnected = false;
  let needsReconnectNotify = false;
  let failedOpens = 0;
  let heartbeatCount = 0;

  let electionTimer: ReturnType<typeof setTimeout> | undefined;
  let syncTimer: ReturnType<typeof setTimeout> | undefined;
  let retryTimer: ReturnType<typeof setTimeout> | undefined;
  let heartbeatTimer: ReturnType<typeof setInterval> | undefined;

  const localSubs = new Map<string, Set<LocalSub>>();
  const remoteTabs = new Map<string, { subs: Map<string, number>; lastSeen: number }>();
  const activeChannels = new Map<string, number>();

  const channel = BC ? new BC(`hyperbot:events:${muxPath}`) : undefined;

  function post(message: HubMessage) {
    if (!channel || destroyed) return;
    try { channel.postMessage(message); } catch { /* Channel may already be closed during unload. */ }
  }

  function emitStatus(sub: LocalSub, next: FeedStatus, reconnected = false) {
    if (!sub.open) return;
    if (next === "connected") {
      if (!reconnected && sub.connectedBefore && sub.lastStatus === "connected") return;
      sub.connectedBefore = true;
      sub.lastStatus = "connected";
      sub.status("connected", reconnected);
      return;
    }
    if (next === "unavailable") {
      sub.lastStatus = "unavailable";
      sub.status("unavailable");
      return;
    }
    if (sub.lastStatus === next) return;
    sub.lastStatus = next;
    sub.status(next);
  }

  function localSummary(): { path: string; cursor: number }[] {
    const result: { path: string; cursor: number }[] = [];
    for (const [path, subs] of localSubs) {
      let min = Infinity;
      for (const sub of subs) if (sub.open && sub.cursor < min) min = sub.cursor;
      if (min !== Infinity) result.push({ path, cursor: min });
    }
    return result;
  }

  function currentLeaderState(): "connected" | "reconnecting" | "offline" {
    if (!isOnline()) return "offline";
    return sourceConnected ? "connected" : "reconnecting";
  }

  function closeSource() {
    clearTimeout(retryTimer);
    retryTimer = undefined;
    const old = currentSource;
    currentSource = undefined;
    sourceConnected = false;
    activeChannels.clear();
    old?.close();
  }

  function desiredChannels(): Map<string, number> {
    const desired = new Map<string, number>();
    for (const { path, cursor } of localSummary()) {
      const prev = desired.get(path);
      if (prev === undefined || cursor < prev) desired.set(path, cursor);
    }
    for (const { subs } of remoteTabs.values()) {
      for (const [path, cursor] of subs) {
        const prev = desired.get(path);
        if (prev === undefined || cursor < prev) desired.set(path, cursor);
      }
    }
    return desired;
  }

  function notifyLocalStatus(state: "connected" | "reconnecting" | "offline", reconnected: boolean, paths?: readonly string[]) {
    const allowed = paths ? new Set(paths) : undefined;
    for (const [path, subs] of localSubs) {
      if (allowed && !allowed.has(path)) continue;
      for (const sub of [...subs]) emitStatus(sub, state, reconnected);
    }
  }

  function deliverLocalEvent(path: string, event: { id: number }) {
    const subs = localSubs.get(path);
    if (!subs) return;
    for (const sub of [...subs]) {
      if (!sub.open || event.id <= sub.cursor) continue;
      sub.cursor = event.id;
      sub.receive(event);
    }
  }

  function markLocalUnavailable(path: string) {
    const subs = localSubs.get(path);
    if (!subs) return;
    for (const sub of [...subs]) {
      if (!sub.open) continue;
      sub.open = false;
      subs.delete(sub);
      emitStatus(sub, "unavailable");
    }
    if (!subs.size) localSubs.delete(path);
  }

  function openSource(desired: Map<string, number>) {
    clearTimeout(retryTimer);
    retryTimer = undefined;
    if (destroyed || !leader || !isOnline()) return;
    if (!desired.size) {
      closeSource();
      return;
    }
    const old = currentSource;
    currentSource = undefined;
    sourceConnected = false;
    old?.close();

    const sorted = [...desired.entries()].sort(([a], [b]) => a.localeCompare(b));
    const url = new URL(muxPath, origin);
    for (const [path, cursor] of sorted) url.searchParams.append("sub", `${path}|${cursor}`);

    activeChannels.clear();
    for (const [path, cursor] of sorted) activeChannels.set(path, cursor);

    const source = new ES(url);
    currentSource = source;

    source.onopen = () => {
      if (currentSource !== source) return;
      const reconnected = needsReconnectNotify || failedOpens > 0;
      needsReconnectNotify = false;
      failedOpens = 0;
      sourceConnected = true;
      const paths = [...activeChannels.keys()];
      notifyLocalStatus("connected", reconnected, paths);
      post({ type: "status", tabId, status: "connected", reconnected, paths });
    };

    source.onerror = () => {
      if (currentSource !== source) return;
      sourceConnected = false;
      needsReconnectNotify = true;
      notifyLocalStatus("reconnecting", false);
      post({ type: "status", tabId, status: "reconnecting", reconnected: false });
      if (currentSource === source && source.readyState === ES.CLOSED) {
        retryTimer = setTimeout(() => {
          if (!destroyed && leader && isOnline()) openSource(desiredChannels());
        }, 500 * 2 ** Math.min(failedOpens++, 4));
      }
    };

    source.addEventListener("channel_unavailable", (raw) => {
      if (currentSource !== source) return;
      const { channel: unavailablePath } = JSON.parse((raw as MessageEvent).data) as { channel: string };
      activeChannels.delete(unavailablePath);
      for (const tab of remoteTabs.values()) tab.subs.delete(unavailablePath);
      markLocalUnavailable(unavailablePath);
      post({ type: "unavailable", tabId, path: unavailablePath });
    });

    source.onmessage = ({ data }) => {
      if (currentSource !== source) return;
      const { channel: eventPath, event } = JSON.parse(data) as { channel: string; event: { id: number } };
      const known = activeChannels.get(eventPath) ?? 0;
      if (event.id > known) activeChannels.set(eventPath, event.id);
      for (const tab of remoteTabs.values()) {
        const remoteCursor = tab.subs.get(eventPath);
        if (remoteCursor !== undefined && event.id > remoteCursor) tab.subs.set(eventPath, event.id);
      }
      deliverLocalEvent(eventPath, event);
      post({ type: "event", tabId, path: eventPath, event });
    };
  }

  function reconcileSource(force = false) {
    clearTimeout(syncTimer);
    syncTimer = undefined;
    if (destroyed || !leader) return;
    if (!isOnline()) {
      closeSource();
      return;
    }
    const desired = desiredChannels();
    if (!desired.size) {
      closeSource();
      return;
    }
    let changed = force || !currentSource || desired.size !== activeChannels.size;
    if (!changed) {
      for (const [path, cursor] of desired) {
        const activeCursor = activeChannels.get(path);
        if (activeCursor === undefined || cursor < activeCursor) {
          changed = true;
          break;
        }
      }
    }
    if (changed) {
      openSource(desired);
      return;
    }
    if (sourceConnected) {
      // One debounce window can contain multiple tabs joining existing channels.
      // Each tab filters by path and ignores duplicate connected notifications.
      const paths = [...desired.keys()];
      notifyLocalStatus("connected", false, paths);
      if (remoteTabs.size) post({ type: "status", tabId, status: "connected", reconnected: false, paths });
    }
  }

  function scheduleReconcile(force = false) {
    if (destroyed || !leader) return;
    if (force) {
      reconcileSource(true);
      return;
    }
    if (!syncTimer) {
      syncTimer = setTimeout(() => reconcileSource(), debounceMs);
    }
  }

  function becomeLeader(fromFailover = false) {
    if (destroyed || leader) return;
    clearTimeout(electionTimer);
    electionTimer = undefined;
    leader = true;
    leaderId = tabId;
    leaderLastSeen = Date.now();
    if (fromFailover) needsReconnectNotify = true;
    post({ type: "leader", tabId, state: currentLeaderState() });
    post({ type: "request_sync", tabId });
    scheduleReconcile();
  }

  function stepDown(newLeaderId: string) {
    leader = false;
    leaderId = newLeaderId;
    leaderLastSeen = Date.now();
    remoteTabs.clear();
    clearTimeout(syncTimer);
    syncTimer = undefined;
    closeSource();
    post({ type: "sync", tabId, subs: localSummary() });
  }

  function scheduleElection(delayMs: number, fromFailover = false) {
    if (destroyed || leader) return;
    clearTimeout(electionTimer);
    electionTimer = setTimeout(() => {
      electionTimer = undefined;
      if (!destroyed && !leader && !leaderId) becomeLeader(fromFailover);
    }, delayMs);
  }

  function startDiscovery(fromFailover = false) {
    if (destroyed || leader) return;
    if (!channel) {
      becomeLeader(fromFailover);
      return;
    }
    post({ type: "hello", tabId });
    const delay = fromFailover ? Math.max(15, Math.min(60, Math.round(discoveryMs / 2))) + (tabHash(tabId) % 40) : discoveryMs;
    scheduleElection(delay, fromFailover);
  }

  function pushFollowerSync() {
    if (destroyed || leader) return;
    if (leaderId) {
      post({ type: "sync", tabId, subs: localSummary() });
    } else if (localSubs.size > 0 && !electionTimer) {
      startDiscovery(false);
    }
  }

  if (channel) {
    channel.onmessage = ({ data }: MessageEvent<HubMessage>) => {
      if (destroyed || !data || data.tabId === tabId) return;
      switch (data.type) {
        case "hello":
          if (leader) {
            post({ type: "leader", tabId, state: currentLeaderState() });
          }
          break;
        case "leader":
          if (leader) {
            if (data.tabId < tabId) stepDown(data.tabId);
            else post({ type: "leader", tabId, state: currentLeaderState() });
          } else {
            const changedLeader = leaderId !== data.tabId;
            leaderId = data.tabId;
            leaderLastSeen = Date.now();
            clearTimeout(electionTimer);
            electionTimer = undefined;
            if (changedLeader) post({ type: "sync", tabId, subs: localSummary() });
            if (data.ping) post({ type: "pong", tabId });
            if (data.state === "offline" && !isOnline()) notifyLocalStatus("offline", false);
          }
          break;
        case "pong":
          if (leader) {
            const entry = remoteTabs.get(data.tabId);
            if (entry) entry.lastSeen = Date.now();
          }
          break;
        case "request_sync":
          if (!leader && data.tabId === leaderId) {
            post({ type: "sync", tabId, subs: localSummary() });
          }
          break;
        case "sync":
          if (leader) {
            const next = new Map<string, number>();
            for (const { path, cursor } of data.subs) next.set(path, cursor);
            if (next.size) remoteTabs.set(data.tabId, { subs: next, lastSeen: Date.now() });
            else remoteTabs.delete(data.tabId);
            scheduleReconcile();
          }
          break;
        case "event":
          if (!leader) deliverLocalEvent(data.path, data.event);
          break;
        case "status":
          if (!leader && (!data.to || data.to === tabId)) {
            notifyLocalStatus(data.status, data.reconnected, data.paths);
          }
          break;
        case "unavailable":
          if (!leader) markLocalUnavailable(data.path);
          break;
        case "bye":
          if (leader) {
            if (remoteTabs.delete(data.tabId)) scheduleReconcile();
          } else if (leaderId === data.tabId) {
            leaderId = null;
            if (localSubs.size > 0) startDiscovery(true);
          }
          break;
      }
    };
  }

  heartbeatTimer = setInterval(() => {
    if (destroyed) return;
    const now = Date.now();
    if (leader) {
      heartbeatCount += 1;
      const ping = remoteTabs.size > 0 && heartbeatCount % 3 === 0;
      post({ type: "leader", tabId, state: currentLeaderState(), ping });
      let pruned = false;
      for (const [remoteId, info] of remoteTabs) {
        if (now - info.lastSeen > followerTimeoutMs) {
          remoteTabs.delete(remoteId);
          pruned = true;
        }
      }
      if (pruned) scheduleReconcile();
    } else if (leaderId && now - leaderLastSeen > leaderTimeoutMs) {
      leaderId = null;
      if (localSubs.size > 0) startDiscovery(true);
    }
  }, heartbeatMs);

  function handleOffline() {
    needsReconnectNotify = true;
    if (leader) closeSource();
    notifyLocalStatus("offline", false);
  }

  function handleOnline() {
    if (leader) scheduleReconcile(true);
    else if (!leaderId && localSubs.size > 0) startDiscovery(true);
  }

  function handleVisible() {
    if (!leader && leaderId && Date.now() - leaderLastSeen > leaderTimeoutMs && localSubs.size > 0) {
      leaderId = null;
      startDiscovery(true);
    }
  }

  const cleanups: (() => void)[] = [];
  if (env.onOffline) cleanups.push(env.onOffline(handleOffline));
  else if (typeof window !== "undefined") {
    window.addEventListener("offline", handleOffline);
    cleanups.push(() => window.removeEventListener("offline", handleOffline));
  }
  if (env.onOnline) cleanups.push(env.onOnline(handleOnline));
  else if (typeof window !== "undefined") {
    window.addEventListener("online", handleOnline);
    cleanups.push(() => window.removeEventListener("online", handleOnline));
  }
  if (env.onPageHide) cleanups.push(env.onPageHide(() => destroy()));
  else if (typeof window !== "undefined") {
    const onHide = () => destroy();
    window.addEventListener("pagehide", onHide);
    cleanups.push(() => window.removeEventListener("pagehide", onHide));
  }
  if (env.onVisibilityVisible) cleanups.push(env.onVisibilityVisible(handleVisible));
  else if (typeof document !== "undefined") {
    const onVis = () => { if (document.visibilityState === "visible") handleVisible(); };
    document.addEventListener("visibilitychange", onVis);
    cleanups.push(() => document.removeEventListener("visibilitychange", onVis));
  }

  function destroy() {
    if (destroyed) return;
    destroyed = true;
    clearTimeout(electionTimer);
    clearTimeout(syncTimer);
    clearTimeout(retryTimer);
    clearInterval(heartbeatTimer);
    closeSource();
    if (channel) {
      try { channel.postMessage({ type: "bye", tabId } satisfies HubMessage); } catch { /* ignore */ }
      try { channel.close(); } catch { /* ignore */ }
    }
    for (const cleanup of cleanups) cleanup();
    cleanups.length = 0;
    localSubs.clear();
    remoteTabs.clear();
  }

  function observe<T extends { id: number }>(
    path: string,
    after: number,
    receive: (event: T) => void,
    status: (state: FeedStatus, reconnected?: boolean) => void,
  ): EventFeed {
    const sub: LocalSub = {
      path,
      cursor: after,
      receive: receive as (event: { id: number }) => void,
      status,
      open: true,
      connectedBefore: false,
    };
    let set = localSubs.get(path);
    if (!set) {
      set = new Set();
      localSubs.set(path, set);
    }
    set.add(sub);

    if (!isOnline()) {
      emitStatus(sub, "offline");
    } else if (leader) {
      scheduleReconcile();
    } else {
      pushFollowerSync();
    }

    return {
      close() {
        if (!sub.open) return;
        sub.open = false;
        const current = localSubs.get(path);
        if (current) {
          current.delete(sub);
          if (!current.size) localSubs.delete(path);
        }
        if (leader) scheduleReconcile();
        else pushFollowerSync();
      },
    };
  }

  return { observe, isLeader: () => leader, destroy };
}

let defaultEventHub: EventHub | undefined;
let defaultMuxPath: string | undefined;

export function configureEventStream(muxPath: string) {
  if (defaultMuxPath === muxPath && defaultEventHub) return;
  defaultEventHub?.destroy();
  defaultMuxPath = muxPath;
  defaultEventHub = createEventHub(muxPath);
}

export function observeEvents<T extends { id: number }>(path: string, after: number,
  receive: (event: T) => void, status: (state: FeedStatus, reconnected?: boolean) => void): EventFeed {
  if (defaultEventHub) return defaultEventHub.observe(path, after, receive, status);

  let open = true;
  let connectedBefore = false;
  let cursor = after;
  let current: EventSource | undefined;
  let retry: ReturnType<typeof setTimeout> | undefined;
  let failedOpens = 0;

  function connect() {
    clearTimeout(retry);
    if (!open || !navigator.onLine) return;
    current?.close();
    const url = new URL(path, window.location.origin);
    url.searchParams.set("cursor", String(cursor));
    const source = new EventSource(url);
    current = source;
    source.onopen = () => {
      if (current !== source) return;
      // A consumer's HTTP refresh may have failed after it received an event.
      const reconnected = connectedBefore || failedOpens > 0;
      connectedBefore = true;
      failedOpens = 0;
      status("connected", reconnected);
    };
    source.onerror = () => {
      if (current !== source) return;
      status("reconnecting");
      // EventSource only retries on its own while CONNECTING. An HTTP gateway error can close it.
      if (current === source && source.readyState === EventSource.CLOSED) {
        retry = setTimeout(connect, 500 * 2 ** Math.min(failedOpens++, 4));
      }
    };
    source.addEventListener("unavailable", () => { if (current === source) { close(); status("unavailable"); } });
    source.onmessage = ({ data }) => {
      if (current !== source) return;
      const event = JSON.parse(data) as T;
      if (event.id <= cursor) return;
      cursor = event.id;
      receive(event);
    };
  }

  function offline() {
    clearTimeout(retry);
    current?.close();
    current = undefined;
    status("offline");
  }

  function close() {
    open = false;
    clearTimeout(retry);
    current?.close();
    current = undefined;
    window.removeEventListener("offline", offline);
    window.removeEventListener("online", connect);
  }

  window.addEventListener("offline", offline);
  window.addEventListener("online", connect);
  if (navigator.onLine) connect(); else offline();
  return { close };
}
