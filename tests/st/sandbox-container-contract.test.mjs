import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, statSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { networkInterfaces } from "node:os";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { startFakeModel, modelReply } from "../support/openai.mjs";
import { spawnWorker, start, stop, testDirectory } from "../support/process.mjs";

const python = process.env.HYPERBOT_TEST_PYTHON ?? ".venv/bin/python";

async function fixtureModel(t) {
  return startFakeModel(t, (body, response, request) => {
    if (request.method === "GET" && request.url?.startsWith("/v1/models")) {
      response.writeHead(200, { "content-type": "application/json" })
        .end(JSON.stringify({ object: "list", data: [{ id: "hyperbot-fixture", object: "model" }] }));
      return;
    }
    if (request.method !== "POST" || request.url !== "/v1/chat/completions") {
      response.writeHead(404).end();
      return;
    }
    modelReply(response, body, { role: "assistant", content: "fixture reply" }, { id: "chatcmpl-fixture", model: "hyperbot-fixture" });
  });
}

async function launchApi(t, dir, { workerUrl = "http://127.0.0.1:8702", env = {}, label = "Hyperbot API listening at " } = {}) {
  const api = randomUUID();
  const server = await start(t, process.execPath, "apps/server/dist/main.js", {
    HYPERBOT_API_TOKEN: api, HYPERBOT_WORKER_TOKEN: randomUUID(), HYPERBOT_WORKER_URL: workerUrl,
    HYPERBOT_DB: join(dir, "hyperbot.sqlite"), HYPERBOT_PORT: "0", HYPERBOT_HOST: undefined, HYPERBOT_DATA_DIR: undefined,
    ...env,
  }, label);
  return { server, api, base: server.address };
}

/** The API log may print a loopback URL even when bound to 0.0.0.0, so inspect the listening sockets. */
async function listeningAddresses(pid, port) {
  const kids = (await promisify(execFile)("ps", ["-o", "pid=,args=", "--ppid", String(pid)]).catch(() => ({ stdout: "" }))).stdout.split("\n")
    .filter((line) => line.includes("apps/server/dist/main.js")).map((line) => Number(line.trim().split(/\s+/)[0]));
  if (kids.length) pid = kids[0];
  const { stdout } = await promisify(execFile)("ss", ["-ltnpH"]);
  return stdout.split("\n").filter((line) => line.includes(`pid=${pid},`)).map((line) => line.trim().split(/\s+/)[3]).filter((a) => a.endsWith(`:${port}`));
}

const externalAddress = Object.values(networkInterfaces()).flat()
  .find((entry) => entry && entry.family === "IPv4" && !entry.internal)?.address;

async function get(base, path, token) {
  const response = await fetch(new URL(path, base), { headers: token ? { authorization: `Bearer ${token}` } : {} });
  return { status: response.status, body: await response.json() };
}

test("ST: the API binds 127.0.0.1 by default and HYPERBOT_HOST overrides the bind address", { timeout: 60_000 }, async (t) => {
  const dir = await testDirectory(t, "hb-host-default-");
  const local = await launchApi(t, dir);
  const localPort = new URL(local.base).port;
  assert.deepEqual(await listeningAddresses(local.server.child.pid, localPort), [`127.0.0.1:${localPort}`]);
  if (externalAddress) await assert.rejects(get(`http://${externalAddress}:${localPort}`, "/health/live"));
  await stop(local.server.child);

  const all = await launchApi(t, await testDirectory(t, "hb-host-all-"), { env: { HYPERBOT_HOST: "0.0.0.0" } });
  const port = new URL(all.server.address).port;
  assert.deepEqual(await listeningAddresses(all.server.child.pid, port), [`0.0.0.0:${port}`]);
  assert.equal((await get(`http://127.0.0.1:${port}`, "/health/live")).status, 200);
  if (externalAddress) assert.equal((await get(`http://${externalAddress}:${port}`, "/health/live")).status, 200);
  await stop(all.server.child);

  const bad = spawn(process.execPath, ["apps/server/dist/main.js"], { env: { ...process.env,
    HYPERBOT_API_TOKEN: randomUUID(), HYPERBOT_WORKER_TOKEN: randomUUID(), HYPERBOT_HOST: "http://bad host/" } });
  let stderr = "";
  bad.stderr.on("data", (chunk) => { stderr += chunk; });
  const [code] = await new Promise((resolve) => bad.on("exit", (...args) => resolve(args)));
  assert.notEqual(code, 0);
  assert.match(stderr, /HYPERBOT_HOST must be a host name or IP address/);
});

