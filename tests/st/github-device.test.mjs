import { approvalPlans } from "../../packages/core/dist/index.js";
import { activatePlugins } from "../../packages/runtime/dist/index.js";
import { persistenceServices } from "../../packages/persistence/dist/ports.js";
import { approvalReviewer } from "../../packages/execution/dist/index.js";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile, writeFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import test from "node:test";
import { KeywordMemories, RecentTurns } from "../../packages/core/dist/index.js";
import { HyperbotClient } from "../../packages/sdk/dist/index.js";
import { createApi } from "../../packages/http/dist/api.js";
import { ComposioProvider } from "../../packages/composio/dist/gateway.js";
import { GitHubDevice } from "../../packages/composio/dist/github-device.js";
import { githubOperation } from "../../packages/composio/dist/github-operations.js";
import { Store } from "../../packages/persistence/dist/store.js";
import { testDirectory } from "../support/process.mjs";

const toolkit = "github_native", repository = "acme/private", sha = "a".repeat(40);
const secret = "gho_fixturePrivateCredential";

test("isolated GitHub CLI sign-in, private repository reads, approval, cancellation and credential removal", async t => {
  const dir = await testDirectory(t, "github-device-");
  const cli = join(dir, "gh"), key = join(dir, "github.key");
  const environment = { HTTPS_PROXY: "http://proxy.test:8000", no_proxy: "localhost,127.0.0.1",
    SSL_CERT_FILE: join(dir, "test-ca.pem"), GH_TOKEN: "host-token", GITHUB_TOKEN: "host-token",
    GH_HOST: "enterprise.test", GH_DEBUG: "api", HYPERBOT_API_TOKEN: "fixture" };
  for (const [name, value] of Object.entries(environment)) {
    const saved = process.env[name];
    t.after(() => { if (saved === undefined) delete process.env[name]; else process.env[name] = saved; });
    process.env[name] = value;
  }
  const log = join(dir, "calls"), ready = join(dir, "ready");
  const executable = `#!/usr/bin/env node
const fs = require("node:fs");
const assert = require("node:assert/strict");
const args = process.argv.slice(2);
assert(!process.env.GH_TOKEN && !process.env.GITHUB_TOKEN && !process.env.GH_HOST && !process.env.GH_DEBUG);
assert(!process.env.HYPERBOT_API_TOKEN);
assert.equal(process.env.HTTPS_PROXY, "http://proxy.test:8000");
assert.equal(process.env.no_proxy, "localhost,127.0.0.1");
assert.equal(process.env.SSL_CERT_FILE, ${JSON.stringify(environment.SSL_CERT_FILE)});
assert.equal(process.env.HOME, process.env.GH_CONFIG_DIR);
if (args[0] === "auth") {
  assert.equal(args.join(" "), "auth login --hostname github.com --web --git-protocol https --insecure-storage");
  console.error("First copy your one-time code: AAAA-BBBB");
  const timer = setInterval(() => {
    if (!fs.existsSync(${JSON.stringify(ready)})) return;
    clearInterval(timer);
    fs.writeFileSync("hosts.yml", "${secret}");
  }, 20);
} else {
  assert.equal(fs.readFileSync("hosts.yml", "utf8"), "${secret}");
  assert.deepEqual(args.slice(0, 4), ["api", "--hostname", "github.com", "--method"]);
  const path = args.at(-1);
  if (path === "/user") console.log('{"login":"octo"}');
  else if (path === "/user/repos?per_page=30&page=1") console.log('[{"full_name":"acme/private","private":true}]');
  else if (path === "/repos/acme/limited") {
    console.error("gh: API rate limit exceeded (HTTP 403)");
    process.exitCode = 1;
  } else if (path === "/repos/acme/hidden" || path === "/repos/acme/restricted") {
    console.error("gh: ${secret} (HTTP " + (path.endsWith("hidden") ? 404 : 403) + ")");
    process.exitCode = 1;
  } else if (path === "/repos/acme/private/issues" || path === "/repos/acme/private/issues/7/comments") {
    assert.deepEqual(args.slice(4, 7), ["POST", "--input", "-"]);
    fs.writeFileSync(${JSON.stringify(log)} + ".issue", JSON.stringify({path, payload: JSON.parse(fs.readFileSync(0))}));
    console.log('{"number":7,"id":23,"html_url":"https://github.com/acme/private/issues/7"}');
  } else {
    assert.equal(path, "/repos/acme/private/pulls/4/merge");
    assert.deepEqual(args.slice(4, 7), ["PUT", "--input", "-"]);
    fs.appendFileSync(${JSON.stringify(log)}, fs.readFileSync(0));
    console.log('{"merged":true}');
  }
}
`;
  const store = new Store(":memory:");
  const device = new GitHubDevice(store, key, undefined, cli);
  assert.equal((await stat(key)).mode & 0o777, 0o600);
  const connector = new ComposioProvider(store, () => undefined, new Map(), new URL("http://127.0.0.1"),
    undefined, undefined, true, new Map(), device);
  const token = randomUUID();
  let action;
  const audit = [];
  const host = await activatePlugins([{ id: "store", version: "1", provides: [persistenceServices.store],
    activate: h => h.provide(persistenceServices.store, store) }, approvalReviewer({
      ownerAutoApprovalApps: [null], rules: [], current: () => assert.fail("unexpected model review"), audit: entry => audit.push(entry),
    })]);
  t.after(() => host.close());
  const app = createApi({ store, token, connector, reviewPlans: host.require(approvalPlans), memories: store, retriever: new KeywordMemories(), compressor: new RecentTurns(),
    runtime: {
      async execute({ runId, tools }) {
        if (!tools?.some(t => t.name === action.name)) return { protocol: 1, runId, output: "Unavailable" };
        return { protocol: 1, runId, continuation: "fixture", tools: [{ ...action, interruptId: "pr", callId: "get" }] };
      },
      async resume(runId, _, replies) {
        if (replies[0].content.startsWith("Connected")) {
          return { protocol: 1, runId, continuation: "new-account", tools: [
            { name: "GITHUB_NATIVE_LIST_REPOSITORIES", parameters: {}, interruptId: "list", callId: "list" },
          ] };
        }
        return { protocol: 1, runId, output: replies[0].content };
      },
    } });
  t.after(() => app.close());
  const base = await app.listen({ port: 0, host: "127.0.0.1" });
  const client = new HyperbotClient(base, token);
  const bot = await client.createBot("GitHub Bot", "Use GitHub.");
  const conversation = await client.createConversation(bot.id);
  const bob = await client.createUser("Bob");
  const scoped = await client.createApplication("Other", ["connections"]);
  const other = new HyperbotClient(base, await client.issueAppCredential(scoped.id, bob.id));
  const catalog = await client.connectorToolkits();
  assert.equal(catalog[0].slug, toolkit);
  assert.equal(catalog[0].name, "GitHub CLI");
  await assert.rejects(client.connectToolkit(toolkit), { status: 502 });
  await writeFile(cli, executable, { mode: 0o700 });
  const cancelled = await client.connectToolkit(toolkit);
  await client.cancelConnectionLink(cancelled.id);
  assert.equal((await client.connectionLinkStatus(cancelled.id)).status, "expired");
  assert.deepEqual(await client.listConnections(), []);
  action = { name: "request_connector", parameters: { toolkit } };
  const pendingLink = await client.sendMessage(conversation.id, "Connect and list repositories", randomUUID());
  let connectAction;
  const deadline = AbortSignal.timeout(30_000);
  while (!(connectAction = (await client.listActions(pendingLink.id))[0])) await sleep(25, undefined, { signal: deadline });
  await assert.rejects(client.resolveAction(connectAction.id, { decision: "answer", text: "Connected" }), { status: 409 });
  const link = await client.connectToolkit(toolkit);
  assert.equal(link.url, "https://github.com/login/device");
  assert.equal(link.deviceCode, "AAAA-BBBB");
  await assert.rejects(other.connectionLinkStatus(link.id), { status: 404 });
  await assert.rejects(other.cancelConnectionLink(link.id), { status: 404 });
  await assert.rejects(client.connectToolkit(toolkit), { status: 409 });
  await writeFile(ready, "");
  let status;
  const signal = AbortSignal.timeout(30000);
  while ((status = await client.connectionLinkStatus(link.id)).status === "pending") await sleep(25, undefined, { signal });
  assert.equal(status.status, "active");
  await client.resolveAction(connectAction.id, { decision: "answer", text: "Connected" });
  const resumed = await client.waitForRun(pendingLink.id, undefined, signal);
  assert.deepEqual(JSON.parse(resumed.output).repositories, [{ full_name: repository, private: true }]);
  const id = status.connectionId;
  await assert.rejects(client.connectToolkit(toolkit), { status: 409 });
  await assert.rejects(other.revokeConnection(id), { status: 404 });
  assert.deepEqual(await other.listConnections(), []);
  assert(!store.connections.credential(id).includes(secret));
  assert.equal((await client.listConnections())[0].automaticTools, true);
  assert.equal((await client.listConnectionTools(id)).length, 8);
  const send = () => client.sendMessage(conversation.id, action.name, randomUUID());
  action = { name: "GITHUB_NATIVE_LIST_REPOSITORIES", parameters: {} };
  const output = (await client.waitForRun((await send()).id, undefined, signal)).output;
  assert.deepEqual(JSON.parse(output).repositories, [{ full_name: repository, private: true }]);
  const group = await client.createGroup("Repository");
  await client.addGroupMember(group.id, "bot", bot.id);
  const post = await client.postGroupMessage(group.id, { input: "List repos", mentionedBotIds: [bot.id] }, randomUUID());
  assert.equal((await client.waitForRun(post.runs[0].id, undefined, signal)).output, "Unavailable");
  for (const [repo, status, guidance] of [["hidden", 404, /missing or hidden/], ["restricted", 403, /SSO/], ["limited", 403, /rate limit/]]) {
    action = { name: "GITHUB_NATIVE_READ", parameters: { repository: "acme/" + repo, operation: "metadata" } };
    const response = (await client.waitForRun((await send()).id, undefined, signal)).output;
    assert(!response.includes(secret));
    assert.equal(JSON.parse(response).status, status);
    assert.match(JSON.parse(response).error, guidance);
  }
  for (const [name, params, endpoint, payload] of [
    ["GITHUB_NATIVE_CREATE_ISSUE", { title: "Test", body: "details" }, "/issues", { title: "Test", body: "details" }],
    ["GITHUB_NATIVE_CREATE_ISSUE_COMMENT", { number: 7, body: "follow up" }, "/issues/7/comments", { body: "follow up" }],
  ]) {
    action = { name, parameters: { repository, ...params } };
    // No per-Bot or group grants are needed to propose. A later manual
    // repository constraint must supersede the default and persist on removal.
    const scope = { botId: bot.id, groupId: group.id, userId: store.connections.account(id).userId, appId: null, runId: "test" };
    const offered = (extra = {}) => connector.definitions({ ...scope, ...extra }).filter(x => x.definition.name === name);
    assert.equal(offered().length, 1);
    assert.equal(offered()[0].definition.effect, "write");
    assert.equal(offered({ userId: bob.id }).length, 0);
    assert.equal(offered({ triggerSource: "schedule" }).length, 0);
    assert.equal(offered({ groupId: "absent" }).length, 0);
    assert(!connector.definitions(scope).some(x => x.definition.name === "GITHUB_NATIVE_CREATE_BRANCH"));
    const proposeIssue = async () => {
      const turn = await client.postGroupMessage(group.id, { input: "Review", mentionedBotIds: [bot.id] }, randomUUID());
      const run = turn.runs[0];
      let proposal;
      while (!(proposal = (await client.listActions(run.id))[0])) {
        if ((await client.getRun(run.id)).state === "succeeded") assert.fail("Approval missing");
        await sleep(25, undefined, { signal });
      }
      assert.equal(proposal.kind, "approval");
      assert.equal(proposal.connectionId, id);
      return proposal;
    };
    const before = await readFile(log + ".issue", "utf8").catch(() => null);
    const reject = await proposeIssue();
    await client.resolveAction(reject.id, { decision: "deny" });
    await client.waitForRun(reject.runId, undefined, signal);
    const approve = await proposeIssue();
    assert.equal(await readFile(log + ".issue", "utf8").catch(() => null), before);
    await client.resolveAction(approve.id, { decision: "approve" });
    await client.waitForRun(approve.runId, undefined, signal);
    assert.deepEqual(JSON.parse(await readFile(log + ".issue", "utf8")), { path: "/repos/acme/private" + endpoint, payload });
    await client.setOwnerAutoApproval(bot.id, true);
    await writeFile(log + ".issue", "");
    const automatic = await client.postGroupMessage(group.id, { input: "Review", mentionedBotIds: [bot.id] }, randomUUID());
    await client.waitForRun(automatic.runs[0].id, undefined, signal);
    assert.deepEqual(JSON.parse(await readFile(log + ".issue", "utf8")), { path: "/repos/acme/private" + endpoint, payload });
    assert.equal(audit.at(-1).source, "owner_auto_approval");
    await client.setOwnerAutoApproval(bot.id, false);
    const grant = await client.grantConnection(id, { botId: bot.id, groupId: group.id, tool: name, fixedArguments: { repository } });
    assert.equal(offered().length, 1);
    assert.equal(offered()[0].binding, grant.id);
    assert.equal(offered()[0].definition.parameters.properties.repository.const, repository);
    store.connections.removeGrant(id, grant.id);
    assert.equal(offered().length, 0);
  }
  action = { name: "GITHUB_NATIVE_MERGE_PULL_REQUEST", parameters: { repository, number: 4, sha } };
  const propose = async () => {
    const run = await send();
    let approval;
    while (!(approval = (await client.listActions(run.id))[0])) await sleep(25, undefined, { signal });
    assert.equal(approval.kind, "approval");
    assert.equal(approval.connectionId, id);
    assert.deepEqual(approval.connector, { source: "hyperbot", toolkit, accountLabel: "@octo" });
    return approval;
  };
  const denied = await propose();
  await client.resolveAction(denied.id, { decision: "deny" });
  await client.waitForRun(denied.runId, undefined, signal);
  const approval = await propose();
  await assert.rejects(readFile(log), { code: "ENOENT" });
  await client.resolveAction(approval.id, { decision: "approve" });
  await client.waitForRun(approval.runId, undefined, signal);
  assert.deepEqual(JSON.parse(await readFile(log, "utf8")), { sha });
  await client.setOwnerAutoApproval(bot.id, true);
  await writeFile(log, "");
  await client.waitForRun((await send()).id, undefined, signal);
  assert.deepEqual(JSON.parse(await readFile(log, "utf8")), { sha });
  assert.equal(audit.at(-1).source, "owner_auto_approval");
  await client.setOwnerAutoApproval(bot.id, false);
  const pending = await propose();
  await client.setOwnerAutoApproval(bot.id, true);
  await client.revokeConnection(id);
  await assert.rejects(client.resolveAction(pending.id, { decision: "approve" }));
  assert.deepEqual(JSON.parse(await readFile(log, "utf8")), { sha });
  assert.equal(store.connections.credential(id), undefined);
  assert.equal((await client.waitForRun((await send()).id, undefined, signal)).output, "Unavailable");
});

