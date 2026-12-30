import { StringDecoder } from "node:string_decoder";
import { spawn } from "node:child_process";
import { privateShell } from "./isolation.js";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mkdtempSync, realpathSync } from "node:fs";
import { confine, SandboxUnavailableError } from "../upstream/dsh-local.mjs";

export type LocalBashMode = "read-only" | "workspace-write" | "danger-full-access";

export interface LocalBashRequest {
  command: string;
  workspaceRoot: string;
  mode?: LocalBashMode;
  signal: AbortSignal;
  timeoutMs?: number;
  privateWorkspace?: boolean;
  pipefail?: boolean;
}

export interface LocalBashResult {
  status: "completed" | "timed_out" | "sandbox_unavailable" | "invalid_request";
  exitCode: number | null;
  stdout: string;
  stderr: string;
  truncation?: { stdout: boolean; stderr: boolean };
  mode: LocalBashMode;
  enforcement?: "full" | "partial" | "none";
  next?: string;
}

const maxCommand = 12_000;
const maxOutput = 200_000;
const recovery = {
  invalid_request: "Supply a Bash command up to 12,000 characters.",
  sandbox_unavailable:
    "No OS process sandbox is usable on this host (Linux needs bubblewrap or Landlock; macOS needs sandbox-exec). The command was not run unconfined.",
  timed_out: "Reduce the amount of work or split the command into smaller steps.",
} as const;

function resolveWorkspace(root: string): string | undefined {
  try {
    return realpathSync(root);
  } catch {
    return undefined;
  }
}

// Keep a fixed prefix and rotate the second half only after the stream overflows.
// Small commands keep their chunks without allocating a full capture buffer.
function collect(stream: NodeJS.ReadableStream, limit: number) {
  const chunks: Buffer[] = [];
  const head = Math.floor(limit / 2);
  const capacity = limit - head;
  let bytes = 0;
  let ring: Buffer | undefined;
  let cursor = 0;
  stream.on("data", (chunk: Buffer) => {
    if (!ring) {
      const take = Math.min(limit - bytes, chunk.length);
      chunks.push(chunk.subarray(0, take));
      bytes += take;
      if (take === chunk.length) return;
      ring = Buffer.concat(chunks);
      chunks.length = 0;
      chunk = chunk.subarray(take);
    }
    if (chunk.length >= capacity) {
      chunk.copy(ring, head, chunk.length - capacity);
      cursor = 0;
      return;
    }
    const written = chunk.copy(ring, head + cursor);
    if (written < chunk.length) chunk.copy(ring, head, written);
    cursor = (cursor + chunk.length) % capacity;
  });
  const text = () => {
    if (!ring) return Buffer.concat(chunks).toString("utf8");
    const tail = Buffer.concat([ring.subarray(head + cursor), ring.subarray(head, head + cursor)]);
    let start = 0;
    while (start < tail.length && (tail[start]! & 0xc0) === 0x80) start++;
    const prefix = new StringDecoder("utf8").write(ring.subarray(0, head));
    return prefix + omittedOutput + tail.toString("utf8", start);
  };
  return { text, truncated: () => !!ring };
}

export const omittedOutput = "\n[... output omitted ...]\n";

async function spawnArgv(
  argv: readonly string[],
  cwd: string,
  signal: AbortSignal,
  timeoutMs: number,
  isolated: boolean,
  input?: string,
): Promise<Pick<LocalBashResult, "exitCode" | "stdout" | "stderr" | "truncation"> & { timedOut: boolean }> {
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]);
  return await new Promise((resolve, reject) => {
    const child = spawn(argv[0]!, argv.slice(1), {
      cwd,
      env: isolated ? { PATH: "/usr/bin:/bin", HOME: cwd, TMPDIR: cwd, LANG: "C", PYTHONDONTWRITEBYTECODE: "1" } : process.env,
      signal: deadline,
      stdio: [input === undefined ? "ignore" : "pipe", "pipe", "pipe"],
    });
    if (input !== undefined && child.stdin) {
      // Git or the sandbox can exit before consuming an invalid patch.
      child.stdin.on("error", (error: NodeJS.ErrnoException) => {
        if (error.code !== "EPIPE") reject(error);
      });
      child.stdin.end(input);
    }
    const stdout = collect(child.stdout!, maxOutput);
    const stderr = collect(child.stderr!, maxOutput);
    const output = () => ({
      stdout: stdout.text(), stderr: stderr.text(),
      ...((stdout.truncated() || stderr.truncated()) && {
        truncation: { stdout: stdout.truncated(), stderr: stderr.truncated() },
      }),
    });
    child.once("error", error => {
      if ((error as NodeJS.ErrnoException).name === "AbortError") {
        resolve({ exitCode: null, ...output(), timedOut: true });
        return;
      }
      reject(error);
    });
    child.once("close", code => {
      resolve({
        exitCode: typeof code === "number" ? code : null,
        ...output(),
        timedOut: deadline.aborted && !signal.aborted,
      });
    });
  });
}

