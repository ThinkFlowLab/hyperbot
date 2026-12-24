// Extract a bounded, credential-free HTTP status and short reason from Composio failures.
// Composio reports toolkit errors (for example GitHub's 404 for a private org repository the
// OAuth app cannot see) inside a non-completed execution result rather than as an HTTP error.

const reasonLimit = 200;
const messageKeys = ["message", "error", "error_description", "detail", "reason", "description"];
const statusKeys = ["status", "status_code", "statusCode", "http_status", "httpStatus", "http_status_code", "response_status"];

export interface UpstreamDetail {
  status?: number;
  reason?: string;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function httpStatus(value: unknown): number | undefined {
  const number = typeof value === "string" && /^[1-5]\d\d$/.test(value.trim()) ? Number(value.trim()) : value;
  return typeof number === "number" && Number.isInteger(number) && number >= 100 && number <= 599 ? number : undefined;
}

function parseJson(text: string): unknown {
  const trimmed = text.trim();
  if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) return undefined;
  try { return JSON.parse(trimmed); } catch { return undefined; }
}

/** Walk a provider payload for the first HTTP status and the first human-readable message. */
function inspect(value: unknown, found: UpstreamDetail, depth = 0): void {
  if (depth > 5 || value === null || value === undefined) return;
  if (typeof value === "string") {
    const parsed = parseJson(value);
    if (parsed !== undefined) return inspect(parsed, found, depth + 1);
    if (!found.reason && value.trim()) found.reason = value;
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) inspect(item, found, depth + 1);
    return;
  }
  if (!isObject(value)) return;
  for (const key of statusKeys) {
    const status = httpStatus(value[key]);
    if (status !== undefined && found.status === undefined) found.status = status;
  }
  // A numeric "code" is only a status when it is an error status; other codes are provider-specific.
  const code = httpStatus(value.code);
  if (code !== undefined && code >= 400 && found.status === undefined) found.status = code;
  for (const key of messageKeys) {
    const item = value[key];
    if (typeof item === "string" && item.trim() && !found.reason) found.reason = item;
  }
  for (const item of Object.values(value)) {
    if (item && typeof item === "object") inspect(item, found, depth + 1);
  }
  for (const key of messageKeys) {
    const item = value[key];
    if (typeof item === "string") {
      const parsed = parseJson(item);
      if (parsed !== undefined) inspect(parsed, found, depth + 1);
    }
  }
}

function statusInText(text: string | undefined): number | undefined {
  if (!text) return undefined;
  const leading = /^\s*([45]\d\d)\b/.exec(text);
  if (leading) return Number(leading[1]);
  const labelled = /\b(?:status(?:[ _-]?code)?|http(?:[ _-]?status)?|response)\b\s*[:=]?\s*([45]\d\d)\b/i.exec(text)
    ?? /\b([45]\d\d)\s+(?:Client|Server) Error\b/.exec(text)
    ?? /\b([45]\d\d)\s+(?:Not Found|Forbidden|Unauthorized|Bad Request|Too Many Requests|Internal Server Error)\b/.exec(text);
  return labelled ? Number(labelled[1]) : undefined;
}

/** Detail carried by a non-completed `toolRouter.session.execute` result. */
export function executionResultDetail(result: unknown): UpstreamDetail {
  const found: UpstreamDetail = {};
  if (!isObject(result)) return found;
  if (result.result_type === "blocked") {
    if (typeof result.message === "string" && result.message.trim()) found.reason = "Blocked by Composio: " + result.message;
    return found;
  }
  if (typeof result.error === "string" && result.error.trim()) {
    const parsed = parseJson(result.error);
    if (parsed !== undefined) inspect(parsed, found);
    else found.reason = result.error;
  } else if (isObject(result.error)) {
    inspect(result.error, found);
  }
  inspect(result.data, found);
  for (const key of statusKeys) {
    const status = httpStatus(result[key]);
    if (status !== undefined && found.status === undefined) found.status = status;
  }
  found.status ??= statusInText(found.reason);
  if (found.status === undefined) delete found.status;
  if (found.reason === undefined) delete found.reason;
  if (found.status !== undefined && found.status < 400 && !found.reason) delete found.status;
  return found;
}

/** Detail carried by an error thrown by the Composio SDK or transport. */
export function thrownErrorDetail(error: unknown): UpstreamDetail {
  const found: UpstreamDetail = {};
  if (!isObject(error)) return found;
  const response = isObject(error.response) ? error.response : {};
  for (const candidate of [error.status, error.statusCode, response.status, response.statusCode]) {
    const status = httpStatus(candidate);
    if (status !== undefined && status >= 400) { found.status = status; break; }
  }
  const message = typeof error.message === "string" ? error.message : "";
  if (error.upstreamReason !== undefined || error.composioExecution === true) {
    if (typeof error.upstreamReason === "string") found.reason = error.upstreamReason;
    found.status ??= httpStatus(error.upstreamStatus);
  } else if (found.status !== undefined) {
    // A custom transport may put private text in a status-bearing error's message, so only use a
    // structured SDK response body or a message the SDK prefixed with the HTTP status.
    const body: UpstreamDetail = {};
    inspect(error.error ?? response.data, body);
    const prefixed = new RegExp("^\\s*" + found.status + "\\b\\s*").test(message);
    found.reason = body.reason ?? (prefixed ? message.replace(/^\s*[45]\d\d\s*/, "") : undefined);
  }
  if (found.status === undefined && /^\s*[45]\d\d\b/.test(message) && error.composioExecution !== true) {
    // Some SDK errors only carry the status at the start of their message.
    found.status = statusInText(message);
    found.reason ??= message.replace(/^\s*[45]\d\d\s*/, "") || undefined;
  }
  if (found.status === undefined) found.status = statusInText(found.reason);
  if (found.status === undefined) delete found.status;
  if (found.reason === undefined) delete found.reason;
  return found;
}

/** Remove credentials, URL query strings and control characters, then bound the length. */
export function safeUpstreamReason(text: string | undefined, redact?: (text: string) => string): string | undefined {
  if (typeof text !== "string") return undefined;
  let value = redact ? redact(text) : text;
  value = value
    .replace(/\b(https?:\/\/[^\s?#"'<>]+)[?#][^\s"'<>]*/gi, "$1")
    .replace(/\b(bearer|basic|token)\s+[A-Za-z0-9._~+/=-]{8,}/gi, "$1 [redacted]")
    .replace(/\b(?:gh[pousr]_|github_pat_|glpat-|xox[abposr]-|sk-|ak_)[A-Za-z0-9_-]{8,}/g, "[redacted]")
    .replace(/\b(api[_-]?key|access[_-]?token|refresh[_-]?token|token|secret|password|authorization)\b(["']?\s*[:=]\s*["']?)([^\s"',;&}]+)/gi,
      "$1$2[redacted]")
    .replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028\u2029]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!value) return undefined;
  if (value.length > reasonLimit) value = value.slice(0, reasonLimit - 1).trimEnd().toWellFormed() + "…";
  return value.toWellFormed();
}

/** Error thrown for a non-completed execution, carrying whatever upstream detail was available. */
export class ComposioExecutionError extends Error {
  readonly composioExecution = true;
  readonly status?: number;
  readonly upstreamReason?: string;
  constructor(detail: UpstreamDetail) {
    super("Composio tool did not complete");
    this.name = "ComposioExecutionError";
    if (detail.status !== undefined) this.status = detail.status;
    if (detail.reason) this.upstreamReason = detail.reason;
  }
}
