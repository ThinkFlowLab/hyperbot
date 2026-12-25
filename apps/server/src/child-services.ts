import { spawn } from "node:child_process";
import { createInterface } from "node:readline";

export function launch(command: string, file: string, env: NodeJS.ProcessEnv, args: string[] = []) {
  const child = spawn(command, [file, ...args], { detached: process.platform !== "win32",
    env: { ...process.env, HYPERBOT_VAULT_KEY: undefined, ...env, HYPERBOT_STOP_WITH_PARENT: "1" },
    stdio: ["pipe", "pipe", "inherit"] });
  child.stdin.on("error", () => { /* The child may have exited before the pipe is closed. */ });
  child.stdout.pipe(process.stdout, { end: false });
  const exited = new Promise<string | number | null>((done) => {
    child.once("exit", (code, signal) => done(signal ?? code));
    child.once("error", (error) => done(error.message));
  });
  return { child, exited };
}

export async function ready({ child, exited }: ReturnType<typeof launch>, label: string, stopping: AbortSignal) {
  const result = Promise.withResolvers<string>();
  const signal = AbortSignal.any([stopping, AbortSignal.timeout(120_000)]);
  signal.throwIfAborted();
  const abort = () => result.reject(new Error(`${label} did not finish starting.`));
  const lines = createInterface({ input: child.stdout });
  lines.on("line", (line) => {
    const prefix = `${label} listening at `;
    if (!line.startsWith(prefix)) return;
    const address = line.slice(prefix.length);
    // The API may bind another host through HYPERBOT_HOST; callers reach it over loopback.
    const match = /^http:\/\/(\[[0-9A-Fa-f:.]+\]|[A-Za-z0-9._-]+):([1-9]\d*)$/.exec(address);
    if (match) result.resolve(label === "Hyperbot worker" ? address : `http://127.0.0.1:${match[2]}`);
  });
  void exited.then((status) => result.reject(new Error(`${label} exited during startup (${status}).`)));
  signal.addEventListener("abort", abort, { once: true });
  try { return await result.promise; }
  finally {
    signal.removeEventListener("abort", abort);
    lines.close();
    child.stdout.resume();
  }
}

export async function stop(service: ReturnType<typeof launch> | undefined, graceMs = 3_000) {
  if (!service) return;
  const { child, exited } = service;
  if (child.exitCode !== null || child.signalCode !== null) return;
  child.stdin.end();
  const force = setTimeout(() => child.kill("SIGKILL"), graceMs);
  try { return await exited; }
  finally { clearTimeout(force); }
}