/** Run a host Bash command under DSH local OS confinement, or unconfined for explicit danger-full-access. */
export async function runLocalBash(request: LocalBashRequest): Promise<LocalBashResult> {
  return executeBash(request);
}

// Keep diff text out of shell syntax and arguments. Only the fixed command runs.
export function readPatchSource(workspaceRoot: string, path: string, signal: AbortSignal): Promise<LocalBashResult> {
  return executeBash({
    workspaceRoot, signal, privateWorkspace: true, mode: "read-only", timeoutMs: 2000,
    command: 'IFS= read -r file && test -f "$file" && test ! -L "$file" && cat -- "./$file"',
  }, path + "\n");
}

export function applyGitDiff(workspaceRoot: string, patch: string, signal: AbortSignal): Promise<LocalBashResult> {
  return executeBash({
    workspaceRoot, signal, privateWorkspace: true, mode: "workspace-write",
    command: "git apply --verbose --recount --whitespace=nowarn -",
  }, patch.endsWith("\n") ? patch : patch + "\n");
}

async function executeBash(request: LocalBashRequest, input?: string): Promise<LocalBashResult> {
  const mode = request.mode ?? "workspace-write";
  if (typeof request.command !== "string" || !request.command.trim() || request.command.length > maxCommand) {
    return {
      status: "invalid_request",
      exitCode: null,
      stdout: "",
      stderr: "",
      mode,
      next: recovery.invalid_request,
    };
  }
  const workspaceRoot = resolveWorkspace(request.workspaceRoot);
  if (!workspaceRoot) {
    return {
      status: "invalid_request",
      exitCode: null,
      stdout: "",
      stderr: "",
      mode,
      next: "Set HYPERBOT_LOCAL_WORKSPACE to an existing directory.",
    };
  }

  const isolated = request.privateWorkspace === true;
  const options = request.pipefail ? ["-o", "pipefail"] : [];
  const argv = isolated
    ? ["/bin/bash", "--noprofile", "--norc", ...options, "-c", request.command]
    : ["bash", ...options, "-lc", request.command];
  const timeoutMs = request.timeoutMs ?? 60_000;
  try {
    request.signal.throwIfAborted();
    let spawnArgvList: string[];
    let enforcement: LocalBashResult["enforcement"];
    if (mode === "danger-full-access") {
      if (isolated) throw new Error("Private workspaces require confinement.");
      // Match DSH: danger-full-access bypasses confinement only when explicitly requested.
      spawnArgvList = [...argv];
      enforcement = "none";
    } else {
      const confined = await confine([...argv], { mode, workspaceRoot }, request.signal);
      spawnArgvList = isolated ? privateShell(confined.argv, workspaceRoot, mode === "workspace-write") : confined.argv;
      enforcement = confined.enforcement;
    }
    const { timedOut, ...result } = await spawnArgv(spawnArgvList, workspaceRoot, request.signal, timeoutMs, isolated, input);
    if (timedOut) {
      return {
        status: "timed_out",
        ...result,
        mode,
        enforcement,
        next: recovery.timed_out,
      };
    }
    return {
      status: "completed",
      ...result,
      mode,
      enforcement,
      ...(result.exitCode !== 0
        ? { next: "Review stderr, correct the command, and verify its exit status." }
        : {}),
    };
  } catch (error) {
    request.signal.throwIfAborted();
    if (error instanceof SandboxUnavailableError || (error as { code?: string }).code === "SANDBOX_UNAVAILABLE") {
      return {
        status: "sandbox_unavailable",
        exitCode: null,
        stdout: "",
        stderr: String((error as Error).message ?? error),
        mode,
        next: recovery.sandbox_unavailable,
      };
    }
    return {
      status: "sandbox_unavailable",
      exitCode: null,
      stdout: "",
      stderr: String((error as Error).message ?? error),
      mode,
      next: recovery.sandbox_unavailable,
    };
  }
}

export function defaultLocalWorkspace(env: NodeJS.ProcessEnv = process.env): string {
  return env.HYPERBOT_LOCAL_WORKSPACE?.trim() || mkdtempSync(join(tmpdir(), "hyperbot-shell-"));
}
