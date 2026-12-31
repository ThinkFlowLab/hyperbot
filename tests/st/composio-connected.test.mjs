import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { KeywordMemories, RecentTurns } from "../../packages/core/dist/index.js";
import { HyperbotClient } from "../../packages/sdk/dist/index.js";
import { createApi } from "../../packages/http/dist/api.js";
import { ComposioProvider } from "../../packages/composio/dist/gateway.js";
import { Store } from "../../packages/persistence/dist/store.js";

test("linking GitHub makes private reads available without catalog downloads or manual grants", async t => {
  const store = new Store(":memory:");
  const token = "connector-owner-token-only-for-tests";
  const name = "GITHUB_GET_A_PULL_REQUEST";
  const listRepos = "GITHUB_LIST_REPOSITORIES_FOR_THE_AUTHENTICATED_USER";
  const repos = Array.from({ length: 30 }, (_, i) => ({ full_name: "owner/repo-" + i, private: i === 0 }));
  const parameters = { owner: "org", repo: "example", pull_number: 14 };
  let allowRead = true;
  let toolkit = "github", callback, lists = 0, loads = 0, scope, remote;
  const write = "GITHUB_CREATE_AN_ISSUE";
  let request = { name, parameters }, removed = false, failAfterDispatch = false;
  const calls = [];
  const transport = {
    async resolveToolkitAuth() { return "ac_github"; },
    async link(_, __, url) {
      callback = new URL(url);
      remote = "ca_" + randomUUID();
      return { remoteId: remote, url: "https://connect.example/github" };
    },
    async isActive() { return true; },
    async disableAccount() {},
    async listToolkits() { return [{ slug: "github", name: "GitHub" }]; },
    async listToolkitTools(app) {
      lists++;
      return app === "slack" ? ["SLACK_SEND_MESSAGE", "SLACK_LIST_CHANNELS", "SLACK_DELETE_MESSAGE"] : removed ? [] : [name, listRepos, write, "GITHUB_CREATE_AN_ISSUE_COMMENT",
        "SLACK_SEND_MESSAGE", ...Array.from({ length: 20 }, (_, i) => "GITHUB_EXTRA_" + i)];
    },
    async loadTool(slug) {
      loads++;
      if (slug === "SLACK_LIST_CHANNELS") return { toolkit, readOnlyHint: allowRead, description: "List channels",
        parameters: { type: "object", properties: {}, additionalProperties: false } };
      return { toolkit, description: "Get a PR", parameters: { type: "object", properties: { repo: { type: "string" } } } };
    },
    async execute(account, slug, input, signal, allowed) {
      assert(allowed());
      calls.push([account.remoteId, slug, input]);
      if (failAfterDispatch) throw Error("offline");
      if (slug === listRepos) return input.page === 2 ? [] : {
        data: repos.map(repo => ({ ...repo, description: "x".repeat(9000) })),
      };
      return "Fixture PR";
    },
  };
  const connector = new ComposioProvider(store, transport, new Map(), new URL("https://example.test"), undefined, undefined, true);
  const app = createApi({ store, token, connector, memories: store, retriever: new KeywordMemories(), compressor: new RecentTurns(),
    runtime: {
      async execute({ runId, tools }) {
        scope = store.toolScope(runId);
        if (!tools.some(t => t.name === request.name)) return { protocol: 1, runId, output: "Unavailable" };
        return { protocol: 1, runId, continuation: "fixture", tools: [{ ...request, interruptId: "pr", callId: "get" }] };
      },
      async resume(runId, _, replies) { return { protocol: 1, runId, output: replies[0].content }; },
    } });
  t.after(() => app.close());
  const base = await app.listen({ port: 0, host: "127.0.0.1" });
  const client = new HyperbotClient(base, token);
  const bot = await client.createBot("GitHub Bot", "Use GitHub.");
  const conversation = await client.createConversation(bot.id);
  async function ask(prompt = "Show me PR 14") {
    const run = await client.sendMessage(conversation.id, prompt, randomUUID());
    return (await client.waitForRun(run.id, undefined, AbortSignal.timeout(5000))).output;
  }
  async function connect(app = "github") {
    const link = await client.connectToolkit(app);
    callback.searchParams.set("connected_account_id", remote);
    callback.searchParams.set("status", "success");
    assert.equal((await fetch(new URL(callback.pathname + callback.search, base))).status, 200);
    return (await client.connectionLinkStatus(link.id)).connectionId;
  }
  assert.equal(await ask(), "Unavailable");
  const id = await connect();
  assert.deepEqual(await client.listConnectionGrants(id), []);
  assert.equal(await ask(), "Fixture PR");
  assert.deepEqual(calls, [[remote, name, parameters]]);
  assert.deepEqual([lists, loads], [0, 1]);
  const reads = change => connector.definitions({ ...scope, ...change }).filter(o => o.definition.name.startsWith("GITHUB_"));
  request = { name: listRepos, parameters: {} };
  const pageOne = JSON.parse(await ask("你看看我有哪些仓库"));
  assert.deepEqual(pageOne.repositories, repos);
  assert.equal(pageOne.nextPage, 2);
  assert.deepEqual(calls.pop(), [remote, listRepos, {}]);
  assert.equal(reads({}).find(o => o.definition.name === listRepos).definition.effect, "read");
  request.parameters = { page: 2, per_page: 30, type: "owner", sort: "updated", direction: "desc" };
  assert.deepEqual(JSON.parse(await ask()).repositories, []);
  assert.deepEqual(calls.pop(), [remote, listRepos, request.parameters]);
  for (const invalid of [{ owner: "foreign" }, { repo: "other" }, { page: 0 }, { per_page: 101 }, { type: "write" }]) {
    request.parameters = invalid;
    await ask();
  }
  assert.equal(calls.length, 1);
  assert.equal(lists, 0);
  assert.deepEqual(await client.listActions(), []);
  assert.deepEqual(await client.listConnectionGrants(id), []);
  const comments = "GITHUB_LIST_ISSUE_COMMENTS";
  const page = { owner: "org", repo: "example", issue_number: 14, page: 2, per_page: 100 };
  assert.equal(reads({}).find(o => o.definition.name === comments).definition.effect, "read");
  request = { name: comments, parameters: page };
  assert.equal(await ask(), "Fixture PR");
  assert.deepEqual(calls.pop(), [remote, comments, page]);
  assert.equal(lists, 0);
  for (const patch of [{ page: 0 }, { per_page: 101 }, { issue_number: 0 }, { body: "comment" }]) {
    request = { name: comments, parameters: { ...page, ...patch } };
    assert.notEqual(await ask(), "Fixture PR");
  }
  assert.equal(calls.length, 1);
  request = { name, parameters };
  for (const change of [{ groupId: "group" }, { triggerSource: "schedule" }, { userId: "stranger" }, { conversationId: null }]) {
    assert.deepEqual(reads(change), []);
    assert(!connector.definitions({ ...scope, ...change }).some(tool => tool.binding.startsWith("connected:")));
  }
  toolkit = "other";
  assert.notEqual(await ask(), "Fixture PR");
  assert.equal(calls.length, 1);
  toolkit = "github";
  const second = await connect();
  assert.deepEqual(reads({}), []);
  assert(!(await client.listConnections()).some(c => c.automaticTools));
  await client.revokeConnection(second);
  const grant = await client.grantConnection(id, { botId: bot.id, tool: name, fixedArguments: { repo: "restricted" } });
  assert.deepEqual(reads({}).filter(o => o.definition.name === name).map(o => o.binding), [grant.id]);
  await client.removeConnectionGrant(id, grant.id);
  assert.equal(await ask(), "Unavailable");
  request = { name: "list_connectors", parameters: { query: "github" } };
  assert.equal(JSON.parse(await ask()).items[0].findTools, "find_github_tools");
  request = { name: "find_github_tools", parameters: { query: "*" } };
  const catalog = JSON.parse(await ask());
  assert.equal(catalog.total, 23);
  assert.equal(catalog.nextPage, 2);
  assert(catalog.matches.includes(listRepos));
  assert(!catalog.matches.includes(name) && !catalog.matches.includes("SLACK_SEND_MESSAGE"));
  request.parameters.page = 2;
  assert.deepEqual(JSON.parse(await ask()).matches, ["GITHUB_EXTRA_17", "GITHUB_EXTRA_18", "GITHUB_EXTRA_19"]);
  request.parameters = { query: "list my repos" };
  assert.equal(JSON.parse(await ask()).callDirectly, listRepos);
  request.parameters = { query: listRepos };
  const direct = JSON.parse(await ask());
  assert.equal(direct.callDirectly, listRepos);
  assert.deepEqual(direct.parameters.required, []);
  request = { name: "use_github_tool", parameters: { slug: listRepos, arguments: {} } };
  assert.equal(JSON.parse(await ask()).error, "tool_not_dispatched");
  request = { name: "find_github_tools", parameters: { query: "create issue" } };
  assert.deepEqual(JSON.parse(await ask()).matches, [write, "GITHUB_CREATE_AN_ISSUE_COMMENT"]);
  request.parameters.query = "GITHUB_COMMENT_INLINE";
  assert.deepEqual(JSON.parse(await ask()).matches, ["GITHUB_CREATE_AN_ISSUE_COMMENT"]);
  request.parameters.query = write;
  const found = JSON.parse(await ask());
  assert.equal(found.slug, write);
  assert.equal(found.parameters.properties.repo.type, "string");
  const args = { owner: "org", repo: "example", title: "Test" };
  async function propose(slug, account = id, input = args) {
    request = { name: "use_" + toolkit + "_tool", parameters: { slug, arguments: input } };
    const run = await client.sendMessage(conversation.id, slug, randomUUID());
    const signal = AbortSignal.timeout(5000);
    let action;
    while (!(action = (await client.listActions(run.id))[0])) await sleep(20, undefined, { signal });
    assert.equal(action.kind, "approval");
    assert.equal(action.connectionId, account);
    assert.deepEqual(action.parameters, request.parameters);
    return action;
  }
  async function approve(action) {
    await client.resolveAction(action.id, { decision: "approve" });
    await client.waitForRun(action.runId, undefined, AbortSignal.timeout(5000));
  }
  for (const [slug, input] of [[name, args], ["SLACK_SEND_MESSAGE", args], ["GET_REPOSITORY_CONTENT", args],
    ["GITHUB_UNKNOWN_ACTION", args], ["GITHUB_CREATE_AN_ISSUE_COMMENT", args], [write, { ...args, repo: 42 }]]) {
    request = { name: "use_github_tool", parameters: { slug, arguments: input } };
    assert.equal(JSON.parse(await ask()).error, "tool_not_dispatched");
    assert.deepEqual(await client.listActions(), []);
  }
  const stale = await propose(write);
  removed = true;
  await approve(stale);
  assert.equal(JSON.parse((await client.getRun(stale.runId)).output).error, "tool_not_dispatched");
  removed = false;
  assert.equal(JSON.parse(await ask()).error, "tool_not_dispatched");
  request = { name: "find_github_tools", parameters: { query: write } };
  assert.equal(JSON.parse(await ask()).slug, write);
  const valid = await propose(write);
  assert.equal(calls.length, 1);
  await approve(valid);
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[1], [calls[0][0], write, args]);
  failAfterDispatch = true;
  const unknown = await propose(write);
  await client.resolveAction(unknown.id, { decision: "approve" });
  const result = await client.waitForRun(unknown.runId, undefined, AbortSignal.timeout(5000));
  assert.equal(result.state, "interrupted");
  assert.equal(result.error, "tool_outcome_unknown");
  assert.equal(calls.length, 3);
  failAfterDispatch = false;
  const pending = await propose(write);
  await client.revokeConnection(id);
  await assert.rejects(approve(pending));
  toolkit = "slack";
  const slack = await connect("slack");
  request = { name: "find_slack_tools", parameters: { query: "send message" } };
  assert.equal(JSON.parse(await ask()).matches[0], "SLACK_SEND_MESSAGE");
  request.parameters.query = "SLACK_SEND_MESSAGE";
  assert.equal(JSON.parse(await ask()).callWith, "use_slack_tool");
  request.parameters.query = "SLACK_DELETE_MESSAGE";
  assert.equal(JSON.parse(await ask()).callWith, "use_slack_tool");
  const deletion = await propose("SLACK_DELETE_MESSAGE", slack, { channel: "example", ts: "1" });
  assert.equal(calls.length, 3);
  await client.resolveAction(deletion.id, { decision: "deny" });
  await client.waitForRun(deletion.runId, undefined, AbortSignal.timeout(5000));
  request = { name: "find_slack_tools", parameters: { query: "SLACK_LIST_CHANNELS" } };
  assert.equal(JSON.parse(await ask()).callWith, "read_slack_tool");
  request = { name: "read_slack_tool", parameters: { slug: "SLACK_LIST_CHANNELS", arguments: {} } };
  assert.equal(await ask(), "Fixture PR");
  assert.deepEqual(calls.pop(), [remote, "SLACK_LIST_CHANNELS", {}]);
  assert.deepEqual(await client.listConnectionGrants(slack), []);
  allowRead = false;
  assert.notEqual(await ask(), "Fixture PR");
  allowRead = true;
  for (const slug of ["SLACK_SEND_MESSAGE", "SLACK_DELETE_MESSAGE", "GITHUB_GET_A_REPOSITORY"]) {
    request.parameters.slug = slug;
    assert.notEqual(await ask(), "Fixture PR");
  }
  request.parameters.slug = "SLACK_LIST_CHANNELS";
  request.parameters.arguments = { extra: "invalid" };
  assert.notEqual(await ask(), "Fixture PR");
  request.parameters.arguments = {};
  const pinned = await client.grantConnection(slack, { botId: bot.id, tool: "SLACK_LIST_CHANNELS" });
  assert.notEqual(await ask(), "Fixture PR");
  await client.removeConnectionGrant(slack, pinned.id);
  assert.notEqual(await ask(), "Fixture PR");
  await client.revokeConnection(slack);
  assert.equal(await ask(), "Unavailable");
  toolkit = "gmail";
  await connect("gmail");
  const gmail = connector.definitions(scope).map(o => o.definition.name);
  assert(gmail.includes("find_gmail_tools") && gmail.includes("read_gmail_tool") && gmail.includes("use_gmail_tool"));
  assert(!gmail.includes("request_gmail_search"));
  assert.deepEqual(reads({}), []);
  assert.equal(calls.length, 3);
});

