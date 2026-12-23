import type { DesktopMcpRequest } from "@hyperbot/core";

export const desktopMcpTimeoutMs = 100_000;
export const maxDesktopMcpBytes = 2_500_000;

export function parseDesktopMcp(value: unknown): DesktopMcpRequest | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value) || Object.keys(value).length !== 3) return;
  const { session, name, arguments: args } = value as DesktopMcpRequest;
  if (typeof session !== "string" || !/^[a-f0-9]{32}$/.test(session)
    || !args || typeof args !== "object" || Array.isArray(args)) return;
  if (name === "computer_use_reset") return Object.keys(args).length === 0 ? { session, name, arguments: {} } : undefined;
  if (name !== "computer_use" || Object.keys(args).some(key => key !== "code" && key !== "title")) return;
  const { code, title } = args;
  if (typeof code !== "string" || !code.trim() || code.length > 65536 || code.includes("\0")) return;
  if (title !== undefined && (typeof title !== "string" || !title.trim() || title.length > 200)) return;
  return { session, name, arguments: args };
}
