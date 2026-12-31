import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { stat } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { HyperbotClient } from "../../packages/sdk/dist/index.js";
import { start, stop, testDirectory } from "../support/process.mjs";

async function launch(t, dir, extra) {
  const token = randomUUID();
  const server = await start(t, process.execPath, "apps/server/dist/main.js", {
    HYPERBOT_DB: join(dir, "db", "hyperbot.sqlite"), HYPERBOT_PORT: "0", HYPERBOT_WORKER_URL: "http://127.0.0.1:8702",
    HYPERBOT_API_TOKEN: token, HYPERBOT_WORKER_TOKEN: randomUUID(),
    HYPERBOT_GITHUB_KEY_FILE: undefined, HYPERBOT_GITHUB_ACCOUNTS_FILE: undefined,
    HYPERBOT_LOCAL_OPERATOR_FILE: undefined, HYPERBOT_COMPOSIO_API_KEY: "", HYPERBOT_COMPOSIO_TOOLKITS: "",
    HYPERBOT_LOCAL_COMPOSIO_FILE: "",
    ...extra,
  }, "Hyperbot API listening at ");
  return { server, client: new HyperbotClient(server.address, token) };
}

const slugs = async (client) => (await client.connectorToolkits()).map((toolkit) => toolkit.slug);

test("standalone local-operator startup keeps github.key beside the database by default", async (t) => {
  const dir = await testDirectory(t, "github-key-default-");
  const operator = join(dir, "local-operator.json");
  const { server, client } = await launch(t, dir, { HYPERBOT_LOCAL_OPERATOR_FILE: operator });
  assert.ok((await slugs(client)).includes("github_native"));
  const key = join(dir, "db", "github.key");
  assert.ok(existsSync(key));
  assert.equal((await stat(key)).size, 32);
  assert.equal((await stat(key)).mode & 0o777, 0o600);
  await stop(server.child);

  // An empty HYPERBOT_GITHUB_KEY_FILE opts the local operator out.
  const off = await testDirectory(t, "github-key-off-");
  const disabled = await launch(t, off, { HYPERBOT_LOCAL_OPERATOR_FILE: operator, HYPERBOT_GITHUB_KEY_FILE: "" });
  assert.ok(!(await slugs(disabled.client).catch(() => [])).includes("github_native"));
  assert.ok(!existsSync(join(off, "db", "github.key")));
  await stop(disabled.server.child);
});

test("startup without a local operator does not enable github.key", async (t) => {
  const dir = await testDirectory(t, "github-key-managed-");
  const { server, client } = await launch(t, dir, {});
  assert.ok(!(await slugs(client).catch(() => [])).includes("github_native"));
  assert.ok(!existsSync(join(dir, "db", "github.key")));
  await stop(server.child);

  const memory = await testDirectory(t, "github-key-memory-");
  const inMemory = await launch(t, memory, { HYPERBOT_LOCAL_OPERATOR_FILE: join(memory, "local-operator.json"), HYPERBOT_DB: ":memory:" });
  assert.ok(!(await slugs(inMemory.client).catch(() => [])).includes("github_native"));
  assert.ok(!existsSync(join(process.cwd(), "github.key")));
  assert.ok(!existsSync(join(memory, "github.key")));
  await stop(inMemory.server.child);
});

test("an explicit HYPERBOT_GITHUB_KEY_FILE takes precedence over the local default", async (t) => {
  const dir = await testDirectory(t, "github-key-explicit-");
  const explicit = join(dir, "custom.key");
  const { server, client } = await launch(t, dir, {
    HYPERBOT_LOCAL_OPERATOR_FILE: join(dir, "local-operator.json"), HYPERBOT_GITHUB_KEY_FILE: explicit,
  });
  assert.ok((await slugs(client)).includes("github_native"));
  assert.ok(existsSync(explicit));
  assert.ok(!existsSync(join(dir, "db", "github.key")));
  await stop(server.child);

  const managed = await testDirectory(t, "github-key-explicit-managed-");
  const custom = join(managed, "custom.key");
  const other = await launch(t, managed, { HYPERBOT_GITHUB_KEY_FILE: custom });
  assert.ok((await slugs(other.client)).includes("github_native"));
  assert.ok(existsSync(custom));
  await stop(other.server.child);
});
