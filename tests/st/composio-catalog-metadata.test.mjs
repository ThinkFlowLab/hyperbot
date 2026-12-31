import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { ComposioProvider, readConnectorPolicy } from "../../packages/composio/dist/gateway.js";
import { ComposioSdkTransport } from "../../packages/composio/dist/index.js";
import { catalogMetadata, toolkitCatalogFile } from "../../packages/composio/dist/catalog-cache.js";
import { KeywordMemories, RecentTurns } from "../../packages/core/dist/index.js";
import { createApi } from "../../packages/http/dist/api.js";
import { Store } from "../../packages/persistence/dist/store.js";
import { HyperbotClient } from "../../packages/sdk/dist/index.js";
import { testDirectory } from "../support/process.mjs";

const token = "catalog-metadata-owner-fixture";

test("catalog metadata normalizes Composio meta fields and drops malformed values", () => {
  assert.deepEqual(catalogMetadata({ meta: { description: "  Host code  ",
    categories: [{ id: "dev", name: "Developer Tools" }, "Open Source", { id: "dev", name: "Developer Tools" }, 3, null] } }),
  { description: "Host code", categories: ["Developer Tools", "Open Source"] });
  assert.deepEqual(catalogMetadata({ description: "Direct", categories: ["Email"] }), { description: "Direct", categories: ["Email"] });
  assert.deepEqual(catalogMetadata({ slug: "gmail", name: "Gmail", noAuth: false }), {});
  assert.deepEqual(catalogMetadata({ description: "   ", categories: "Email", meta: { description: 4 } }), {});
  assert.deepEqual(catalogMetadata(null), {});
});

test("Composio transport keeps optional description and categories and restores older v1 cache snapshots", async (t) => {
  const directory = await testDirectory(t, "hyperbot-composio-metadata-");
  const catalogPath = join(directory, "catalog.json");
  const apiKey = "fixture-metadata-key";
  const transport = (key, list) => {
    const result = new ComposioSdkTransport(key, { catalogPath });
    t.mock.method(result.client, "getClient", () => ({ toolkits: { list } }));
    return result;
  };

  const live = transport(apiKey, async () => ({ items: [
    { slug: "github", name: "GitHub", no_auth: false, meta: { description: "Host code", logo: "https://logos.example/github.png",
      categories: [{ id: "developer-tools", name: "Developer Tools" }] } },
    { slug: "hackernews", name: "Hacker News", no_auth: true },
  ] }));
  assert.deepEqual(await live.listToolkits(), [
    { slug: "github", name: "GitHub", noAuth: false, description: "Host code", categories: ["Developer Tools"] },
    { slug: "hackernews", name: "Hacker News", noAuth: true },
  ]);
  const saved = JSON.parse(await readFile(catalogPath, "utf8"));
  assert.equal(saved.version, 1);
  assert.deepEqual(saved.toolkits[0].categories, ["Developer Tools"]);

  // A snapshot written before metadata existed still loads, without inventing fields.
  const legacyPath = join(directory, "legacy.json");
  await writeFile(legacyPath, JSON.stringify({ version: 1, project: createHash("sha256").update(apiKey).digest("hex"),
    toolkits: [{ slug: "gmail", name: "Gmail", noAuth: false },
      { slug: "slack", name: "Slack", noAuth: false, description: 7, categories: [{ nope: true }, "Team Chat"] }] }));
  const legacy = new ComposioSdkTransport(apiKey, { catalogPath: legacyPath });
  const offline = t.mock.fn(async () => { throw new Error("connector unavailable"); });
  t.mock.method(legacy.client, "getClient", () => ({ toolkits: { list: offline } }));
  assert.deepEqual(await legacy.listToolkits(), [
    { slug: "gmail", name: "Gmail", noAuth: false },
    { slug: "slack", name: "Slack", noAuth: false, categories: ["Team Chat"] },
  ]);
});

async function serve(t, connectorFor) {
  const store = new Store(":memory:");
  const connector = connectorFor(store);
  const runtime = { async execute({ runId }) { return { protocol: 1, runId, output: "ok" }; } };
  const api = createApi({ store, token, connector, runtime, memories: store, retriever: new KeywordMemories(),
    compressor: new RecentTurns(), logger: false });
  t.after(() => api.close());
  const baseUrl = await api.listen({ host: "127.0.0.1", port: 0 });
  return new HyperbotClient(baseUrl, token);
}

