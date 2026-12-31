// Unit tests for the generic sandbox container contract helpers.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { promisify } from "node:util";
import { apiBindHost, databasePath } from "../../apps/server/dist/server-config.js";
import { livenessBody, readinessResponse } from "../../packages/http/dist/health-probes.js";
import { checkpointWalTruncate } from "../../packages/persistence/dist/wal-checkpoint.js";
import { Store } from "../../packages/persistence/dist/store.js";
import { testDirectory } from "../support/process.mjs";

const python = process.env.HYPERBOT_TEST_PYTHON ?? ".venv/bin/python";

test("UT: HYPERBOT_HOST defaults to 127.0.0.1 and accepts explicit hosts", () => {
  assert.equal(apiBindHost({}), "127.0.0.1");
  assert.equal(apiBindHost({ HYPERBOT_HOST: "" }), "127.0.0.1");
  assert.equal(apiBindHost({ HYPERBOT_HOST: "   " }), "127.0.0.1");
  assert.equal(apiBindHost({ HYPERBOT_HOST: "0.0.0.0" }), "0.0.0.0");
  assert.equal(apiBindHost({ HYPERBOT_HOST: " 0.0.0.0 " }), "0.0.0.0");
  assert.equal(apiBindHost({ HYPERBOT_HOST: "::" }), "::");
  assert.equal(apiBindHost({ HYPERBOT_HOST: "[::]" }), "::");
  assert.equal(apiBindHost({ HYPERBOT_HOST: "localhost" }), "localhost");
});

test("UT: HYPERBOT_HOST rejects values that are not a host name or IP address", () => {
  for (const bad of ["http://0.0.0.0", "bad host", "host/path", "a@b", "0.0.0.0?x"]) {
    assert.throws(() => apiBindHost({ HYPERBOT_HOST: bad }), /HYPERBOT_HOST must be a host name or IP address/, bad);
  }
});

test("UT: HYPERBOT_DATA_DIR selects one data root and HYPERBOT_DB keeps precedence", () => {
  assert.equal(databasePath({}), "data/hyperbot.sqlite");
  assert.equal(databasePath({ HYPERBOT_DATA_DIR: "/data" }), "/data/hyperbot.sqlite");
  assert.equal(databasePath({ HYPERBOT_DATA_DIR: "/data///" }), "/data/hyperbot.sqlite");
  assert.equal(databasePath({ HYPERBOT_DATA_DIR: "  " }), "data/hyperbot.sqlite");
  assert.equal(databasePath({ HYPERBOT_DATA_DIR: "/data", HYPERBOT_DB: "/srv/custom.sqlite" }), "/srv/custom.sqlite");
  assert.equal(databasePath({ HYPERBOT_DB: ":memory:" }), ":memory:");
});

test("UT: health probe bodies contain only a status word", () => {
  assert.deepEqual(livenessBody(), { status: "ok" });
  assert.deepEqual(readinessResponse(true), { code: 200, body: { status: "ready" } });
  assert.deepEqual(readinessResponse(false), { code: 503, body: { status: "not_ready" } });
  for (const body of [livenessBody(), readinessResponse(true).body, readinessResponse(false).body]) {
    assert.deepEqual(Object.keys(body), ["status"]);
  }
});

test("UT: checkpointWalTruncate folds WAL frames into the database and truncates the WAL", async (t) => {
  const dir = await testDirectory(t, "hb-wal-ut-");
  const file = join(dir, "unit.sqlite");
  const db = new DatabaseSync(file);
  db.exec("PRAGMA journal_mode = WAL; CREATE TABLE t (v TEXT)");
  const insert = db.prepare("INSERT INTO t VALUES (?)");
  for (let i = 0; i < 200; i++) insert.run(`row-${i}`);
  const wal = `${file}-wal`;
  assert.ok(existsSync(wal) && statSync(wal).size > 0, "writes should land in the WAL first");
  const result = checkpointWalTruncate(db);
  assert.deepEqual(result, { busy: 0, log: 0, checkpointed: 0 });
  assert.equal(statSync(wal).size, 0, "TRUNCATE leaves an empty WAL");
  assert.ok(statSync(file).size > 4096, "database file holds the checkpointed pages");
  db.close();

  const reader = new DatabaseSync(file, { readOnly: true });
  assert.equal(reader.prepare("SELECT count(*) AS n FROM t").get().n, 200);
  reader.close();
});

test("UT: checkpointWalTruncate reports undefined instead of throwing on a closed connection", async (t) => {
  const dir = await testDirectory(t, "hb-wal-closed-");
  const db = new DatabaseSync(join(dir, "closed.sqlite"));
  db.close();
  assert.equal(checkpointWalTruncate(db), undefined);
});

test("UT: Store.close checkpoints the WAL before closing", async (t) => {
  const dir = await testDirectory(t, "hb-wal-store-");
  const file = join(dir, "hyperbot.sqlite");
  const store = new Store(file);
  store.createBot("Checkpoint", "Persist me");
  const wal = `${file}-wal`;
  assert.ok(existsSync(wal) && statSync(wal).size > 0);
  store.close();
  assert.ok(!existsSync(wal) || statSync(wal).size === 0, "WAL is truncated or removed on close");
  const reader = new DatabaseSync(file, { readOnly: true });
  assert.equal(reader.prepare("SELECT count(*) AS n FROM bots WHERE name = 'Checkpoint'").get().n, 1);
  assert.equal(reader.prepare("PRAGMA integrity_check").get().integrity_check, "ok");
  reader.close();
});

test("UT: worker model URL validation rejects remote HTTP unless HYPERBOT_ALLOW_INSECURE_MODEL_HTTP opts in", async () => {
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
  {"HYPERBOT_MODEL_URL": "http://10.0.0.5:4000/v1", "HYPERBOT_ALLOW_INSECURE_MODEL_HTTP": ""},
  {"HYPERBOT_MODEL_URL": "http://litellm:4000/v1", "HYPERBOT_ALLOW_INSECURE_MODEL_HTTP": "0"},
  {"HYPERBOT_MODEL_URL": "http://litellm:4000/v1", "HYPERBOT_ALLOW_INSECURE_MODEL_HTTP": "false"},
  {"HYPERBOT_MODEL_URL": "http://litellm:4000/v1", "HYPERBOT_ALLOW_INSECURE_MODEL_HTTP": "yes"},
  {"HYPERBOT_MODEL_URL": "http://litellm:4000/v1", "HYPERBOT_ALLOW_INSECURE_MODEL_HTTP": "1"},
  {"HYPERBOT_MODEL_URL": "http://litellm:4000/v1", "HYPERBOT_ALLOW_INSECURE_MODEL_HTTP": "true"},
  {"HYPERBOT_MODEL_URL": "http://litellm:4000/v1", "HYPERBOT_ALLOW_INSECURE_MODEL_HTTP": " TRUE "},
  {"HYPERBOT_MODEL_URL": "http://localhost:4000/v1"},
  {"HYPERBOT_MODEL_URL": "http://[::1]:4000/v1"},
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
  const { stdout } = await promisify(execFile)(python, ["-c", script]);
  const https = "error: HYPERBOT_MODEL_URL must use HTTPS for remote models";
  assert.deepEqual(JSON.parse(stdout), [
    https, https, https, https, https,
    "http://litellm:4000/v1", "http://litellm:4000/v1", "http://litellm:4000/v1",
    "http://localhost:4000/v1", "http://[::1]:4000/v1", "https://models.example/v1",
    "error: Set a valid HYPERBOT_MODEL_URL",
  ]);
});