test("GitHub writes use fixed endpoints, validate paths, and protect the branch and file versions", async t => {
  const calls = [];
  const call = async (path, body, method) => {
    calls.push([path, method ?? (body ? "POST" : undefined), body && JSON.parse(JSON.stringify(body))]);
    return { sha, number: 1, commit: { sha } };
  };
  const run = (op, params) => githubOperation("GITHUB_NATIVE_" + op, { repository, ...params }, call, AbortSignal.timeout(5000));
  await assert.rejects(run("READ", { repository: "../escape", operation: "metadata" }));
  const file = { path: "docs/a b.md", content: "hello", message: "docs", branch: "topic", sha };
  assert.match(await run("COMMIT_FILE", { ...file, path: "../outside" }), /Invalid relative/);
  assert.equal(calls.length, 0);
  await run("CREATE_BRANCH", { branch: "topic", from: "main" });
  await run("COMMIT_FILE", file);
  await run("CREATE_PULL_REQUEST", { head: "topic", base: "main", title: "Test" });
  const base = "/repos/" + repository;
  assert.deepEqual(calls, [
    [base + "/commits/main", undefined, undefined],
    [base + "/git/refs", "POST", { ref: "refs/heads/topic", sha }],
    [base + "/contents/docs/a%20b.md", "PUT", { branch: "topic", message: "docs", content: "aGVsbG8=", sha }],
    [base + "/pulls", "POST", { head: "topic", base: "main", title: "Test" }],
  ]);
});

