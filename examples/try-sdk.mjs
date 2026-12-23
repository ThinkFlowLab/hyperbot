// Run with pnpm try:sdk from the source checkout.
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { copyFile, mkdir, symlink } from "node:fs/promises";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { promisify } from "node:util";
import { launch, ready, stop } from "../apps/server/dist/child-services.js";
import { HyperbotClient } from "../packages/sdk/dist/index.js";
import { modelReply, startFakeModel } from "../tests/support/openai.mjs";
import { testDirectory } from "../tests/support/process.mjs";

const started = performance.now();
process.umask(0o077);
const cancel = new AbortController();
function interrupt(code) {
  process.exitCode ??= code;
  cancel.abort();
}
process.on("SIGHUP", () => interrupt(129));
process.on("SIGINT", () => interrupt(130));
process.on("SIGTERM", () => interrupt(143));
process.stdout.on("error", error => {
  if (error.code !== "EPIPE") throw error;
  interrupt(141);
});
const python = process.env.HYPERBOT_TEST_PYTHON ?? ".venv/bin/python";
for (const name of Object.keys(process.env)) {
  if (!["PATH", "HOME", "TMPDIR", "TEMP", "TMP", "LANG"].includes(name)) delete process.env[name];
}
await using cleanup = new AsyncDisposableStack();
const scope = { after: fn => cleanup.defer(fn) };
const root = await testDirectory(scope, "sdk-rehearsal-");
const fixture = await startFakeModel(scope, (body, response) => {
  const save = body.messages.some(m => m.role === "user" && String(m.content).includes("save_text_artifact"));
  const finished = body.messages.some(m => m.role === "tool");
  const message = !save || finished ? { role: "assistant", content: save ? "Finished." : "Kestrel" }
    : { role: "assistant", content: null, tool_calls: [{ id: "save", type: "function",
      function: { name: "save_text_artifact", arguments: JSON.stringify({
        name: "handover.md", format: "markdown", text: "# Handover\nReady for review.",
      }) },
    }] };
  modelReply(response, body, message, { id: randomUUID(), model: "review" });
});

const workerToken = randomUUID();
const token = randomUUID();
const signal = AbortSignal.any([cancel.signal, AbortSignal.timeout(180_000)]);
const worker = launch(python, "packages/agent-core/worker/worker.py", {
  HYPERBOT_WORKER_TOKEN: workerToken, HYPERBOT_WORKER_PORT: "0",
  HYPERBOT_MODEL_URL: fixture.url, HYPERBOT_MODEL_KEY: "fixture", HYPERBOT_MODEL: "review",
});
cleanup.defer(() => stop(worker));
const workerUrl = await ready(worker, "Hyperbot worker", signal);
const server = launch(process.execPath, "apps/server/dist/main.js", {
  HYPERBOT_VAULT_KEY: process.env.HYPERBOT_VAULT_KEY, HYPERBOT_WORKER_TOKEN: workerToken, HYPERBOT_WORKER_URL: workerUrl, HYPERBOT_API_TOKEN: token,
  HYPERBOT_DB: join(root, "demo.sqlite"), HYPERBOT_PORT: "0", HYPERBOT_LOG_LEVEL: "warn",
});
cleanup.defer(() => stop(server));
const url = await ready(server, "Hyperbot API", signal);
const admin = new HyperbotClient(url, token);
const user = await admin.createUser("Reviewer");
const app = await admin.createApplication("Tutorial", ["bots"]);
const { credential, token: grant } = await admin.createAppCredential(app.id, user.id, "Local demo");
cleanup.defer(() => admin.revokeAppCredential(app.id, credential.id));
const client = new HyperbotClient(url, grant);
const bot = await client.createBot("Release assistant", "Reply with just the label.");
const chat = await client.createConversation(bot.id);
const run = await client.sendMessage(chat.id, "Reply with Kestrel.", randomUUID());
const done = await client.waitForRun(run.id, undefined, AbortSignal.timeout(90_000));
if (done.state !== "succeeded" || done.output !== "Kestrel") throw new Error("Local reply failed.");
console.log("Local fixture reply:", done.output, `(${Math.ceil((performance.now() - started) / 1000)}s after setup)`);

const modules = join(root, "node_modules/@hyperbot");
await mkdir(modules, { recursive: true });
await symlink(resolve("packages/sdk"), join(modules, "sdk"));
const file = join(root, "reviewed-file.mjs");
await copyFile("examples/reviewed-file.mjs", file);
const key = randomUUID();
async function review(...args) {
  const { stdout } = await promisify(execFile)(process.execPath, [file, key, ...args], {
    cwd: import.meta.main ? process.argv[2] : process.cwd(), env: { HYPERBOT_API_URL: url, HYPERBOT_APP_TOKEN: grant },
  });
  return stdout;
}
await review();
const pending = await client.listActions();
const [action] = pending;
if (pending.length !== 1 || action.status !== "pending" || action.kind !== "approval" ||
    action.toolName !== "save_text_artifact") throw new Error("No file ready for approval.");
console.log("Requested write", JSON.stringify(action.parameters));
console.log("Type approve to download handover.md here. Any other answer declines.");
cancel.signal.throwIfAborted();
const input = createInterface({ input: process.stdin, signal: cancel.signal });
const { value } = await input[Symbol.asyncIterator]().next();
input.close();
const approve = !cancel.signal.aborted && value === "approve";
const result = await review(approve ? "approve" : "deny", action.id);
const files = await client.listArtifacts(action.runId);
if (files.length !== Number(approve)) throw new Error("Unexpected file count.");
if (!cancel.signal.aborted) console.log((approve ? result : await review()).trim().split("\n").at(-1));