test("E2E: headless serve starts when the API listens on 0.0.0.0 and keeps the Worker on loopback", { timeout: 120_000 }, async (t) => {
  const dir = await testDirectory(t, "hb-headless-host-");
  const model = await fixtureModel(t);
  const child = spawn(process.execPath, ["apps/server/dist/headless.js", "serve"], { env: { ...process.env,
    HYPERBOT_API_TOKEN: randomUUID(), HYPERBOT_WORKER_TOKEN: undefined, HYPERBOT_HOST: "0.0.0.0", HYPERBOT_PORT: "0",
    HYPERBOT_DB: join(dir, "hyperbot.sqlite"), HYPERBOT_PYTHON: python,
    HYPERBOT_MODEL: "hyperbot-fixture", HYPERBOT_MODEL_URL: model.url, HYPERBOT_MODEL_KEY: "fixture" },
    stdio: ["ignore", "pipe", "pipe"] });
  t.after(() => stop(child));
  let out = "";
  const port = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("headless startup timed out: " + out)), 90_000);
    const scan = (chunk) => {
      out += chunk;
      const api = /Hyperbot API listening at http:\/\/[^\s]+:(\d+)/.exec(out);
      if (api) { clearTimeout(timer); resolve(api[1]); }
    };
    child.stdout.on("data", scan);
    child.stderr.on("data", scan);
    child.on("exit", (code) => { clearTimeout(timer); reject(new Error(`headless exited (${code}): ${out}`)); });
  });
  assert.match(out, /Hyperbot worker listening at http:\/\/127\.0\.0\.1:\d+/);
  assert.ok((await listeningAddresses(child.pid, port)).includes(`0.0.0.0:${port}`), "headless API should listen on 0.0.0.0");
  let ready;
  for (let i = 0; i < 60; i++) {
    ready = await get(`http://127.0.0.1:${port}`, "/health/ready");
    if (ready.status === 200) break;
    await new Promise((r) => setTimeout(r, 500));
  }
  assert.deepEqual(ready, { status: 200, body: { status: "ready" } });
  child.kill("SIGTERM");
});

test("ST: unauthenticated liveness and readiness probes report status without leaking secrets", { timeout: 90_000 }, async (t) => {
  const dir = await testDirectory(t, "hb-probes-");
  const model = await fixtureModel(t);
  const workerToken = randomUUID();
  const worker = await spawnWorker(t, workerToken, { name: "hyperbot-fixture", url: model.url, key: "loopback-fixture" }, {}, python);
  const api = randomUUID();
  const server = await start(t, process.execPath, "apps/server/dist/main.js", {
    HYPERBOT_API_TOKEN: api, HYPERBOT_WORKER_TOKEN: workerToken, HYPERBOT_WORKER_URL: worker.address,
    HYPERBOT_DB: join(dir, "hyperbot.sqlite"), HYPERBOT_PORT: "0",
  }, "Hyperbot API listening at ");
  const base = server.address;

  assert.deepEqual(await get(base, "/health/live"), { status: 200, body: { status: "ok" } });
  assert.deepEqual(await get(base, "/health/live", "wrong-token-that-is-long-enough"), { status: 200, body: { status: "ok" } });
  let ready;
  for (let i = 0; i < 40; i++) {
    ready = await get(base, "/health/ready");
    if (ready.status === 200) break;
    await new Promise((r) => setTimeout(r, 250));
  }
  assert.deepEqual(ready, { status: 200, body: { status: "ready" } });
  const text = JSON.stringify(ready.body);
  for (const secret of [api, workerToken, dir, "hyperbot-fixture", model.url]) assert.ok(!text.includes(secret));

  // Existing owner endpoints keep requiring the owner credential.
  assert.equal((await get(base, "/v1/health")).status, 401);
  assert.equal((await get(base, "/v1/diagnostics")).status, 401);
  assert.equal((await get(base, "/v1/health", api)).status, 200);

  await stop(worker.child);
  let down;
  for (let i = 0; i < 40; i++) {
    down = await get(base, "/health/ready");
    if (down.status === 503) break;
    await new Promise((r) => setTimeout(r, 250));
  }
  assert.deepEqual(down, { status: 503, body: { status: "not_ready" } });
  assert.deepEqual(await get(base, "/health/live"), { status: 200, body: { status: "ok" } });
  await stop(server.child);
});

