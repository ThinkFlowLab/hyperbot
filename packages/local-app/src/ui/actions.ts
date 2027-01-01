import { gmailSearchTool, proposeBotTool, requestConnectorTool, type ConnectorUse, type ActionRequest, type Artifact, type ArtifactPreview, type ArtifactReference, type ExpiredApprovalSummary, type Run, type RunFailureStage } from "@hyperbot/contracts";
import { $, ChatError, controls, errorMessage, h, readJson, request, segment, UserInputError } from "./view.js";

export function connectorTitle({ source, toolkit, accountLabel, revoked }: ConnectorUse) {
  if (source === "hyperbot_mcp") return "Hyperbot MCP";
  const name = toolkit === "gmail" ? "Gmail" : toolkit === "github" || toolkit?.startsWith("github_native")
    ? "GitHub" : toolkit?.replaceAll("_", " ");
  return [name, "Hyperbot connector", accountLabel, revoked && "Access revoked"].filter(Boolean).join(" · ");
}

export function connectorActionName(toolkit: string, slug: string) {
  const prefix = toolkit.toUpperCase() + "_";
  const name = slug.startsWith(prefix) ? slug.slice(prefix.length) : slug;
  const words = name.replaceAll("_", " ").toLowerCase();
  return words.charAt(0).toUpperCase() + words.slice(1);
}

function connectorReview(action: ActionRequest) {
  const match = /^use_([a-z0-9][a-z0-9_-]*)_tool$/.exec(action.toolName);
  const toolkit = match?.[1] ?? (action.toolName.startsWith("GITHUB_") ? "github" : undefined);
  const slug = match ? action.parameters.slug : action.toolName;
  if (!toolkit || typeof slug !== "string" || !/^[A-Z][A-Z0-9_]{0,255}$/.test(slug)) return;
  const args = match ? action.parameters.arguments : action.parameters;
  if (!args || typeof args !== "object" || Array.isArray(args)) return;
  const { owner, repo, issue_number, pull_number } = args as Record<string, unknown>;
  const github = toolkit === "github";
  const number = issue_number ?? pull_number;
  const target = github && typeof owner === "string" && typeof repo === "string"
    ? `<p>${h(owner)}/${h(repo)}${Number.isSafeInteger(number) ? " #" + h(number) : ""}</p>` : "";
  return `<p class="tool-name">${h(github ? "GitHub" : toolkit)} · ${h(connectorActionName(toolkit, slug))}</p>
    ${target}<small>${h(slug)}</small><pre>${h(JSON.stringify(args, null, 2))}</pre>`;
}

function approvalDetails(action: ActionRequest, botName: string) {
  const schedule = action.kind === "approval" && action.toolName === "schedule_follow_up";
  let details = `<div class="tool-name">${h(action.toolName)}</div><pre>${h(JSON.stringify(action.parameters, null, 2))}</pre>`;
  if (action.kind === "approval" && action.connectionId) details = connectorReview(action) ?? details;
  if (action.toolName === "local_bash") details = `<p class="tool-name">Run a command · ${action.parameters.mode === "read-only" ? "Read only" : "Workspace write"}</p><pre>${h(action.parameters.command)}</pre>`;
  if (action.toolName === "local_apply_patch") details = `<p class="tool-name">Edit workspace files</p><pre>${h(action.parameters.patch)}</pre>
    ${action.parameters.verify ? `<p>Then run</p><pre>${h(action.parameters.verify)}</pre>` : ""}`;
  if (action.toolName === "export_local_file") details = `<p class="tool-name">Export a workspace file</p><pre>${h(action.parameters.path)}</pre>
    ${action.parameters.name ? `<p>Download as ${h(action.parameters.name)}</p>` : ""}`;
  if (action.toolName === "save_text_artifact") details = `<p class="tool-name">Write file · ${h(action.parameters.name)}</p><pre>${h(action.parameters.text)}</pre>`;
  if (action.toolName === "computer_export_file") details = `<p class="tool-name">From ${h(botName)} 's computer as a private artifact</p><pre>${h(action.parameters.path)}</pre>`;
  if (action.toolName === "computer_stage_artifact") details = `<p class="tool-name">Copy attachment to ${h(botName)} 's computer</p>
    <p>${h(action.inputArtifact?.name ?? "task attachment")}</p>`;
  if (schedule) {
    const { name, startAtLocal, timeZone, cadence, instruction, readApps } = action.parameters;
    details = `<p><strong>${h(name)}</strong></p><p>${h(String(startAtLocal).replace("T", " "))} · ${h(timeZone)} · ${h(cadence)}</p><pre>${h(instruction)}</pre>`;
    if (Array.isArray(readApps) && readApps.length) {
      details += `<p><strong>Allow verified reads on each run</strong> · ${h(readApps.join(", "))}</p><p>Writes require separate approval.</p>`;
    }
  }
  if (action.toolName === "computer_browser_fill_secret") {
    details = `<p>Fill ${h(action.parameters.field)} for <strong>${h(action.parameters.label)}</strong></p>
    <p>Website <bdi>${h(action.parameters.origin)}</bdi></p>`;
  }
  return details;
}

