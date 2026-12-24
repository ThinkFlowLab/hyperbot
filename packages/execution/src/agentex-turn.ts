import { parentPort, workerData } from "node:worker_threads";
import { getProvider } from "@agentex/agent";

// A single non-resumable execution. Never send provider diagnostics or session IDs to Chat.
const port = parentPort!;
const { provider, id, cli, args, cwd, env } = workerData;
const controller = new AbortController();
port.once("message", async (prompt: string | null) => {
  if (prompt === null) return port.close();
  port.once("message", () => controller.abort());
  let bytes = 0;
  let invalid = false;
  try {
    const result = await getProvider(provider).execute({
      prompt, cwd, env, signal: controller.signal,
      config: { command: cli, extraArgs: args, skipPermissions: false, timeoutSec: 120, graceSec: 3 },
      onOutput(stream, chunk) {
        if (stream === "stdout" && (bytes += Buffer.byteLength(chunk)) > 256 * 1024) controller.abort();
      },
      onEvent(event) {
        if (event.type === "result" && event.isError) invalid = true;
      },
    });
    let output = result.summary?.trim();
    if (result.status !== "completed" || result.exitCode !== 0 || controller.signal.aborted || invalid) output = undefined;
    if (output && id === "gemini") {
      const parsed = JSON.parse(output);
      output = !parsed.error && typeof parsed.response === "string" ? parsed.response.trim() : undefined;
    }
    port.postMessage({ output, status: result.status, error: result.errorCode });
  } finally { port.close(); }
});
port.postMessage("ready");