test("ST: readiness is 503 when no Worker is reachable", { timeout: 60_000 }, async (t) => {
  const dir = await testDirectory(t, "hb-probes-noworker-");
  const { server, base } = await launchApi(t, dir, { workerUrl: "http://127.0.0.1:9" });
  assert.deepEqual(await get(base, "/health/live"), { status: 200, body: { status: "ok" } });
  assert.deepEqual(await get(base, "/health/ready"), { status: 503, body: { status: "not_ready" } });
  await stop(server.child);
});

test("E2E: SIGTERM drains the server, checkpoints the SQLite WAL and releases the data directory lock", { timeout: 60_000 }, async (t) => {
  const dir = await testDirectory(t, "hb-sigterm-");
  const db = join(dir, "hyperbot.sqlite");
  const { server, api, base } = await launchApi(t, dir);
  const created = await fetch(new URL("/v1/bots", base), { method: "POST",
    headers: { authorization: `Bearer ${api}`, "content-type": "application/json" },
    body: JSON.stringify({ name: "Checkpoint", instructions: "Persist me" }) });
  assert.ok(created.status < 300, `bot creation failed: ${created.status}`);
  const wal = `${db}-wal`;
  assert.ok(existsSync(wal) && statSync(wal).size > 0, "expected committed writes in the WAL before shutdown");

  const exited = new Promise((resolve) => server.child.once("exit", (code, signal) => resolve({ code, signal })));
  server.child.kill("SIGTERM");
  const result = await exited;
  assert.deepEqual(result, { code: 0, signal: null });
  assert.ok(!existsSync(wal) || statSync(wal).size === 0, "WAL should be truncated after shutdown");

  const check = new DatabaseSync(db, { readOnly: true });
  assert.equal(check.prepare("SELECT count(*) AS n FROM bots WHERE name = 'Checkpoint'").get().n, 1);
  check.close();

  // The exclusive lock is released, so the directory can be opened again.
  const again = await launchApi(t, dir);
  assert.equal((await get(again.base, "/health/live")).status, 200);
  await stop(again.server.child);
});

test("ST: HYPERBOT_DATA_DIR places the database and artifacts under one root unless HYPERBOT_DB is set", { timeout: 60_000 }, async (t) => {
  const dir = await testDirectory(t, "hb-dataroot-");
  const root = join(dir, "state");
  const server = await start(t, process.execPath, "apps/server/dist/main.js", {
    HYPERBOT_API_TOKEN: randomUUID(), HYPERBOT_WORKER_TOKEN: randomUUID(), HYPERBOT_WORKER_URL: "http://127.0.0.1:8702",
    HYPERBOT_DB: undefined, HYPERBOT_DATA_DIR: root, HYPERBOT_PORT: "0",
  }, "Hyperbot API listening at ");
  assert.ok(existsSync(join(root, "hyperbot.sqlite")));
  assert.ok(existsSync(join(root, "artifacts")));
  assert.ok(existsSync(join(root, ".hyperbot-instance.sqlite")));
  await stop(server.child);

  const explicit = join(dir, "explicit", "custom.sqlite");
  const other = await start(t, process.execPath, "apps/server/dist/main.js", {
    HYPERBOT_API_TOKEN: randomUUID(), HYPERBOT_WORKER_TOKEN: randomUUID(), HYPERBOT_WORKER_URL: "http://127.0.0.1:8702",
    HYPERBOT_DB: explicit, HYPERBOT_DATA_DIR: root, HYPERBOT_PORT: "0",
  }, "Hyperbot API listening at ");
  assert.ok(existsSync(explicit));
  await stop(other.child);
});

