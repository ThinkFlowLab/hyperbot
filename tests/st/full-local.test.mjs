import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { readFile, stat, writeFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { execFile } from "node:child_process";
import test from "node:test";
import { toolServices } from "../../packages/core/dist/index.js";
import { activateHyperbotProfile } from "../../packages/platform/dist/index.js";
import { loadProfile } from "../../packages/platform/dist/profile.js";
import { HyperbotClient } from "../../packages/sdk/dist/index.js";
import { installClis } from "../support/local-harness.mjs";
import { fullLocalTools, openFullLocalBot } from "../../examples/full-local-profile.mjs";
import { startFakeModel, modelReply } from "../support/openai.mjs";
import { testDirectory, spawnApi, start, stop } from "../support/process.mjs";

const fullProfile = resolve("examples/full-local.profile.json");


test("full-local profile offers local_bash without a Docker sandbox image", async (t) => {
  const directory = await testDirectory(t, "hyperbot-full-local-bash-");
  const { host } = await activateHyperbotProfile({
    database: ":memory:",
    profile: fullProfile,
    worker: { url: "http://127.0.0.1:1", token: "fixture" },
    env: {
      HYPERBOT_DOCKER_COMMAND: join(directory, "missing-docker"),
      HYPERBOT_LOCAL_WORKSPACE: directory,
      DEEPSEEK_API_KEY: "fixture-search-key",
    },
  });
  t.after(() => host.close());
  const local = host.collect(toolServices.scoped).find(({ owner }) => owner.id === "local-bash-tools");
  assert.ok(local, "local_bash plugin should load without Docker");
  assert.deepEqual(local.value.definitions({}).map(({ definition }) => definition.name), ["local_bash", "export_local_file"]);
});

test("the full-local profile loads the bundled extension module", async () => {
  const profile = await loadProfile({ HYPERBOT_PROFILE: fullProfile });
  assert.equal(profile.extensions.length, 1);
  assert.match(profile.extensions[0], /full-local-plugin\.mjs$/);
  assert.ok(profile.features.enabled("group-chat"));
});

test("full-local startup enables web research tools on the launcher Bot", { timeout: 60_000 }, async (t) => {
  const directory = await testDirectory(t, "hyperbot-full-local-");
  const model = await startFakeModel(t, (body, response) => {
    modelReply(response, body, { role: "assistant", content: "Full local fixture." }, {
      id: randomUUID(), model: "full-local-fixture",
    });
  });

  const workerToken = randomUUID();
  const worker = await start(t, process.env.HYPERBOT_TEST_PYTHON ?? ".venv/bin/python",
    "packages/agent-core/worker/worker.py", {
      HYPERBOT_WORKER_PORT: "0", HYPERBOT_WORKER_TOKEN: workerToken,
      HYPERBOT_MODEL: "full-local-fixture",
      HYPERBOT_MODEL_URL: model.url,
      HYPERBOT_MODEL_KEY: "fixture",
    }, "Hyperbot worker listening at ");

  const apiToken = randomUUID().replaceAll("-", "") + randomUUID().replaceAll("-", "");
  const server = await spawnApi(t, worker, { api: apiToken, worker: workerToken }, join(directory, "state.sqlite"), {
    HYPERBOT_PROFILE: fullProfile, HYPERBOT_COMPOSIO_API_KEY: "", HYPERBOT_COMPOSIO_TOOLKITS: "", HYPERBOT_DESKTOP_IMAGE: "",
    DEEPSEEK_API_KEY: "fixture-search-key",
  });

  const client = new HyperbotClient(server.address, apiToken);
  const caps = await client.capabilities();
  assert.ok(caps.botTools?.includes("web_search"), "web_search should be registered");
  assert.ok(caps.botTools?.includes("fetch_webpage"), "fetch_webpage should be registered");
  assert.ok(caps.botTools?.includes("generate_pptx"), "generate_pptx should be registered");
  // computer_shell appears in botTools only when a desktop backend is configured.

  const bot = await openFullLocalBot(client);
  const again = await openFullLocalBot(client);
  assert.equal(again.id, bot.id);

  const enabled = new Set((await client.listBotTools(bot.id)).filter((tool) => tool.enabled).map((tool) => tool.name));
  for (const name of ["web_search", "fetch_webpage", "generate_pptx", "generate_xlsx", "generate_docx", "generate_pdf", "ask_user"]) {
    assert.ok(enabled.has(name), `expected ${name} enabled`);
  }
  for (const name of fullLocalTools) {
    if (caps.botTools?.includes(name)) assert.ok(enabled.has(name), `preferred tool ${name} should be enabled`);
  }
  await client.setBotTool(bot.id, "web_search", false);
  for (const id of [undefined, bot.id]) {
    const reopened = await openFullLocalBot(client, id);
    assert.equal((await client.listBotTools(reopened.id)).find(t => t.name === "web_search").enabled, false);
  }
});

test("pnpm full starts API, Worker, and Chat with the full-local profile", { timeout: 90_000 }, async (t) => {
  const directory = await testDirectory(t, "hyperbot-full-serve-");
  const model = await startFakeModel(t, (body, response) => {
    modelReply(response, body, { role: "assistant", content: "Launcher fixture." }, {
      id: randomUUID(), model: "full-serve-fixture",
    });
  });

  const mock = join(directory, "mock-composio.mjs");
  await writeFile(mock, `
    const original = globalThis.fetch;
    globalThis.fetch = async (url, opts) => {
      if (!String(url).startsWith("https://backend.composio.dev/")) return original(url, opts);
      const key = new Headers(opts.headers).get("x-api-key");
      if (key === "invalid-project-key") return new Response("denied", { status: 401 });
      if (key === "network-error-key") throw new Error("network unavailable");
      if (String(url).includes("/auth_configs?limit=1") && opts.redirect === "error") return Response.json({ items: [] });
      return Response.json({ items: [{ slug: key === "replacement-key" ? "gmail" : "github", name: "Fixture" }] });
    };
  `);
  await installClis(directory);
  const env = {
    HOME: directory, PATH: directory + ":" + process.env.PATH,
    HYPERBOT_LOCAL_HARNESSES: "codex,claude",
    NODE_OPTIONS: "--import=" + pathToFileURL(mock).href,
    HYPERBOT_FULL_DIR: directory,
    HYPERBOT_PERSONAL_DIR: directory,
    HYPERBOT_MODEL: "full-serve-fixture",
    HYPERBOT_MODEL_URL: model.url,
    HYPERBOT_MODEL_KEY: "fixture",
    HYPERBOT_CHAT_PORT: "0",
    HYPERBOT_API_URL: "",
    HYPERBOT_API_TOKEN: "",
    HYPERBOT_CHAT_CREDENTIAL: "",
    HYPERBOT_CHAT_ACCESS_KEY: "",
    HYPERBOT_BOT_ID: "",
    HYPERBOT_COMPOSIO_API_KEY: "",
    HYPERBOT_COMPOSIO_TOOLKITS: "",
    HYPERBOT_DESKTOP_IMAGE: "",
    DEEPSEEK_API_KEY: "fixture-search-key",
    HYPERBOT_PYTHON: process.env.HYPERBOT_TEST_PYTHON ?? ".venv/bin/python",
  };
  // The headless CI job runs `pnpm build` but not `pnpm build:chat`; build Chat here when it is missing.
  if (!existsSync("apps/chat/dist/main.js")) {
    // --force: a stale tsbuildinfo must not make tsc skip emitting the missing dist.
    // Call tsc directly: under CI=true, pnpm may reinstall in production mode and drop dev dependencies.
    await promisify(execFile)(process.execPath, ["node_modules/typescript/bin/tsc", "-b", "apps/chat", "--force"], { timeout: 120_000 });
  }
  const launcher = await start(t, process.execPath, "examples/full-local-server.mjs", env,
    "Hyperbot full local ready at ");
  assert.match(launcher.address, /^http:\/\/127\.0\.0\.1:[1-9]\d*$/);

  const session = JSON.parse(await readFile(join(directory, "session.json"), "utf8"));
  assert.equal(session.baseUrl, launcher.address);
  assert.match(session.chatUrl, /^http:\/\/127\.0\.0\.1:[1-9]\d*$/);
  assert.ok(session.chatAccessKey.length >= 24);

  const client = new HyperbotClient(session.baseUrl, session.token);
  const tools = await client.listBotTools(session.botId);
  const enabled = new Set(tools.filter((tool) => tool.enabled).map((tool) => tool.name));
  assert.ok(enabled.has("web_search"));
  assert.ok(enabled.has("fetch_webpage"));

  const chatPage = await fetch(session.chatUrl);
  assert.equal(chatPage.status, 200);
  const headers = { origin: session.chatUrl, "content-type": "application/json" };
  const chat = (path, body, method = body ? "POST" : "GET") => fetch(session.chatUrl + "/api/" + path,
    { method, headers, body: JSON.stringify(body) });
  assert.equal((await chat("local/composio-key", { key: "unauthenticated" })).status, 401);
  const signIn = await chat("sign-in", { key: session.chatAccessKey });
  assert.ok(signIn.ok);
  headers.cookie = signIn.headers.get("set-cookie").split(";")[0];
  const { starterTools, preselectTools, localHarnesses } = await (await chat("overview")).json();
  assert.deepEqual(localHarnesses.map(item => item.id), ["codex", "claude"]);
  for (const cli of localHarnesses) assert.deepEqual([...cli.tools].sort(), [
    "ask_user", "harness_connectors", "workspace_ask", "workspace_auto", "workspace_chat",
  ]);
  const local = await (await chat("bots", { name: "Local", instructions: "Brief", harnessId: "claude" })).json();
  const { credential } = JSON.parse(await readFile(join(directory, "chat-access.json"), "utf8"));
  const operator = new HyperbotClient(launcher.address, credential);
  const localRun = await operator.createRun(local.id, "hello", randomUUID());
  assert.equal((await operator.waitForRun(localRun.id, undefined, t.signal)).output, "claude|Local|Brief|hello||");
  assert.equal(preselectTools, true);
  assert.deepEqual([...starterTools].sort(), [...(await client.capabilities()).botTools].sort());
  assert.ok(starterTools.includes("web_search"));
  assert.ok(starterTools.includes("generate_pptx"));
  assert.ok(starterTools.includes("get_utc_time"));
  const create = { name: "Reader", instructions: "Read.", key: randomUUID(), enabledTools: starterTools };
  const reader = await (await chat("bots", create)).json();
  const grants = async id => (await (await chat("bots/" + id + "/tools")).json())
    .filter(tool => tool.enabled).map(tool => tool.name).sort();
  assert.deepEqual(await grants(reader.id), [...starterTools].sort());
  assert.ok((await chat("bots/" + reader.id + "/tools", { name: "web_search", enabled: false }, "PUT")).ok);
  assert.equal((await (await chat("bots", create)).json()).id, reader.id);
  assert.ok(!(await grants(reader.id)).includes("web_search"));
  const restricted = await (await chat("bots", { ...create, key: randomUUID(), enabledTools: [] })).json();
  assert.deepEqual(await grants(restricted.id), []);
  assert.equal((await chat("bots", { ...create, key: randomUUID(), enabledTools: ["computer_shell"] })).status, 400);
  const path = join(directory, "composio.key");
  assert.equal((await chat("local/composio-key", { key: "invalid key" })).status, 400);
  assert(!existsSync(path));
  assert((await client.capabilities()).features.includes("app-connections"));
  assert.deepEqual((await client.connectorToolkits()).map(t => t.slug), ["github_native"]);
  assert.equal((await (await chat("overview")).json()).projectKeySetup.configured, false);
  assert.equal((await chat("local/composio-key", { key: "invalid-project-key" })).status, 400);
  assert(!existsSync(path));
  const key = "fixture-" + randomUUID();
  assert.deepEqual(await (await chat("local/composio-key", { key })).json(), { configured: true });
  assert.equal(await readFile(path, "utf8"), key);
  assert.equal((await stat(path)).mode & 0o777, 0o600);
  assert(!(await (await chat("overview")).text()).includes(key));
  assert(!launcher.diagnostics().includes(key));
  assert((await client.capabilities()).features.includes("app-connections"));
  assert.deepEqual((await client.connectorToolkits()).map(t => t.slug), ["github_native", "github"]);
  assert.equal((await chat("local/composio-key", { key: "network-error-key" })).status, 502);
  assert.equal(await readFile(path, "utf8"), key);
  assert.deepEqual((await client.connectorToolkits()).map(t => t.slug), ["github_native", "github"]);
  assert.ok((await chat("local/composio-key", { key: "replacement-key" })).ok);
  assert.deepEqual((await client.connectorToolkits()).map(t => t.slug), ["github_native", "gmail"]);
  await stop(launcher.child);
  const restarted = await start(t, process.execPath, "examples/full-local-server.mjs", env, "Hyperbot full local ready at ");
  const next = JSON.parse(await readFile(join(directory, "session.json"), "utf8"));
  assert((await new HyperbotClient(restarted.address, next.token).capabilities()).features.includes("app-connections"));
  assert(!restarted.diagnostics().includes(key));
});
