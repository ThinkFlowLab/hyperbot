import { parentPort, workerData } from "node:worker_threads";
import { runChildProcess, runningProcesses } from "@paperclipai/adapter-utils/server-utils";
import { assistantDelta, harnessPreview } from "./harness-stream.js";
import { codexStream } from "./codex-stream.js";

let sessionId: string | null = null;

async function reply(id: string, stdout: string) {
  let finalText: string | undefined;
  // Some CLIs exit successfully even on a failed turn with partial output.
  const deltas: string[] = [];
  for (const line of stdout.split("\n")) {
    if (!line.trim()) continue;
    const event = JSON.parse(line);
    if (event.type === "error" || event.type === "session.error" || event.type === "turn.failed" || event.is_error ||
        event.type === "result" && ["error", "failed"].includes(event.status) ||
        event.message?.stopReason === "error") return;
    if (id === "copilot" && event.type === "assistant.message" && !event.data?.parentToolCallId)
      finalText = event.data?.content;
    if (id === "cursor" && event.type === "result") finalText = event.result;
    if (id === "gemini" && event.type === "message" && event.role === "assistant" && event.delta === true)
      deltas.push(event.content);
  }
  if (id === "copilot") return finalText?.trim();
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
  if (!result.errorMessage) return deltas.length ? deltas.join("").trim() : finalText?.trim() || result.summary;
}

// One isolated worker and process group per turn. Keep diagnostics inside the worker.
const port = parentPort!;
const { id, cli, args, cwd, persistent, resume } = workerData;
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
  const preview = harnessPreview(delta => port.postMessage({ delta }));
  const switches = (name: string) => (args as string[]).flatMap((a, i) => a === name ? [args[i + 1]] : []);
  const rpc = id === "codex" ? codexStream(cwd, stdin, switches("--image"), persistent, resume, preview.add) : undefined;
  async function launch(server?: typeof rpc) {
    let pending = "";
    const command = server ? ["app-server", ...switches("-c").flatMap(value => ["-c", value])] : args;
    return runChildProcess(id, cli, command, {
      cwd, env: {}, stdin: server ? "" : stdin!, timeoutSec: 120, graceSec: 3,
      async onSpawn() {
        // Paperclip registers the child just after calling onSpawn. It ends
        // stdin when this hook resolves, so keep it open during JSON-RPC.
        await Promise.resolve();
        const child = runningProcesses.get(id)?.child;
        child?.stdin?.on("error", stop);
        child?.stdout?.setEncoding("utf8");
        if (stopped || !child?.stdin) return stop();
        if (server) {
          const input = child.stdin;
          await Promise.race([server.start(line => input.write(line)),
            new Promise<void>(resolve => child.once("close", () => resolve()))]);
        }
      },
      onLogError: stop,
      async onLog(stream, chunk) {
        // JSONL repeats metadata on every token. Bound the wire stream
        // separately from the 256 KiB user-visible reply.
        if ((bytes += Buffer.byteLength(chunk)) > 4 * 1024 * 1024) return stop();
        if (stream !== "stdout" || stopped) return;
        const lines = (pending + chunk).split("\n");
        pending = lines.pop()!;
        for (const line of lines) {
          if (!line.trim()) continue;
          if (server) server.line(line);
          else preview.add(assistantDelta(id, line));
        }
      },
    });
  }
  try {
    let result = await launch(rpc);
    let native = rpc;
    // Older executables may reject app-server before initialization.
    // Never replay a turn after a protocol response or a model request.
    if (rpc && !stopped && !result.timedOut && result.exitCode !== 0 && !result.stdout &&
        /unrecognized subcommand ['"]app-server['"]/i.test(result.stderr)) {
      native = undefined;
      result = await launch();
    }
    const ok = !stopped && !result.timedOut && result.exitCode === 0;
    const answer = native?.result();
    const output = ok && (native ? answer?.output : await reply(id, result.stdout));
    const valid = output && Buffer.byteLength(output) <= 256 * 1024;
    preview.end(!!valid);
    port.postMessage({ output: valid ? output : undefined, sessionId: answer?.sessionId ?? sessionId, timedOut: result.timedOut });
  } finally { preview.end(false); port.close(); }
});
port.postMessage("ready");