const remote = {
  async link() { return { remoteId: "remote", url: "https://example.test/authorize" }; },
  async isActive() { return false; },
  async loadTool(slug) { return { toolkit: slug, description: slug, parameters: { type: "object", properties: {} } }; },
  async disableAccount() {},
};

test("GET /v1/connectors and sdk.connectorToolkits expose optional catalog metadata", async (t) => {
  const sdk = await serve(t, (store) => new ComposioProvider(store, { ...remote,
    async listToolkits() { return [
      { slug: "github", name: "GitHub", noAuth: false, description: "Host code", categories: [{ name: "Developer Tools" }, "Developer Tools"] },
      { slug: "gmail", name: "Gmail", noAuth: false },
    ]; },
  }, new Map(), new URL("http://127.0.0.1"), undefined, undefined, true));
  const expected = [
    { slug: "github", name: "GitHub", tools: [], triggers: [], description: "Host code", categories: ["Developer Tools"] },
    { slug: "gmail", name: "Gmail", tools: [], triggers: [] },
  ];
  assert.deepEqual(await sdk.connectorToolkits(), expected);
  assert.deepEqual(await sdk.connectorToolkits({ fresh: true }), expected);
});

test("custom transports without metadata and static toolkit policy stay backward compatible", async (t) => {
  const custom = await serve(t, (store) => new ComposioProvider(store, { ...remote,
    async listToolkits() { return [{ slug: "public", name: "Public Tools", noAuth: true }, { slug: "custom", name: "Custom App", noAuth: false }]; },
  }, new Map(), new URL("http://127.0.0.1"), undefined, undefined, true));
  assert.deepEqual(await custom.connectorToolkits(), [
    { slug: "public", name: "Public Tools", tools: [], triggers: [] },
    { slug: "custom", name: "Custom App", tools: [], triggers: [] },
  ]);

  const policy = readConnectorPolicy(JSON.stringify({
    github: { authConfigId: "fixture-github", tools: { GITHUB_GET_A_REPOSITORY: "read" } },
  }));
  const fixed = await serve(t, (store) => new ComposioProvider(store, remote, policy, new URL("http://127.0.0.1")));
  assert.deepEqual(await fixed.connectorToolkits(), [{ slug: "github", tools: ["GITHUB_GET_A_REPOSITORY"], triggers: [] }]);
});

test("the Composio transport trusts only unambiguous read metadata", async t => {
  const transport = new ComposioSdkTransport("fixture-catalog");
  let tags;
  t.mock.method(transport.client.tools, "getRawComposioToolBySlug", async slug => ({
    slug, toolkit: { slug: "example" }, name: "Example", tags, inputParameters: { type: "object" },
  }));
  for (tags of [undefined, [], ["idempotentHint"], ["readOnlyHint", "createHint"],
    ["readOnlyHint", "updateHint"], ["readOnlyHint", "destructiveHint"]]) {
    assert.equal((await transport.loadTool("EXAMPLE_GET_OR_CREATE")).readOnlyHint, false);
  }
  tags = ["readOnlyHint", "openWorldHint"];
  assert.equal((await transport.loadTool("EXAMPLE_LIST")).readOnlyHint, true);
});

test("large tool catalogs use two pages, share requests and expire per configuration", async (t) => {
  const transport = new ComposioSdkTransport("fixture-catalog");
  const calls = [];
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const items = Array.from({ length: 1332 }, (_, index) => ({ slug: "GITHUB_" + index, toolkit: { slug: "github" } }));
  t.mock.method(transport.client, "getClient", () => ({ tools: { async list(params) {
    calls.push(params);
    const start = Number(params.cursor ?? 0);
    const end = start + params.limit;
    return { items: [...items.slice(start, end), items[0], { slug: "OTHER", toolkit: { slug: "other" } }],
      next_cursor: end < items.length ? String(end) : null };
  } } }));
  const load = () => transport.listToolkitTools("github", "first");
  const [tools, shared] = await Promise.all([load(), load()]);
  assert.deepEqual(tools, items.map(item => item.slug).sort());
  assert.equal(shared, tools);
  assert.deepEqual(calls.map(call => call.cursor), [undefined, "1000"]);
  assert.ok(calls.every(call => call.toolkit_slug === "github" && !("auth_config_ids" in call)));
  now += 90_000;
  await load();
  assert.equal(calls.length, 2);
  await transport.listToolkitTools("github", "second");
  assert.equal(calls.length, 4);
  now += 300_000;
  await load();
  assert.equal(calls.length, 6);
});