export function actionCopyPayload(action: ActionRequest): string {
  if (action.toolName === "save_text_artifact" && typeof action.parameters.text === "string") return action.parameters.text;
  if (action.toolName === "schedule_follow_up" && typeof action.parameters.instruction === "string") return action.parameters.instruction;
  if (action.toolName === "computer_export_file" && typeof action.parameters.path === "string") return action.parameters.path;
  const match = /^use_([a-z0-9][a-z0-9_-]*)_tool$/.exec(action.toolName);
  const args = match ? action.parameters.arguments : action.parameters;
  if (args && typeof args === "object" && !Array.isArray(args)) {
    const body = (args as Record<string, unknown>).body;
    if (typeof body === "string" && body.trim()) return body;
    return JSON.stringify(args, null, 2);
  }
  return JSON.stringify(action.parameters, null, 2);
}

export function expiredApprovalCard(summary: ExpiredApprovalSummary, botName: string, registerCopy: (key: string, text: string) => string) {
  if (!summary.actions.length) return "";
  const items = summary.actions.map((action) => {
    let details = approvalDetails(action, botName);
    if (action.connector) details = `<p class="tool-name">${h(connectorTitle(action.connector))}</p>` + details;
    const copyKey = registerCopy(`expired:${action.id}`, actionCopyPayload(action));
    return `<div class="expired-approval-item" data-expired-action-id="${h(action.id)}">${details}
      <div class="actions"><button type="button" data-cmd="copy-expired-approval" data-copy-key="${h(copyKey)}"
        aria-label="Copy saved payload">Copy</button></div></div>`;
  }).join("");
  return `<section class="action-card expired-approval-card" data-expired-approval="${h(summary.runId)}"
    aria-label="Expired approval"><h3>Expired approval · saved payload</h3>${items}</section>`;
}

const choiceLetter = (index: number) => String.fromCharCode(65 + index);

function answerChoices(action: ActionRequest, options: string[]) {
  const allowOther = action.toolName === "ask_user" && action.parameters.allowOther !== false;
  if (!allowOther) return `<div class="actions">${options.map((text) =>
    `<button type="button" data-cmd="resolve" data-id="${h(action.id)}" data-decision="answer" data-answer="${h(text)}">${h(text)}</button>`).join("")}</div>`;
  return `<div class="choices" role="group" aria-label="Answer choices">${options.map((text, index) =>
    `<button type="button" class="choice" data-cmd="resolve" data-id="${h(action.id)}" data-decision="answer" data-answer="${h(text)}"><span class="choice-letter" aria-hidden="true">${choiceLetter(index)}</span><span>${h(text)}</span></button>`).join("")}
    <form class="inline-form answer-form choice choice-other" data-id="${h(action.id)}"><span class="choice-letter" aria-hidden="true">${choiceLetter(options.length)}</span><input name="answer" maxlength="2000" required aria-label="Something else" placeholder="Something else"><button type="submit">Submit answer</button></form></div>`;
}

const defaultProposedBotTools = ["ask_user", "save_text_artifact"] as const;