test("UT: worker model URL validation rejects remote HTTP unless explicitly allowed", async () => {
  const script = `
import importlib.util, json, sys
sys.path.insert(0, "packages/agent-core/worker")
spec = importlib.util.spec_from_file_location("worker", "packages/agent-core/worker/worker.py")
worker = importlib.util.module_from_spec(spec)
sys.modules["worker"] = worker
spec.loader.exec_module(worker)
base = {"HYPERBOT_MODEL": "fixture", "HYPERBOT_MODEL_KEY": "fixture"}
cases = [
  {"HYPERBOT_MODEL_URL": "http://litellm:4000/v1"},
  {"HYPERBOT_MODEL_URL": "http://litellm:4000/v1", "HYPERBOT_ALLOW_INSECURE_MODEL_HTTP": "0"},
  {"HYPERBOT_MODEL_URL": "http://litellm:4000/v1", "HYPERBOT_ALLOW_INSECURE_MODEL_HTTP": "yes"},
  {"HYPERBOT_MODEL_URL": "http://litellm:4000/v1", "HYPERBOT_ALLOW_INSECURE_MODEL_HTTP": "1"},
  {"HYPERBOT_MODEL_URL": "http://litellm:4000/v1", "HYPERBOT_ALLOW_INSECURE_MODEL_HTTP": "true"},
  {"HYPERBOT_MODEL_URL": "http://litellm:4000/v1", "HYPERBOT_ALLOW_INSECURE_MODEL_HTTP": "TRUE"},
  {"HYPERBOT_MODEL_URL": "http://127.0.0.1:4000/v1"},
  {"HYPERBOT_MODEL_URL": "https://models.example/v1"},
  {"HYPERBOT_MODEL_URL": "ftp://models.example/v1", "HYPERBOT_ALLOW_INSECURE_MODEL_HTTP": "1"},
]
out = []
for case in cases:
    try:
        out.append(worker.model_settings({**base, **case})[1])
    except SystemExit as error:
        out.append("error: " + str(error))
print(json.dumps(out))
`;
  const { execFile } = await import("node:child_process");
  const { promisify } = await import("node:util");
  const { stdout } = await promisify(execFile)(python, ["-c", script]);
  assert.deepEqual(JSON.parse(stdout), [
    "error: HYPERBOT_MODEL_URL must use HTTPS for remote models",
    "error: HYPERBOT_MODEL_URL must use HTTPS for remote models",
    "error: HYPERBOT_MODEL_URL must use HTTPS for remote models",
    "http://litellm:4000/v1",
    "http://litellm:4000/v1",
    "http://litellm:4000/v1",
    "http://127.0.0.1:4000/v1",
    "https://models.example/v1",
    "error: Set a valid HYPERBOT_MODEL_URL",
  ]);
});

