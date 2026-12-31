import assert from "node:assert/strict";
import { generateKeyPairSync, randomUUID, verify } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { KeywordMemories, RecentTurns } from "../../packages/core/dist/index.js";
import { HyperbotClient } from "../../packages/sdk/dist/index.js";
import { createApi } from "../../packages/http/dist/api.js";
import { ComposioProvider } from "../../packages/composio/dist/gateway.js";
import { githubAccounts } from "../../packages/composio/dist/native-github.js";
import { Store } from "../../packages/persistence/dist/store.js";
import { start, stop, testDirectory } from "../support/process.mjs";

const toolkit = "github_native_work", name = "GITHUB_NATIVE_WORK_READ";
const repository = "acme/private";
const parameters = { repository, operation: "contents", path: "docs/a b.md", ref: "dev/test" };
async function setup(t) {
  const dir = await testDirectory(t, "native-github-");
  const file = join(dir, "accounts.json"), tokenFile = join(dir, "pat");
  const work = { userId: "local-owner", repositories: [repository, "acme/other"], login: "octo", tokenFile };
  await writeFile(tokenFile, "fixture-secret\n");
  await writeFile(file, JSON.stringify({ work, other: { ...work, userId: "someone-else" }, home: { ...work, login: "home" } }));
  return { dir, file, tokenFile, work };
}

test("native GitHub private read through Chat, explicit group scope, isolation and revocation without Composio", async t => {
  const { file, tokenFile } = await setup(t);
  const store = new Store(":memory:");
  const token = randomUUID();
  const native = githubAccounts(file);
  const connector = new ComposioProvider(store, () => undefined, new Map(), new URL("https://example.test"),
    undefined, undefined, true, native);
  let requested = name, offered;
  const app = createApi({ store, token, connector, memories: store, retriever: new KeywordMemories(), compressor: new RecentTurns(),
    runtime: {
      async execute({ runId, tools }) {
        offered = tools?.find(t => t.name === requested);
        if (!offered) return { protocol: 1, runId, output: "Unavailable" };
        return { protocol: 1, runId, continuation: "fixture", tools: [{ name: requested, parameters, interruptId: "pr", callId: "read" }] };
      },
      async resume(runId, _, replies) { return { protocol: 1, runId, output: replies[0].content }; },
    } });
  t.after(() => app.close());
  const base = await app.listen({ port: 0, host: "127.0.0.1" });
  const owner = new HyperbotClient(base, token);
  const bob = await owner.createUser("Bob");
  const scoped = await owner.createApplication("Group viewer", ["groups", "connections"]);
  const observer = new HyperbotClient(base, await owner.issueAppCredential(scoped.id, bob.id));
  const bot = await owner.createBot("GitHub Bot", "Use GitHub.");
  const conversation = await owner.createConversation(bot.id);
  const group = await owner.createGroup("Repository");
  await owner.addGroupMember(group.id, "bot", bot.id);
  await owner.addGroupMember(group.id, "user", bob.id);
  async function ask(inGroup = false) {
    const client = inGroup ? observer : owner;
    const run = inGroup ? (await client.postGroupMessage(group.id, { input: "read", mentionedBotIds: [bot.id] }, randomUUID())).runs[0]
      : await owner.sendMessage(conversation.id, "Read file", randomUUID());
    return (await client.waitForRun(run.id, undefined, AbortSignal.timeout(6000))).output;
  }
  const real = globalThis.fetch, requests = [];
  t.mock.method(globalThis, "fetch", async (url, options) => {
    if (String(url).startsWith(base)) return real(url, options);
    requests.push(String(url));
    assert.equal(options.redirect, "manual");
    assert.equal(options.method, undefined);
    if (String(url) === "https://api.github.com/user") return Response.json({ login: options.headers.authorization === "Bearer fixture-secret" ? "octo" : "other" });
    assert.equal(options.headers.authorization, "Bearer fixture-secret");
    return Response.json({ path: parameters.path, encoding: "base64", content: Buffer.from("private data fixture-secret").toString("base64") });
  });
  assert.equal(await ask(), "Unavailable");
  assert.deepEqual(await observer.connectorToolkits(), []);
  await assert.rejects(observer.connectToolkit(toolkit), { status: 409 });
  const catalog = await owner.connectorToolkits();
  assert.deepEqual(catalog.map(t => t.slug), [toolkit, "github_native_home"]);
  assert(!JSON.stringify(catalog).includes(tokenFile));
  const link = await owner.connectToolkit(toolkit);
  assert.equal(link.url, "");
  const { connectionId: id } = await owner.connectionLinkStatus(link.id);
  assert.equal((await owner.connectionLinkStatus((await owner.connectToolkit(toolkit)).id)).connectionId, id);
  assert.deepEqual(await owner.listConnectionTools(id), [name]);
  assert.equal((await owner.listConnections())[0].automaticTools, true);
  assert.equal(JSON.parse(await ask()).result.text, "private data [redacted]");
  assert.deepEqual(requests, ["https://api.github.com/user", "https://api.github.com/repos/acme/private/contents/docs/a%20b.md?ref=dev%2Ftest"]);
  assert.equal(await ask(true), "Unavailable");
  const spec = { tool: name, botId: bot.id, groupId: group.id, readOnly: true };
  await assert.rejects(owner.grantConnection(id, { ...spec, fixedArguments: { repository: "acme/no" } }), { status: 400 });
  const grant = await owner.grantConnection(id, { ...spec, fixedArguments: { repository } });
  assert.equal(JSON.parse(await ask(true)).result.text, "private data [redacted]");
  assert.deepEqual(offered.parameters.properties.repository.enum, [repository]);
  await owner.removeConnectionGrant(id, grant.id);
  assert.equal(await ask(true), "Unavailable");
  await owner.connectToolkit("github_native_home");
  requested = "GITHUB_NATIVE_HOME_READ";
  assert.match(await ask(), /login does not match/);
  requested = name;
  await writeFile(tokenFile, "rotated");
  assert.match(await ask(), /login does not match/);
  await owner.revokeConnection(id);
  assert.equal(await ask(), "Unavailable");
  assert.notEqual((await owner.connectionLinkStatus((await owner.connectToolkit(toolkit)).id)).connectionId, id);
  assert.equal(requests.length, 5);
});