function proposeBotCard(action: ActionRequest, botName: string, availableTools: readonly string[], allowPersonalCapture: boolean) {
  const name = typeof action.parameters.name === "string" ? action.parameters.name : "";
  const instructions = typeof action.parameters.instructions === "string" ? action.parameters.instructions : "";
  const hasProposedTools = Array.isArray(action.parameters.enabledTools);
  const proposedTools = hasProposedTools
    ? (action.parameters.enabledTools as unknown[]).filter((tool): tool is string => typeof tool === "string")
    : [];
  const toolChoices = availableTools.length
    ? [...availableTools, ...proposedTools.filter((tool) => !availableTools.includes(tool))]
    : [...new Set(proposedTools)];
  const selectedTools = new Set(hasProposedTools
    ? proposedTools
    : defaultProposedBotTools.filter((tool) => toolChoices.includes(tool)));
  const showPersonalCapture = allowPersonalCapture || typeof action.parameters.personalCapture === "boolean";
  const personalCapture = typeof action.parameters.personalCapture === "boolean" ? action.parameters.personalCapture : true;
  return `<section class="action-card propose-bot-card" data-action-id="${h(action.id)}"
    aria-label="Create Bot proposal" tabindex="-1"><h3>Create Bot</h3>
    <p>${h(botName)} proposes creating a new Bot. Review or edit the details before creating.</p>
    <form class="propose-bot-form" data-id="${h(action.id)}">
      <label>Name<input name="name" required maxlength="100" autocomplete="off" value="${h(name)}"></label>
      <label>Instructions <span class="muted">(optional)</span><textarea name="instructions" rows="4" maxlength="4000" placeholder="Leave blank for default instructions">${h(instructions)}</textarea></label>
      ${toolChoices.length ? `<fieldset class="propose-bot-tools"><legend>Tools</legend><div class="starter-grid">${toolChoices.map((tool) => `<label class="inline-form">
        <input type="checkbox" name="enabledTools" value="${h(tool)}"${selectedTools.has(tool) ? " checked" : ""}>${h(tool)}</label>`).join("")}</div></fieldset>` : ""}
      ${showPersonalCapture ? `<label class="inline-form"><input type="checkbox" name="personalCapture"${personalCapture ? " checked" : ""}>Learn preferences while this Bot is private</label>` : ""}
      <div class="actions">
        <button type="submit" class="primary">Create Bot</button>
        <button type="button" data-cmd="resolve" data-id="${h(action.id)}" data-decision="deny">Decline</button>
      </div>
    </form></section>`;
}

export function actionCard(action: ActionRequest, botName: string, {
  reviewGmail = false, reviewConnectors = false, reviewRules = false,
  availableTools = [] as readonly string[], allowPersonalCapture = false,
} = {}) {
  if (action.toolName === proposeBotTool) return proposeBotCard(action, botName, availableTools, allowPersonalCapture);
  if (action.toolName === requestConnectorTool) return `<section class="action-card" data-action-id="${h(action.id)}"
    aria-label="Connect an app" tabindex="-1"><h3>Connect an app</h3>
    <p>${h(botName)} requests a connection to <strong>${h(action.parameters.toolkit)}</strong>.
      Authorize in Connected apps, then choose Continue chat. Already connected? Choose Connected here. Never paste keys into chat.</p>
    <div class="actions">${reviewConnectors ? `<button type="button" class="primary" data-cmd="connections"
      data-id="${h(action.id)}" data-request-app="${h(action.parameters.toolkit)}">Open Connected apps</button>` : ""}
    ${["Connected", "Decline"].map(answer => `<button type="button" data-cmd="resolve" data-id="${h(action.id)}"
      data-decision="answer" data-answer="${answer}">${answer}</button>`).join("")}</div></section>`;
  if (action.toolName === gmailSearchTool) return `<section class="action-card" data-action-id="${h(action.id)}"
    aria-label="Gmail search request" tabindex="-1"><h3>Gmail search request</h3>
    <p>${h(botName)} wants to search Gmail through Composio.</p><pre>${h(action.parameters.query)}</pre>
    <div class="actions">${reviewGmail
      ? `<button class="primary" type="button" data-cmd="gmail-search" data-id="${h(action.id)}" data-query="${h(action.parameters.query)}">Review Gmail access</button>`
      : "<p>Open this conversation in Chat to review Gmail access.</p>"}
    <button type="button" data-cmd="resolve" data-id="${h(action.id)}" data-decision="deny">Decline</button></div></section>`;
  const options = Array.isArray(action.parameters.options) ? action.parameters.options.filter((x): x is string => typeof x === "string") : [];
  const schedule = action.kind === "approval" && action.toolName === "schedule_follow_up";
  const title = schedule ? "Schedule follow-up" : action.kind === "approval" ? "Approval required"
    : action.kind === "takeover" ? "Computer takeover needed" : "Your answer is needed";
  const login = action.toolName === "computer_browser_fill_secret";
  let details = approvalDetails(action, botName);
  const plan = !login && reviewRules && !action.connectionId && action.approvalPlan;
  const save = plan && ["low", "medium"].includes(plan.risk) && plan.tool === action.toolName
    ? `<details class="scoped-rule"><summary>Save scoped rule</summary>
      <p>${h(botName)} · ${h(plan.tool)} · ${h(plan.operation)} · ${h(plan.risk)} risk</p>
      <p>Only future private calls with this exact tool version and arguments. Decide this request separately.</p>
      <div class="actions">${["ask_first", "never_ask"].map(effect =>
        `<button type="button" data-cmd="save-rule" data-id="${h(action.id)}" data-bot="${h(action.botId)}"
          data-fingerprint="${h(plan.fingerprint)}" data-effect="${effect}">${effect === "ask_first" ? "Ask first" : "Never ask"}</button>`
      ).join("")}</div></details>` : "";
  if (action.connector) details = `<p class="tool-name">${h(connectorTitle(action.connector))}</p>` + details;
  const body = action.kind === "approval" ? `${details}
    <div class="actions"><button class="primary" type="button" data-cmd="resolve" data-id="${h(action.id)}" data-decision="approve">${schedule ? "Create schedule" : "Allow once"}</button>
    <button type="button" data-cmd="resolve" data-id="${h(action.id)}" data-decision="deny">Deny</button></div>${save}`
    : action.kind === "takeover" ? `<p>${h(action.parameters.reason)}</p>${desktopButton(action.botId, botName, action.runId, action.id)}`
      : `<p>${h(action.parameters.question)}</p>${options.length ? answerChoices(action, options)
        : `<form class="inline-form answer-form" data-id="${h(action.id)}"><input name="answer" maxlength="2000" required aria-label="Answer"><button type="submit">Submit answer</button></form>`}`;
  return `<section class="action-card" data-action-id="${h(action.id)}" aria-label="${title}" tabindex="-1"><h3>${title}</h3>${body}</section>`;
}