test("UT: the official server image declares the generic container contract", async () => {
  const dockerfile = await readFile("Dockerfile", "utf8");
  assert.match(dockerfile, /^USER 10001:10001$/m);
  assert.match(dockerfile, /^ENTRYPOINT \["\/usr\/bin\/tini", "--", /m);
  assert.match(dockerfile, /^CMD \[\]$/m);
  assert.match(dockerfile, /HYPERBOT_DATA_DIR=\/data/);
  assert.doesNotMatch(dockerfile, /docker\.sock/i);
  const entry = await readFile("deploy/hyperbot-entrypoint.sh", "utf8");
  assert.match(entry, /exec node apps\/server\/dist\/headless\.js serve/);
});

async function freePort() {
  const { createServer } = await import("node:net");
  const probe = createServer();
  await new Promise((resolve) => probe.listen(0, "127.0.0.1", resolve));
  const { port } = probe.address();
  await new Promise((resolve) => probe.close(resolve));
  return port;
}

test("ST: readiness stays 503 while the Worker is down and turns 200 once the Worker is up", { timeout: 90_000 }, async (t) => {
  const dir = await testDirectory(t, "hb-ready-transition-");
  const model = await fixtureModel(t);
  const workerPort = await freePort();
  const workerToken = randomUUID();
  const api = randomUUID();
  const server = await start(t, process.execPath, "apps/server/dist/main.js", {
    HYPERBOT_API_TOKEN: api, HYPERBOT_WORKER_TOKEN: workerToken, HYPERBOT_WORKER_URL: `http://127.0.0.1:${workerPort}`,
    HYPERBOT_DB: join(dir, "hyperbot.sqlite"), HYPERBOT_PORT: "0",
  }, "Hyperbot API listening at ");
  const base = server.address;
  assert.deepEqual(await get(base, "/health/live"), { status: 200, body: { status: "ok" } });
  const before = await get(base, "/health/ready");
  assert.deepEqual(before, { status: 503, body: { status: "not_ready" } });

  await spawnWorker(t, workerToken, { name: "hyperbot-fixture", url: model.url, key: "loopback-fixture" },
    { HYPERBOT_WORKER_PORT: String(workerPort) }, python);
  let after;
  for (let i = 0; i < 80; i++) {
    after = await get(base, "/health/ready");
    if (after.status === 200) break;
    await new Promise((r) => setTimeout(r, 250));
  }
  assert.deepEqual(after, { status: 200, body: { status: "ready" } });
  for (const secret of [api, workerToken, dir, "hyperbot-fixture", model.url]) {
    assert.ok(!JSON.stringify(before.body).includes(secret) && !JSON.stringify(after.body).includes(secret));
  }
  await stop(server.child);
});

test("E2E: headless server with HYPERBOT_HOST and HYPERBOT_DATA_DIR serves probes, survives SIGTERM with a checkpointed WAL", { timeout: 150_000 }, async (t) => {
  const dir = await testDirectory(t, "hb-e2e-contract-");
  const root = join(dir, "data-root");
  const model = await fixtureModel(t);
  const api = randomUUID();
  const launch = () => {
    const child = spawn(process.execPath, ["apps/server/dist/headless.js", "serve"], { env: { ...process.env,
      HYPERBOT_API_TOKEN: api, HYPERBOT_WORKER_TOKEN: undefined, HYPERBOT_HOST: "0.0.0.0", HYPERBOT_PORT: "0",
      HYPERBOT_DB: undefined, HYPERBOT_DATA_DIR: root, HYPERBOT_PYTHON: python,
      HYPERBOT_MODEL: "hyperbot-fixture", HYPERBOT_MODEL_URL: model.url, HYPERBOT_MODEL_KEY: "fixture" },
      stdio: ["ignore", "pipe", "pipe"] });
    t.after(() => stop(child));
    let out = "";
    const port = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("headless startup timed out: " + out)), 90_000);
      const scan = (chunk) => {
        out += chunk;
        const api = /Hyperbot API listening at http:\/\/[^\s]+:(\d+)/.exec(out);
        if (api) { clearTimeout(timer); resolve(api[1]); }
      };
      child.stdout.on("data", scan);
      child.stderr.on("data", scan);
      child.on("exit", (code) => { clearTimeout(timer); reject(new Error(`headless exited (${code}): ${out}`)); });
    });
    return { child, port, output: () => out };
  };
  const waitReady = async (port) => {
    let ready;
    for (let i = 0; i < 120; i++) {
      ready = await get(`http://127.0.0.1:${port}`, "/health/ready").catch(() => undefined);
      if (ready?.status === 200) break;
      await new Promise((r) => setTimeout(r, 500));
    }
    return ready;
  };

  const first = launch();
  const port = await first.port;
  const base = `http://127.0.0.1:${port}`;
  assert.deepEqual(await get(base, "/health/live"), { status: 200, body: { status: "ok" } });
  assert.deepEqual(await waitReady(port), { status: 200, body: { status: "ready" } });
  if (externalAddress) assert.equal((await get(`http://${externalAddress}:${port}`, "/health/live")).status, 200);
  assert.match(first.output(), /Hyperbot worker listening at http:\/\/127\.0\.0\.1:\d+/);

  const db = join(root, "hyperbot.sqlite");
  assert.ok(existsSync(db), "database lives under HYPERBOT_DATA_DIR");
  assert.ok(existsSync(join(root, "artifacts")), "artifacts live under HYPERBOT_DATA_DIR");
  const created = await fetch(new URL("/v1/bots", base), { method: "POST",
    headers: { authorization: `Bearer ${api}`, "content-type": "application/json" },
    body: JSON.stringify({ name: "E2E checkpoint", instructions: "Persist me" }) });
  assert.ok(created.status < 300, `bot creation failed: ${created.status}`);
  const bot = await created.json();
  const wal = `${db}-wal`;
  assert.ok(existsSync(wal) && statSync(wal).size > 0, "expected committed writes in the WAL before shutdown");

  const exited = new Promise((resolve) => first.child.once("exit", (code, signal) => resolve({ code, signal })));
  first.child.kill("SIGTERM");
  const result = await Promise.race([exited, new Promise((resolve) => setTimeout(() => resolve("timeout"), 45_000))]);
  assert.deepEqual(result, { code: 0, signal: null }, "headless launcher exits cleanly on SIGTERM");
  assert.ok(!existsSync(wal) || statSync(wal).size === 0, "WAL should be truncated after shutdown");
  const check = new DatabaseSync(db, { readOnly: true });
  assert.equal(check.prepare("PRAGMA integrity_check").get().integrity_check, "ok");
  assert.equal(check.prepare("SELECT count(*) AS n FROM bots WHERE name = 'E2E checkpoint'").get().n, 1);
  check.close();

  // Restart on the same data root: the lock was released and the data is still there.
  const second = launch();
  const port2 = await second.port;
  assert.deepEqual(await waitReady(port2), { status: 200, body: { status: "ready" } });
  const listed = await fetch(new URL(`/v1/bots/${bot.id}`, `http://127.0.0.1:${port2}`), { headers: { authorization: `Bearer ${api}` } });
  assert.equal(listed.status, 200);
  assert.equal((await listed.json()).name, "E2E checkpoint");
  const exited2 = new Promise((resolve) => second.child.once("exit", (code, signal) => resolve({ code, signal })));
  second.child.kill("SIGTERM");
  assert.deepEqual(await exited2, { code: 0, signal: null });
});