test("App signs a repository-scoped read, refreshes tokens and never follows redirects or leaks error payloads", async t => {
  const { file, dir } = await setup(t);
  const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const privateKeyFile = join(dir, "private.pem");
  await writeFile(privateKeyFile, privateKey.export({ type: "pkcs8", format: "pem" }));
  await writeFile(file, JSON.stringify({ work: { userId: "u", appId: "12", installationId: "34", privateKeyFile, repositories: [repository] } }));
  const app = githubAccounts(file).get(toolkit);
  const account = { toolkit, userId: "u", authConfigId: app.authConfigId };
  let count = 0, status = 200, headers = {}, calls = 0, allowed = true;
  t.mock.method(globalThis, "fetch", async (url, options) => {
    calls++;
    assert.equal(options.redirect, "manual");
    if (options.method === "POST") {
      assert.equal(url, "https://api.github.com/app/installations/34/access_tokens");
      assert.deepEqual(JSON.parse(options.body), { repositories: ["private"], permissions: { contents: "read" } });
      const [header, payload, signature] = options.headers.authorization.slice(7).split(".");
      assert(verify("RSA-SHA256", Buffer.from(header + "." + payload), publicKey, Buffer.from(signature, "base64url")));
      assert.equal(JSON.parse(Buffer.from(payload, "base64url")).iss, "12");
      return Response.json({ token: "installation-secret", expires_at: new Date(Date.now() + (++count === 1 ? 30000 : 3600000)).toISOString() });
    }
    assert.equal(options.headers.authorization, "Bearer installation-secret");
    assert.equal(url, "https://api.github.com/repos/acme/private/contents/docs/a%20b.md?ref=dev%2Ftest");
    return Response.json(status === 200 ? [{ path: "README.md", type: "file", download_url: "secret" }] : { message: "secret" }, { status, headers });
  });
  const read = (input = parameters) => app.execute(account, name, input, new AbortController().signal, () => allowed);
  await assert.rejects(read({ ...parameters, repository: "acme/no" }));
  for (const path of ["../admin", "%2e%2e/foo", "/absolute", "a\\b"]) assert.match(await read({ ...parameters, path }), /Invalid relative/);
  assert.equal(calls, 0);
  assert.deepEqual(JSON.parse(await read()).result.entries, [{ path: "README.md", type: "file" }]);
  for (const [code, responseHeaders, hint] of [[403, { "x-github-sso": "required; url=secret" }, /SSO/],
    [403, { "x-ratelimit-remaining": "0" }, /rate limit/], [403, {}, /Membership unknown/], [404, {}, /missing or hidden/],
    [302, { location: "https://elsewhere.test/secret" }, /redirected/], [401, {}, /expired/]]) {
    status = code;
    headers = responseHeaders;
    const output = await read();
    assert.equal(JSON.parse(output).status, code);
    assert.match(output, hint);
    assert.doesNotMatch(output, /secret/);
  }
  assert.equal(count, 2);
  status = 200;
  await read();
  assert.equal(count, 3);
  allowed = false;
  await assert.rejects(read(), /unavailable/);
});