export function artifactPreviewButton(file: ArtifactReference, canPreview: boolean) {
  return canPreview && (file.mediaType === "text/plain" || file.mediaType === "text/markdown")
    ? `<button type="button" data-cmd="preview-artifact" data-id="${h(file.id)}" aria-label="${h(`Preview ${file.name}`)}">Preview</button>` : "";
}

export function artifactThumbnail(file: ArtifactReference, viewer = false) {
  const svg = file.mediaType === "image/svg+xml";
  if (!svg && !/^image\/(png|jpeg|webp)$/.test(file.mediaType)) return "";
  const url = `/api/artifacts/${segment(file.id)}/image`;
  const image = `<img src="${url}" alt="${h(file.name)}" loading="lazy" decoding="async">`;
  if (viewer) return `<button type="button" class="artifact-image" data-cmd="view-image" data-id="${h(file.id)}"
    aria-label="${h(`Open image ${file.name}`)}">${image}</button>`;
  if (svg) return `<span class="artifact-image">${image}</span>`;
  return `<a class="artifact-image" href="${url}" target="_blank" rel="noopener" aria-label="${h(`Open image ${file.name}`)}">
    ${image}</a>`;
}

export async function uploadAttachments(files: File[], count: number, add: (file: Artifact) => void,
                                        { groupId, signal }: { groupId?: string; signal?: AbortSignal } = {}) {
  if (files.length + count > 8) throw new UserInputError("You can attach up to 8 files.");
  const query = groupId ? `?groupId=${segment(groupId)}` : "";
  for (const file of files) {
    if (file.size > 8 * 1024 * 1024) throw new UserInputError(`${file.name} exceeds 8 MB.`);
  }
  for (const file of files) {
    const headers = { "Idempotency-Key": crypto.randomUUID(), "X-Hyperbot-File-Name": encodeURIComponent(file.name) };
    const upload = () => request(`/api/artifacts/uploads${query}`, { method: "POST", body: file, headers, signal });
    const response = await upload().catch((error: unknown) => {
      if (!signal?.aborted && error instanceof ChatError && [0, 502, 503, 504].includes(error.status)) return upload();
      throw error;
    });
    const uploaded = await readJson<Artifact>(response, signal);
    signal?.throwIfAborted();
    add(uploaded);
  }
}

