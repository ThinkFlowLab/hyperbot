import { chatOnly } from "./chat-only.js";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { lstat, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stripVTControlCharacters } from "node:util";
import type { LocalHarnessCheck } from "@hyperbot/contracts";

type Login = Extract<LocalHarnessCheck, { kind: "login" }>["status"];
const commands = new Map([
  ["codex", ["login", "status"]],
  ["claude", ["auth", "status", "--json"]],
  ["cursor", ["status"]],
  ["opencode", ["auth", "list", "--pure"]],
  ["pi", ["--list-models", "--no-extensions", "--no-mcp"]],
  ["copilot", ["--headless", "--stdio", "--no-auto-update", "--disable-builtin-mcps"]],
]);

function signed(value: unknown): Login {
  return value === true ? "signed_in" : value === false ? "signed_out" : "unknown";
}

// Parse only documented signals. A credential or a provider listing alone
// cannot establish whether the configured model will accept a request.
function loginResult(id: string, stdout: string, stderr: string, code: number | null): Login {
  const text = stripVTControlCharacters(stdout + "\n" + stderr).trim();
  if (id === "claude") return signed(JSON.parse(stdout).loggedIn);
  if (id === "codex" || id === "cursor") {
    if (/^(?:not logged in|not signed in|logged out)\b/im.test(text)) return "signed_out";
    if (code === 0 && /^(?:logged in|signed in)\b/im.test(text)) return "signed_in";
  }
  if (id === "pi" && code === 0) {
    if (/^no models available\b/im.test(text)) return "no_credentials";
    if (/^provider\s+model\s+context\b.*\n\S/im.test(text)) return "configured";
  }
  if (id === "opencode" && code === 0) {
    const match = /\b(\d+) credentials?\b/i.exec(text);
    if (match) return Number(match[1]) > 0 ? "configured" : "no_credentials";
  }
  return "unknown";
}

// Use the bundled Copilot RPC method. Never trigger an OAuth flow or print a token.
function copilotStatus(data: Buffer): Login | undefined {
  let offset = 0;
  while (offset < data.length) {
    const end = data.indexOf("\r\n\r\n", offset);
    if (end < 0) return;
    const size = Number(/content-length: *(\d+)/i.exec(data.toString("ascii", offset, end))?.[1]);
    if (!Number.isSafeInteger(size) || size <= 0) return "unknown";
    offset = end + 4 + size;
    if (offset > data.length) return;
    const frame = JSON.parse(data.toString("utf8", end + 4, offset));
    if (frame.id === 1) return signed(frame.result?.isAuthenticated);
  }
}

async function inspect(id: string, cli: string, env: NodeJS.ProcessEnv, cwd: string, signal: AbortSignal): Promise<Login> {
  const args = commands.get(id)?.slice();
  if (!args || signal.aborted) return "unknown";
  chatOnly(id, env, cwd, args);
  const grouped = process.platform !== "win32";
  const child = spawn(cli, args, { cwd, env, detached: grouped, stdio: "pipe" });
  const result = Promise.withResolvers<Login>();
  const out: Buffer[] = [], err: Buffer[] = [];
  let size = 0;
  const stop = () => {
    result.resolve("unknown");
    if (child.pid && child.exitCode === null && !child.signalCode) {
      try {
        if (grouped) process.kill(-child.pid, "SIGKILL");
        else child.kill("SIGKILL");
      } catch { /* Already exited. */ }
    }
  };
  signal.addEventListener("abort", stop, { once: true });
  child.once("error", stop);
  child.stdin.once("error", stop);
  for (const [stream, chunks] of [[child.stdout, out], [child.stderr, err]] as const) {
    stream.once("error", stop);
    stream.on("data", (chunk: Buffer) => {
      if ((size += chunk.length) > 128 * 1024) return stop();
      chunks.push(chunk);
      if (id === "copilot" && chunks === out) {
        try {
          const status = copilotStatus(Buffer.concat(out));
          if (status) { result.resolve(status); stop(); }
        } catch { stop(); }
      }
    });
  }
  child.once("close", code => {
    try { result.resolve(loginResult(id, Buffer.concat(out).toString(), Buffer.concat(err).toString(), code)); }
    catch { result.resolve("unknown"); }
  });
  if (id === "copilot") {
    const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "auth.getStatus", params: {} });
    child.stdin.write("Content-Length: " + Buffer.byteLength(body) + "\r\n\r\n" + body);
  } else child.stdin.end();
  try { return await result.promise; }
  finally { signal.removeEventListener("abort", stop); }
}

export async function checkLogin(id: string, cli: string, env: NodeJS.ProcessEnv, closing: AbortSignal): Promise<LocalHarnessCheck> {
  const deadline = AbortSignal.timeout(8000);
  let cwd: string | undefined;
  try {
    if (id === "gemini") {
      // Gemini's model list also works while signed out. Only check for
      // OAuth metadata. API keys and OS keychains may work without this file.
      const file = env.HOME && await lstat(join(env.HOME, ".gemini", "oauth_creds.json")).catch(() => undefined);
      return { kind: "login", status: file && file.isFile() && file.size ? "configured" : "unknown" };
    }
    cwd = await mkdtemp(join(tmpdir(), "hyperbot-check-"));
    const status = await inspect(id, cli, env, cwd, AbortSignal.any([closing, deadline]));
    return { kind: "login", status: deadline.aborted ? "timeout" : status };
  } catch { return { kind: "login", status: "unknown" }; }
  finally { if (cwd) await rm(cwd, { force: true, recursive: true }); }
}

export async function checkReply(closing: AbortSignal, send: (prompt: string, signal: AbortSignal) => Promise<string>): Promise<LocalHarnessCheck> {
  const deadline = AbortSignal.timeout(30_000);
  const started = performance.now();
  const marker = "OK-" + randomBytes(4).toString("hex");
  let status: Extract<LocalHarnessCheck, { kind: "reply" }>["status"];
  try {
    const reply = await send("Reply with exactly " + marker + " and nothing else. Do not use tools.", AbortSignal.any([closing, deadline]));
    status = reply.trim() === marker ? "ready" : "unexpected";
  } catch { status = deadline.aborted ? "timeout" : "failed"; }
  return { kind: "reply", status, elapsedMs: Math.round(performance.now() - started) };
}