test("publisher OAuth device flow binds the encrypted credential to the owner and survives restart", async t => {
  const dir = await testDirectory(t, "github-oauth-");
  const key = join(dir, "encryption.key");
  const database = join(dir, "accounts.db");
  let store = new Store(database);
  t.after(() => store.close());
  const create = () => new GitHubDevice(store, key, "fixture-client");
  const device = create();
  const id = randomUUID(), state = randomUUID(), userId = "local-owner", remoteId = "local-" + id;
  const calls = [];
  t.mock.method(globalThis, "fetch", async (url, opts) => {
    calls.push(url);
    if (url === "https://github.com/login/device/code") {
      assert.equal(opts.body.get("client_id"), "fixture-client");
      assert.equal(opts.body.get("scope"), "repo read:org");
      return Response.json({ user_code: "CODE-1234", device_code: "private-code", interval: 5 });
    }
    if (url === "https://github.com/login/oauth/access_token") {
      assert.equal(opts.body.get("device_code"), "private-code");
      return Response.json({ access_token: secret });
    }
    assert.equal(opts.headers.authorization, "Bearer " + secret);
    if (url === "https://api.github.com/user") return Response.json({ login: "octo" });
    assert.equal(url, "https://api.github.com/repos/acme/private");
    return Response.json({ private: true, full_name: repository, permissions: { pull: true, push: false } });
  });
  const signIn = await device.begin(userId, remoteId, AbortSignal.timeout(15000));
  assert.equal(signIn.deviceCode, "CODE-1234");
  const sealed = await signIn.result;
  assert(!sealed.includes(secret));
  store.connections.saveLink(id, state, { userId, appId: null }, toolkit, device.authConfigId, remoteId, Date.now() + 10000);
  assert(store.connections.activateLink(store.connections.link(state), sealed));
  store.close();
  store = new Store(database);
  const account = store.connections.account(store.connections.list(userId)[0].id);
  const access = (identity, allowed) => create().execute(identity, "GITHUB_NATIVE_READ",
    { repository, operation: "metadata" }, AbortSignal.timeout(5000), () => allowed);
  await assert.rejects(access({ ...account, userId: "other" }, true));
  await assert.rejects(access(account, false));
  const result = JSON.parse(await access(account, true));
  assert.equal(result.private, true);
  assert.deepEqual(result.permissions, { pull: true, push: false });
  assert.equal(calls.length, 4);
});