export function artifactLink(artifact: Artifact, { canPublish = false, canStartTask = false, canPreview = false, compactShare = false, viewer = false } = {}) {
  const share = canPublish && !artifact.published
    ? `<button type="button" data-cmd="publish" data-id="${h(artifact.id)}" data-run="${h(artifact.runId)}">Share with the group</button>` : "";
  return `<div class="artifact">${artifactThumbnail(artifact, viewer)}<a href="/api/artifacts/${segment(artifact.id)}/download" download><span aria-hidden="true">↓</span> ${h(artifact.name)}</a>
    ${artifactPreviewButton(artifact, canPreview)}
    ${artifact.published ? '<span class="muted">Shared</span>' : share && compactShare ? `<details class="file-actions" data-sources="share-${h(artifact.id)}">
      <summary aria-label="File actions for ${h(artifact.name)}" title="Share this file for group follow-ups">Not shared ▾</summary>
      ${share}
    </details>` : share}
    ${canStartTask ? `<button type="button" data-cmd="task-from-artifact" data-id="${h(artifact.id)}"
      aria-label="${h(`Create task with ${artifact.name}`)}">Create task with this file</button>` : ""}</div>`;
}

let activePreview: AbortController | undefined;

export async function openArtifactPreview(id: string) {
  const dialog = $<HTMLDialogElement>("#artifact-preview");
  const path = `/api/artifacts/${segment(id)}`;
  const alreadyOpen = dialog.open;
  activePreview?.abort();
  const controller = new AbortController();
  activePreview = controller;
  const cancel = () => { if (!dialog.open) controller.abort(); };
  controls("File preview", `<div class="sheet-body"><p data-preview-status role="status" tabindex="-1">Loading file…</p>
    <pre hidden></pre><div class="actions"><button type="button" data-preview-retry hidden>Retry preview</button>
    <a href="${path}/download" download hidden>Download file</a></div></div>`, dialog);
  const status = $("[data-preview-status]", dialog);
  const download = $("a", dialog);
  const retry = $<HTMLButtonElement>("[data-preview-retry]", dialog);
  if (alreadyOpen) status.focus();
  retry.onclick = () => void openArtifactPreview(id);
  dialog.addEventListener("close", cancel, { once: true });
  try {
    const response = await request(`${path}/preview`, { signal: controller.signal });
    const preview = await readJson<ArtifactPreview>(response, controller.signal);
    if (!dialog.open || controller.signal.aborted) return;
    $("h2", dialog).textContent = preview.name;
    status.textContent = preview.truncated ? "This preview shows the start of the file. Download it to read the rest." : "";
    if (!preview.truncated && document.activeElement === status) $("button[data-close]", dialog).focus();
    status.hidden = !preview.truncated;
    const text = $("pre", dialog);
    text.textContent = preview.text;
    if (!preview.truncated && /\.json$/i.test(preview.name)) {
      try {
        const parsed = JSON.parse(preview.text);
        // Bound indentation growth on deeply nested input.
        const checkDepth = (value: unknown, depth: number): void => {
          if (!value || typeof value !== "object") return;
          if (depth > 32) throw new RangeError();
          for (const child of Object.values(value)) checkDepth(child, depth + 1);
        };
        checkDepth(parsed, 0);
        const formatted = JSON.stringify(parsed, null, 2);
        // Keep the original text if parsing would change number literals or remove duplicate keys.
        const tokens = (s: string) => s.replace(/"(?:[^"\\]|\\.)*"|\s+/g, token => token.startsWith('"') ? token : "");
        if (tokens(formatted) === tokens(preview.text)) text.textContent = formatted;
      } catch { /* Invalid or deeply nested JSON stays readable as plain text. */ }
    }
    text.hidden = false;
    download.hidden = false;
  } catch (error) {
    if (dialog.open && !controller.signal.aborted) {
      status.textContent = errorMessage(error);
      const retryable = !(error instanceof ChatError) || error.status === 0 || error.status === 429 || error.status >= 500;
      retry.hidden = !retryable;
      download.hidden = !(retryable || (error instanceof ChatError && error.status === 415));
    }
  } finally {
    dialog.removeEventListener("close", cancel);
    if (activePreview === controller) activePreview = undefined;
  }
}