test("tool search ranks specific subjects and keeps approximate matches as suggestions", async () => {
  const { matchTools } = await import("../../packages/composio/dist/actions.js");
  const slugs = ["GITHUB_GET_A_REPOSITORY", "GITHUB_GET_REPOSITORY_CONTENT", "GITHUB_LIST_COMMITS",
    "GITHUB_LIST_BRANCHES", "GITHUB_LIST_REPOSITORY_TAGS", "GITHUB_GET_AN_ISSUE",
    "GITHUB_LIST_ISSUE_COMMENTS", "GITHUB_CREATE_A_REVIEW_COMMENT_FOR_A_PULL_REQUEST", "GITHUB_REMOVE_LABEL"];
  for (const [query, expected] of [
    ["read file contents from repository at ref", 1], ["get commit or file history for repository", 2],
    ["list repository branches or tags", 4], ["get issue details body comments", 6],
    ["post inline review comment on PR", 7], ["repo contents", 1], ["branch", 3],
  ]) assert.equal(matchTools(slugs, query, "github").matches[0], slugs[expected], query);
  assert.deepEqual(matchTools(slugs, "github_get_an_issue", "github"), { matches: [slugs[5]], exact: true });
  for (const query of ["...", "github", "get quux", "remove quux", "movi", "GITHUB_UNKNOWN_ACTION"]) {
    assert.deepEqual(matchTools(slugs, query, "github").matches, []);
  }
  const mine = "GITHUB_LIST_REPOSITORIES_FOR_THE_AUTHENTICATED_USER";
  const noisy = Array.from({ length: 40 }, (_, i) => "GITHUB_LIST_REPOSITORY_LABELS_" + i);
  assert.equal(matchTools([...noisy, mine], "list my repos", "github").matches[0], mine);
  const many = Array.from({ length: 28 }, (_, i) => "APP_LIST_GROUP_" + i);
  assert.deepEqual(matchTools(many, "groups", "app").matches, many.slice(0, 20));
});