test("GitHub CLI sign-in reads the macOS clipboard one-time code format", async t => {
  const dir = await testDirectory(t, "github-device-macos-");
  const cli = join(dir, "gh"), key = join(dir, "github.key");
  // gh on macOS copies the code with pbcopy and prints it in parentheses instead of after a colon.
  await writeFile(cli, `#!/usr/bin/env node
const fs = require("node:fs");
if (process.argv[2] === "auth") {
  console.error("\\n! One-time code (9E42-58D7) copied to clipboard");
  console.error("Press Enter to open github.com in your browser...");
  fs.writeFileSync("hosts.yml", "github.com:\\n    oauth_token: ${secret}\\n    user: octo\\n", { mode: 0o600 });
} else {
  console.log(JSON.stringify({ login: "octo" }));
}
`, { mode: 0o700 });
  const store = new Store(":memory:");
  const device = new GitHubDevice(store, key, undefined, cli);
  const started = await device.begin("local-owner", "remote", AbortSignal.timeout(15000));
  assert.equal(started.deviceCode, "9E42-58D7");
  await started.result.catch(() => {});
});

test("GitHub CLI rotation survives errors, concurrent calls and restarts without restoring revoked access", async t => {
  const dir = await testDirectory(t, "github-refresh-");
  const cli = join(dir, "gh"), key = join(dir, "key"), db = join(dir, "store.db");
  const counter = join(dir, "generation");
  await writeFile(counter, "0");
  await writeFile(cli, `#!/usr/bin/env node
const fs = require("node:fs");
const counter = ${JSON.stringify(counter)};
const n = Number(fs.readFileSync(counter, "utf8"));
const config = i => "github.com:\\n  refreshable_oauth_token:\\n    access_token: ghu_fixture" + i + "\\n    refresh_token: ghr_fixture" + i + "\\n";
if (process.argv[2] === "auth") {
  console.error("One-time code: AAAA-BBBB");
  fs.writeFileSync("hosts.yml", config(0));
} else {
  if (fs.readFileSync("hosts.yml", "utf8") !== config(n)) process.exit(1);
  const target = process.argv.at(-1);
  if (target.endsWith("/expired")) {
    fs.writeFileSync("hosts.yml", "github.com: {}");
    console.log("{}");
    process.exit(0);
  }
  fs.writeFileSync("hosts.yml", config(n+1));
  fs.writeFileSync(counter, String(n+1));
  if (target.endsWith("/hidden")) {
    console.error("gh: Not found (HTTP 404)");
    process.exit(1);
  }
  console.log(JSON.stringify({login:"octo", full_name:"acme/private"}));
}
`, { mode: 0o700 });
  let store = new Store(db);
  t.after(() => store.close());
  let device = new GitHubDevice(store, key, undefined, cli);
  const userId = "local-owner", state = randomUUID(), remoteId = randomUUID(), signal = AbortSignal.timeout(15000);
  const login = await device.begin(userId, remoteId, signal);
  const sealed = await login.result;
  store.connections.saveLink(randomUUID(), state, { userId, appId: null }, toolkit, device.authConfigId, remoteId, Date.now() + 10000);
  assert(store.connections.activateLink(store.connections.link(state), sealed));
  const account = store.connections.account(store.connections.list(userId)[0].id);
  const read = async (repo = repository) => JSON.parse(await device.execute(account, "GITHUB_NATIVE_READ",
    { repository: repo, operation: "metadata" }, signal, () => true));
  assert.equal((await read("acme/hidden")).status, 404);
  const renewed = store.connections.credential(account.id);
  assert.notEqual(renewed, sealed);
  assert(!renewed.includes("fixture"));
  assert.equal(store.connections.rotateCredential(account.id, sealed, "stale"), false);
  store.close();
  store = new Store(db);
  device = new GitHubDevice(store, key, undefined, cli);
  for (const result of await Promise.all([read(), read(), read()])) assert.equal(result.full_name, repository);
  assert.equal(await readFile(counter, "utf8"), "5");
  const last = store.connections.credential(account.id);
  assert.match((await read("acme/expired")).error, /reconnect/i);
  assert.equal(store.connections.credential(account.id), last);
  await assert.rejects(device.execute({ ...account, userId: "other" }, "GITHUB_NATIVE_READ",
    { repository, operation: "metadata" }, signal, () => true));
  store.connections.revoke(account.id);
  assert.equal(store.connections.rotateCredential(account.id, last, renewed), false);
  assert.equal(store.connections.credential(account.id), undefined);
});

test("invalid issue writes never dispatch to GitHub", async () => {
  let calls = 0;
  const call = async () => { calls++; };
  for (const [op, parameters] of [
    ["CREATE_ISSUE", { title: " ", body: "details" }],
    ["CREATE_ISSUE", { title: "Issue", body: "body", assignees: ["other"] }],
    ["CREATE_ISSUE_COMMENT", { number: 0, body: "text" }],
    ["CREATE_ISSUE_COMMENT", { number: "1/comments", body: "text" }],
    ["CREATE_ISSUE_COMMENT", { number: 1, body: " " }],
    ["CREATE_ISSUE_COMMENT", { number: 1, body: "text", repository: "owner/../repo" }],
  ]) {
    await assert.rejects(githubOperation("GITHUB_NATIVE_" + op, { repository, ...parameters }, call,
      AbortSignal.timeout(3000)), /Invalid GitHub arguments/);
  }
  assert.equal(calls, 0);
});
