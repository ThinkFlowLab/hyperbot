import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { HyperbotClient } from "../../packages/sdk/dist/index.js";
import { startFakeModel, modelReply } from "../support/openai.mjs";
import { testDirectory, spawnWorker, start, stop } from "../support/process.mjs";

test("profiles omit integrations from minimal startup and preserve Bot data when an application provider is installed", async (t) => {
  const folder = await testDirectory(t, "hyperbot-profiles-");
  const hook = join(folder, "minimal.mjs");
  await writeFile(hook, `import { registerHooks } from "node:module";
registerHooks({ resolve(url, context, next) {
  if (/composio\\.js|docker-computer\\.js|remote-computer\\.js|schedule-api\\.js|webhook-api\\.js|@composio\\/core|@hyperbot\\/(?:local-app|automation|composio|computer\\/(?:docker|remote|host))/.test(url)) {
    throw new Error(\"Minimal profile loaded an application adapter\");
  }
  return next(url, context);
} });`);
  const profile = join(folder, "application.json");
  await writeFile(profile, JSON.stringify({ base: "application", extensions: ["./desktop.mjs", "./runtime.mjs"], disableFeatures: ["webhooks"] }));
  const execution = new URL("../../packages/execution/dist/index.js", import.meta.url);
  const http = new URL("../../packages/http/dist/index.js", import.meta.url);
  await writeFile(join(folder, "runtime.mjs"), `import { createQueue, executionServices } from ${JSON.stringify(execution.href)};
    import { createApi, httpServices } from ${JSON.stringify(http.href)};
    export default { apiVersion: 1, id: "fixture-runtime", version: "1", plugins: [{
      id: "fixture-queue", version: "1", provides: [executionServices.queue], activate(host) {
        host.provide(executionServices.queue, (store, runtime, contexts, memories, retriever, report, tools, artifacts, _limit, ...options) =>
          createQueue(store, runtime, contexts, memories, retriever, report, tools, artifacts, 4, ...options));
      },
    }, {
      id: "fixture-api", version: "1", requires: [executionServices.queue], provides: [httpServices.api], activate(host) {
        const queueFactory = host.require(executionServices.queue);
        host.provide(httpServices.api, (options) => {
          const app = createApi({ ...options, queueFactory });
          app.addHook("onRequest", async (_request, reply) => { reply.header("x-profile-fixture", "application"); });
          return app;
        });
      },
    }] };`);
  await writeFile(join(folder, "desktop.mjs"), `const computerBackend = { id: "computer-backend" };
export default { apiVersion: 1, id: "fixture-desktop", version: "1", plugins: [{
  id: "profile-computer-backend", version: "1", provides: [computerBackend], activate(host) {
    const running = new Set();
    host.provide(computerBackend, { backend: {
      width: 900, height: 600, async running() { return [...running]; },
      async start(id) { running.add(id); }, async stop(id) { running.delete(id); },
      async computerUse() { throw new Error("The guide cannot start the desktop"); },
      async snapshot() { throw new Error("Unused in this fixture"); }, async input() {}, async clearClipboard() {},
    } });
  },
}] };`);
  const calls = [];
  const model = await startFakeModel(t, (body, response) => {
    calls.push(body);
    if (JSON.stringify(body.messages).includes("Inspect UI controls")) {
      const completed = new Set(body.messages.filter(m => m.role === "tool").map(m => m.tool_call_id));
      const next = !completed.has("discover") ? ["discover", "tool_search", { query: "select:computer_use,read_skill" }]
        : !completed.has("guide") ? ["guide", "read_skill", { name: "computer-use" }] : null;
      if (next) return modelReply(response, body, { role: "assistant", content: null, tool_calls: [{
        id: next[0], type: "function", function: { name: next[1], arguments: JSON.stringify(next[2]) },
      }] }, { id: randomUUID(), model: "profile-fixture" });
    }
    modelReply(response, body, { role: "assistant", content: "Profile ready." }, { id: randomUUID(), model: "profile-fixture" });
  });
  const workerToken = "profile-fixture-worker-credential";
  const worker = await spawnWorker(t, workerToken, { name: "profile-fixture", url: model.url });
  const token = "profile-fixture-api-credential";
  const boot = (options) => start(t, process.execPath, "apps/server/dist/main.js", {
    HYPERBOT_PORT: "0", HYPERBOT_API_TOKEN: token, HYPERBOT_WORKER_TOKEN: workerToken,
    HYPERBOT_WORKER_URL: worker.address, HYPERBOT_DB: join(folder, "state.db"),
    HYPERBOT_DESKTOP_SOCKET: "", HYPERBOT_COMPOSIO_API_KEY: "",
    HYPERBOT_COMPOSIO_TOOLKITS: "", ...options,
  }, "Hyperbot API listening at ");
  const unavailable = { status: 503, code: "capability_unavailable" };
  const minimal = await boot({ HYPERBOT_PROFILE: "minimal", NODE_OPTIONS: `--import=${pathToFileURL(hook).href}`,
    HYPERBOT_DESKTOP_SOCKET: "/unused", HYPERBOT_COMPOSIO_API_KEY: "unused" });
  const solo = new HyperbotClient(minimal.address, token);
  const caps = await solo.capabilities();
  await assert.rejects(solo.mcpCalls(), { status: 404 });
  for (const feature of ["desktop-cua", "app-connections", "connection-settings", "group-chat", "webhooks", "schedules"]) assert(!caps.features.includes(feature));
  const bot = await solo.createBot("Profile test", "Answer plainly.");
  const computer = await solo.botComputer(bot.id);
  assert.equal(computer.state, "disabled");
  await assert.rejects(solo.wakeComputer(bot.id), unavailable);
  await assert.rejects(solo.setComputerTrust(bot.id, null), unavailable);
  await assert.rejects(solo.listConnections(), unavailable);
  const run = await solo.createRun(bot.id, "Check the profile", randomUUID());
  assert.equal((await solo.waitForRun(run.id, undefined, AbortSignal.timeout(5_000))).output, "Profile ready.");
  await stop(minimal.child);
  const db = new DatabaseSync(join(folder, "state.db"), { readOnly: true });
  try {
    const tables = db.prepare("SELECT name FROM pragma_table_list WHERE schema='main' AND type='table' AND name NOT GLOB 'sqlite_*'").all();
    assert.ok(tables.length < 50);
    for (const name of ["schedules", "webhooks", "connector_triggers", "memories", "memory_revisions"]) assert.ok(!tables.some(row => row.name === name));
  } finally { db.close(); }

  const application = await boot({ HYPERBOT_PROFILE: profile });
  const full = new HyperbotClient(application.address, token);
  const health = await fetch(new URL("/v1/health", application.address), { headers: { authorization: `Bearer ${token}` } });
  assert.equal(health.headers.get("x-profile-fixture"), "application");
  assert.equal((await health.json()).queue.limit, 4);
  const callback = await fetch(new URL("/internal/v1/agent-state", application.address), {
    method: "POST", headers: { authorization: `Bearer ${token}`, "Content-Type": "application/json" }, body: "{}",
  });
  assert.equal(callback.status, 404);
  const installed = await full.capabilities();
  assert(installed.features.includes("group-chat"));
  assert(installed.features.includes("connection-settings"));
  assert(!installed.features.includes("app-connections"));
  assert(installed.features.includes("desktop-cua"));
  assert(!installed.features.includes("webhooks"));
  assert(!installed.features.includes("webhook-conditions"));
  const awake = await full.wakeComputer(bot.id);
  assert.equal(awake.id, computer.id);
  assert.equal(awake.width, 900);
  assert.equal((await full.getRun(run.id)).output, "Profile ready.");
  assert(!JSON.stringify(calls).includes("computer-use: Drive"));
  await full.setBotTool(bot.id, "computer_use", true);
  const review = await full.createRun(bot.id, "Inspect UI controls", randomUUID());
  assert.equal((await full.waitForRun(review.id, undefined, AbortSignal.timeout(10000))).output, "Profile ready.");
  const steps = calls.filter(b => JSON.stringify(b.messages).includes("Inspect UI controls"));
  assert.equal(steps.length, 3);
  assert(!JSON.stringify(steps[0]).includes("class Computer:"));
  assert(steps[1].tools.some(t => t.function.name === "computer_use"));
  assert(steps[2].messages.some(m => m.role === "tool" && m.content.includes("class Computer:")));
  const room = await full.createGroup("Explicit application profile");
  await stop(application.child);

  const defaultProfile = await boot({ HYPERBOT_PROFILE: "" });
  const personal = new HyperbotClient(defaultProfile.address, token);
  assert(!(await personal.capabilities()).features.includes("group-chat"));
  await assert.rejects(personal.createGroup("Disabled by default"), unavailable);
  assert.equal((await personal.getRun(run.id)).output, "Profile ready.");
  await stop(defaultProfile.child);

  const reopened = await boot({ HYPERBOT_PROFILE: profile });
  const shared = new HyperbotClient(reopened.address, token);
  assert.equal((await shared.conversation(room.id)).kind, "group");
});
