import { randomUUID } from "node:crypto";
import { HyperbotClient } from "../../packages/sdk/dist/index.js";
import { spawn } from "node:child_process";
import { once } from "node:events";

export async function stop(child) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exit = once(child, "exit");
  child.kill();
  const timeout = setTimeout(() => child.kill("SIGKILL"), 4_000);
  try {
    await exit;
  } finally {
    clearTimeout(timeout);
  }
}

export async function start(testContext, executable, file, env, label, { includeDiagnostics = true, cwd, expectedAddress } = {}) {
  const child = spawn(executable, [file], {
    cwd,
    env: { ...process.env, ...env },
    stdio: ["ignore", "pipe", "pipe"],
  });
  testContext.after(() => stop(child));
  let stdout = "";
  let stderr = "";
  child.stderr.on("data", (chunk) => { stderr = (stderr + chunk).slice(-8_000); });
  const address = await new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error(`${label} startup timed out: ${includeDiagnostics ? stdout + stderr : ""}`)), 60_000);
    child.on("error", (error) => {
      clearTimeout(timeout);
      reject(error);
    });
    child.on("exit", (code) => {
      clearTimeout(timeout);
      reject(new Error(`${label} exited (${code}): ${includeDiagnostics ? stderr : ""}`));
    });
    child.stdout.on("data", (chunk) => {
      stdout = (stdout + chunk).slice(-8_000);
      const completeLines = stdout.split("\n").slice(0, -1);
      const line = completeLines.find((text) => expectedAddress ? text === label + expectedAddress
        : text.startsWith(label) && /http:\/\/127\.0\.0\.1:\d+$/.test(text));
      if (line) {
        clearTimeout(timeout);
        resolve(line.slice(label.length));
      }
    });
  });
  return { child, address, diagnostics: () => includeDiagnostics ? stdout + stderr : "" };
}

export async function launchStack(t, {
  model, database, profile, env = {}, tokens = {}, python = process.env.HYPERBOT_TEST_PYTHON ?? ".venv/bin/python",
}) {
  const { api = randomUUID(), worker: workerToken = randomUUID() } = tokens;
  const worker = await start(t, python, "packages/agent-core/worker/worker.py", {
    HYPERBOT_MODEL: model.name, HYPERBOT_MODEL_URL: model.url, HYPERBOT_MODEL_KEY: model.key ?? "fixture",
    HYPERBOT_WORKER_TOKEN: workerToken, HYPERBOT_WORKER_PORT: "0", ...env.worker,
  }, "Hyperbot worker listening at ");
  const server = await start(t, process.execPath, "apps/server/dist/main.js", {
    HYPERBOT_API_TOKEN: api, HYPERBOT_WORKER_TOKEN: workerToken, HYPERBOT_WORKER_URL: worker.address,
    HYPERBOT_DB: database, HYPERBOT_PORT: "0", ...(profile !== undefined && { HYPERBOT_PROFILE: profile }), ...env.server,
  }, "Hyperbot API listening at ");
  return { client: new HyperbotClient(server.address, api), server, worker };
}