const runFailures: Record<string, string> = {
  local_harness_unavailable: "Local harness unavailable. Check the server’s CLI path and access settings, then retry.",
  local_harness_attachment_unsupported: "This harness cannot process that file. Try a smaller text or Markdown file.",
  local_harness_text_only: "Local harnesses accept text only. Send a message without attachments.",
  local_harness_failed: "The agent could not return a reply. Check its local sign-in and CLI configuration before retrying.",
  local_harness_timeout: "The agent timed out. Check its status before retrying.",
  agent_context_unfit: "The current context is too large for this model. Start a new task with less history or fewer attachments.",
  agent_iteration_limit: "The Bot reached its execution limit. Check partial results and split the remaining work into smaller tasks.",
  execution_failed: "The worker reported a failure. Review the execution history and saved results before starting another run.",
  model_budget_exceeded: "This task reached a model usage limit. Check the usage and model budget before continuing.",
  execution_authorization_revoked: "Execution access was revoked. Ask the owner or an administrator to review access to the Bot and task.",
  worker_unavailable: "The worker is temporarily unavailable. Check that the Worker is running.",
  action_expired: "Timed out waiting for a reply. Start a new task and answer the request when it appears.",
  tool_outcome_unknown: "The tool’s outcome needs verification. Check the destination before repeating the action.",
  computer_backend_changed: "The desktop backend changed. Review saved files, then continue in a new task.",
  continuation_unavailable: "The original task can no longer resume. Check partial results before starting another task.",
  host_restarted: "The server restarted during execution. Check partial results before starting another task.",
  memory_context_unavailable: "A Bot memory linked to this task changed. Start a new task with the current memory.",
  input_artifact_context_unavailable: "The original files are no longer accessible. Restore access or attach fresh copies in a new task.",
  run_hooks_changed: "The task’s execution configuration changed. Review partial results and start a new task if needed.",
  worker_disconnected: "The Worker disconnected. Check saved results and Worker availability before starting another task.",
  worker_timeout: "Execution timed out. Check saved results and try a smaller task if needed.",
  handoff_invalid: "The handoff target or inputs are unavailable. Check the receiving Bot and saved files.",
  handoff_bot_unavailable: "The receiving Bot is no longer available. Check the group’s Bot list.",
  handoff_policy_denied: "The current policy does not allow this handoff. Choose a permitted recipient.",
  steering_unavailable: "The task’s ability to receive additional instructions changed. Review its latest state before continuing.",
  group_chat_unavailable: "Group chat is unavailable in this deployment. Ask an administrator to check the profile.",
  bot_handoff_unavailable: "Bot handoffs are unavailable in this deployment. Ask an administrator to check the profile.",
  app_connections_unavailable: "App connections are unavailable in this deployment. Ask an administrator to check the profile.",
};

const modelFailures: Record<NonNullable<Run["lastModelFailure"]>, string> = {
  model_context_overflow: "The request exceeds the model context window. Shorten it, remove large attachments or use a larger model.",
  output_truncated: "The model reached its output limit. Ask for a shorter answer or split the task into smaller parts.",
  model_http_401: "The model provider rejected the credentials (401). Check the API key used by the Worker.",
  model_http_402: "The model provider requested payment (402). Check the account balance and billing settings.",
  model_http_403: "The model provider denied access (403). Check permissions for the selected model.",
  model_http_429: "The model provider limited requests (429). Check the quota and wait before retrying.",
  model_http_5xx: "The model service returned a server error. Check provider availability.",
  model_timeout: "The model request timed out. Check the connection and provider availability.",
  model_transport: "The connection to the model service failed. Check the network and model endpoint.",
};

export function failure(error: string, lastModelFailure?: Run["lastModelFailure"]) {
  if ((error === "execution_failed" || error === "agent_iteration_limit") && lastModelFailure && Object.hasOwn(modelFailures, lastModelFailure)) {
    return modelFailures[lastModelFailure] + " Review completed actions before repeating the task.";
  }
  return Object.hasOwn(runFailures, error)
    ? runFailures[error]
    : "The task ended unexpectedly. Check the execution history and saved results before starting another run.";
}

export const failureStageName: Record<RunFailureStage, string> = {
  authorization: "Check authorization",
  configuration: "Check run configuration",
  context: "Prepare context",
  execution: "Run Agent",
  human_input: "Wait for user",
  tool: "Run tool",
  handoff: "Handoff task",
  worker: "Connect or resume Worker",
};

export function desktopButton(botId: string, name: string, runId?: string, actionId?: string, attempt?: number) {
  return `<button type="button" data-cmd="desktop" data-id="${h(botId)}" data-name="${h(name)}"
    data-run="${h(runId)}" data-action="${h(actionId)}" data-attempt="${h(runId ? attempt : undefined)}">${actionId ? "Open computer and take over" : "Computer"}</button>`;
}