test("auth guidance never exposes configuration and missing OAuth clients cannot start a link", async t => {
  const keyUrl = "https://example.test/keys";
  const policy = readConnectorPolicy(JSON.stringify({
    search: { authMode: "key", keyUrl, authConfigId: "private-config", tools: {} },
    mail: { authMode: "oauth", tools: {} },
    public: { authMode: "none", tools: {} },
    legacy: { authMode: "custom", authConfigId: "private-config", tools: {} },
    managed: { authMode: "oauth", authConfigId: "private-config", tools: {} },
  }));
  let links = 0;
  const sdk = await serve(t, store => new ComposioProvider(store, { ...remote,
    async link(...args) { links++; return remote.link(...args); } }, policy, new URL("http://127.0.0.1")));
  const catalog = await sdk.connectorToolkits();
  assert.doesNotMatch(JSON.stringify(catalog), /private-config/);
  assert.deepEqual(catalog.map(t => [t.authMode, t.keyUrl, t.authStatus]), [
    ["key", keyUrl, undefined], ["oauth", undefined, "needs-client"], ["none", undefined, undefined],
    ["custom", undefined, undefined], ["oauth", undefined, undefined],
  ]);
  await assert.rejects(sdk.connectToolkit("mail"), { status: 409 });
  assert.equal(links, 0);
  await sdk.connectToolkit("managed");
  assert.equal(links, 1);
  for (const bad of ["javascript:alert(1)", "https://user:pass@example.test", "http://example.test"]) {
    assert.throws(() => readConnectorPolicy(JSON.stringify({ search: {
      authMode: "key", keyUrl: bad, authConfigId: "example", tools: {},
    } })), /authentication metadata/);
  }
});

test("tool schemas are cached per slug for five minutes, shared while in flight, and failures are not cached", async t => {
  const transport = new ComposioSdkTransport("fixture-catalog");
  const calls = [];
  let now = Date.now();
  let fail = false;
  t.mock.method(Date, "now", () => now);
  t.mock.method(transport.client.tools, "getRawComposioToolBySlug", async slug => {
    calls.push(slug);
    if (fail) throw new Error("Composio unavailable");
    return { slug, toolkit: { slug: "github" }, name: slug, tags: ["readOnlyHint"], inputParameters: { type: "object" } };
  });

  const [first, shared] = await Promise.all([transport.loadTool("GITHUB_GET_A_REPOSITORY"), transport.loadTool("GITHUB_GET_A_REPOSITORY")]);
  assert.equal(shared, first);
  assert.equal(first.toolkit, "github");
  assert.equal(calls.length, 1);
  now += 299_000;
  assert.equal(await transport.loadTool("GITHUB_GET_A_REPOSITORY"), first);
  assert.equal(calls.length, 1);
  await transport.loadTool("GITHUB_LIST_REPOSITORIES_FOR_THE_AUTHENTICATED_USER");
  assert.equal(calls.length, 2);
  now += 1_001;
  await transport.loadTool("GITHUB_GET_A_REPOSITORY");
  assert.equal(calls.length, 3);

  fail = true;
  await assert.rejects(transport.loadTool("GITHUB_GET_AN_ISSUE"), /Composio unavailable/);
  await assert.rejects(transport.loadTool("GITHUB_GET_AN_ISSUE"), /Composio unavailable/);
  assert.equal(calls.filter(slug => slug === "GITHUB_GET_AN_ISSUE").length, 2);
  fail = false;
  assert.equal((await transport.loadTool("GITHUB_GET_AN_ISSUE")).readOnlyHint, true);
  assert.equal(calls.filter(slug => slug === "GITHUB_GET_AN_ISSUE").length, 3);
});
