import { parentPort, workerData } from "node:worker_threads";
import { runChildProcess, runningProcesses } from "@paperclipai/adapter-utils/server-utils";

let sessionId: string | null = null;

async function reply(id: string, stdout: string) {
  if (id === "copilot") return stdout.trim();
  // Some CLIs exit successfully even on a failed turn with partial output.
  const deltas: string[] = [];
  for (const line of stdout.split("\n")) {
    if (!line.trim()) continue;
    const event = JSON.parse(line);
    if (event.type === "error" || event.type === "turn.failed" || event.is_error ||
        event.type === "result" && ["error", "failed"].includes(event.status) ||
        event.message?.stopReason === "error") return;
    if (id === "gemini" && event.type === "message" && event.role === "assistant" && event.delta === true)
      deltas.push(event.content);
  }
  if (id === "claude") {
    const { parseClaudeStreamJson } = await import("@paperclipai/adapter-claude-local/server");
    const { resultJson, summary, sessionId: returned } = parseClaudeStreamJson(stdout);
    sessionId = returned;
    return resultJson?.subtype === "success" ? summary : undefined;
  }
  if (id === "pi") {
    const { parsePiJsonl } = await import("@paperclipai/adapter-pi-local/server");
    const { errors, finalMessage } = parsePiJsonl(stdout);
    return errors.length ? undefined : finalMessage?.trim();
  }
  const parse = {
    codex: async () => (await import("@paperclipai/adapter-codex-local/server")).parseCodexJsonl(stdout),
    gemini: async () => (await import("@paperclipai/adapter-gemini-local/server")).parseGeminiJsonl(stdout),
    cursor: async () => (await import("@paperclipai/adapter-cursor-local/server")).parseCursorJsonl(stdout),
    opencode: async () => (await import("@paperclipai/adapter-opencode-local/server")).parseOpenCodeJsonl(stdout),
  };
  const result = await parse[id as keyof typeof parse]();
  sessionId = result.sessionId;
  if (!result.errorMessage) return deltas.length ? deltas.join("").trim() : result.summary;
}

// One isolated worker and process group per turn. Keep diagnostics inside the worker.
const port = parentPort!;
const { id, cli, args, cwd } = workerData;
port.once("message", async (stdin: string | null) => {
  if (stdin === null) return port.close();
  let bytes = 0, stopped = false;
  function stop() {
    stopped = true;
    const proc = runningProcesses.get(id);
    if (!proc) return;
    try {
      if (proc.processGroupId) process.kill(-proc.processGroupId, "SIGKILL");
      else proc.child.kill("SIGKILL");
    } catch { /* Already exited. */ }
  }
  port.once("message", stop);
  try {
    const result = await runChildProcess(id, cli, args, {
      cwd, env: {}, stdin, timeoutSec: 120, graceSec: 3,
      async onSpawn() {
        // Paperclip registers the child just after calling onSpawn, before writing stdin.
        await Promise.resolve();
        const child = runningProcesses.get(id)?.child;
        child?.stdin?.on("error", stop);
        child?.stdout?.setEncoding("utf8");
        if (stopped) stop();
      },
      async onLog(_, chunk) { if ((bytes += Buffer.byteLength(chunk)) > 256 * 1024) stop(); },
    });
    const output = !stopped && !result.timedOut && result.exitCode === 0 && await reply(id, result.stdout);
    port.postMessage({ output, sessionId, timedOut: result.timedOut });
  } finally { port.close(); }
});
port.postMessage("ready");