test("application profile persists native links, fails closed after config changes and omits disabled accounts", async t => {
  const { dir, file, work } = await setup(t);
  const token = randomUUID();
  async function launch(config, local = false) {
    const server = await start(t, process.execPath, "apps/server/dist/main.js", {
      HYPERBOT_DB: join(dir, "db.sqlite"), HYPERBOT_PORT: "0", HYPERBOT_WORKER_URL: "http://127.0.0.1:8702",
      HYPERBOT_API_TOKEN: token, HYPERBOT_WORKER_TOKEN: randomUUID(), HYPERBOT_PROFILE: "application",
      HYPERBOT_LOCAL_COMPOSIO_FILE: local ? join(dir, "absent.key") : "", HYPERBOT_COMPOSIO_API_KEY: "", HYPERBOT_COMPOSIO_TOOLKITS: "",
      HYPERBOT_GITHUB_ACCOUNTS_FILE: config,
    }, "Hyperbot API listening at ");
    return { server, client: new HyperbotClient(server.address, token) };
  }
  const first = await launch(file);
  assert((await first.client.capabilities()).features.includes("app-connections"));
  const link = await first.client.connectToolkit(toolkit);
  const { connectionId: id } = await first.client.connectionLinkStatus(link.id);
  await stop(first.server.child);
  const second = await launch(file, true);
  assert.deepEqual(await second.client.listConnectionTools(id), [name]);
  await stop(second.server.child);
  await writeFile(file, JSON.stringify({ work: { ...work, repositories: ["acme/other"] } }));
  const changed = await launch(file);
  assert.deepEqual(await changed.client.listConnectionTools(id), []);
  await changed.client.revokeConnection(id);
  await stop(changed.server.child);
  const disabled = await launch("");
  assert(!(await disabled.client.capabilities()).features.includes("app-connections"));
});

test("native routing uses fixed GitHub read endpoints and does not fall back to another provider", async t => {
  const { file } = await setup(t);
  const native = githubAccounts(file), app = native.get(toolkit);
  const account = { toolkit, userId: "local-owner", authConfigId: app.authConfigId };
  const remote = { async listToolkits() { throw Error("offline"); }, async resolveToolkitAuth() { return "remote"; } };
  const gateway = new ComposioProvider({}, remote, new Map(), new URL("https://example.test"), undefined, undefined, true, native);
  assert.equal((await gateway.toolkits({ userId: "local-owner" })).length, 2);
  assert.equal(await gateway.resolveToolkitAuth("github", "local-owner"), "remote");
  assert.equal(await gateway.resolveToolkitAuth(toolkit, "other-user"), undefined);
  const removed = new ComposioProvider({}, remote, new Map(), new URL("https://example.test"), undefined, undefined, true);
  assert.equal(await removed.resolveToolkitAuth(toolkit, "local-owner"), undefined);
  assert.equal(removed.acceptsToolkitAuth(toolkit, account.authConfigId), false);
  let path, allowed = true;
  t.mock.method(globalThis, "fetch", async (url, options) => {
    assert.equal(options.method, undefined);
    if (url === "https://api.github.com/user") return Response.json({ login: "octo" });
    path = url;
    return Response.json({ private: true, number: 7, title: "title", permissions: { pull: true } });
  });
  const read = operation => app.execute(account, name, { repository, operation, number: 7, page: 2 },
    new AbortController().signal, () => allowed);
  for (const [operation, route] of Object.entries({ metadata: "", issue: "/issues/7", issues: "/issues?per_page=10&page=2&state=all",
    comments: "/issues/7/comments?per_page=10&page=2", pull_request: "/pulls/7", pull_files: "/pulls/7/files?per_page=10&page=2",
    pull_requests: "/pulls?per_page=10&page=2&state=all" })) {
    const { result } = JSON.parse(await read(operation));
    assert.equal(path, "https://api.github.com/repos/acme/private" + route);
    assert.equal(operation === "metadata" ? result.permissions.pull : result.number, operation === "metadata" ? true : 7);
  }
  t.mock.method(globalThis, "fetch", async () => {
    allowed = false;
    return Response.json({ title: "must not be delivered" });
  });
  await assert.rejects(read("issue"), /revoked/);
});
