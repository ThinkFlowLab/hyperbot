import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { KeywordMemories, RecentTurns } from "../packages/core/dist/index.js";
import { HyperbotClient } from "../packages/sdk/dist/index.js";
import { createApi } from "../packages/http/dist/api.js";
import { ComposioProvider } from "../packages/composio/dist/gateway.js";
import { Store } from "../packages/persistence/dist/store.js";

test("linking GitHub makes private reads available without catalog downloads or manual grants", async t => {
  const store = new Store(":memory:");
  const token = "connector-owner-token-only-for-tests";
  const name = "GITHUB_GET_A_PULL_REQUEST";
  const parameters = { owner: "org", repo: "example", pull_number: 14 };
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
    async listToolkitTools(app) {
      lists++;
      return app === "slack" ? ["SLACK_SEND_MESSAGE"] : removed ? [] : [name, write, "GITHUB_CREATE_AN_ISSUE_COMMENT", "SLACK_SEND_MESSAGE"];
    },
    async loadTool() {
      loads++;
      return { toolkit, description: "Get a PR", parameters: { type: "object", properties: { repo: { type: "string" } } } };
    },
    async execute(account, slug, input, signal, allowed) {
      assert(allowed());
      calls.push([account.remoteId, slug, input]);
      if (failAfterDispatch) throw Error("offline");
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
  async function ask() {
    const run = await client.sendMessage(conversation.id, "Show me PR 14", randomUUID());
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
  assert.equal(reads({}).length, 7);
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
  request = { name: "find_github_tools", parameters: { query: "create issue" } };
  assert.deepEqual(JSON.parse(await ask()).matches, [write, "GITHUB_CREATE_AN_ISSUE_COMMENT"]);
  request.parameters.query = "GITHUB_COMMENT_INLINE";
  assert.deepEqual(JSON.parse(await ask()).matches, ["GITHUB_CREATE_AN_ISSUE_COMMENT"]);
  request.parameters.query = write;
  const found = JSON.parse(await ask());
  assert.equal(found.slug, write);
  assert.equal(found.parameters.properties.repo.type, "string");
  const args = { owner: "org", repo: "example", title: "Test" };
  async function propose(slug) {
    request = { name: "use_github_tool", parameters: { slug, arguments: args } };
    const run = await client.sendMessage(conversation.id, "Open an issue", randomUUID());
    const signal = AbortSignal.timeout(5000);
    let action;
    while (!(action = (await client.listActions(run.id))[0])) await sleep(20, undefined, { signal });
    assert.equal(action.kind, "approval");
    assert.equal(action.connectionId, id);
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
  await connect("slack");
  request = { name: "find_slack_tools", parameters: { query: "send message" } };
  assert.equal(JSON.parse(await ask()).slug, "SLACK_SEND_MESSAGE");
  assert.deepEqual(reads({}), []);
  assert.equal(calls.length, 3);
});

test("tool search ranks specific subjects and keeps approximate matches as suggestions", async () => {
  const { matchTools } = await import("../packages/composio/dist/actions.js");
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
  const many = Array.from({ length: 28 }, (_, i) => "APP_LIST_GROUP_" + i);
  assert.deepEqual(matchTools(many, "groups", "app").matches, many.slice(0, 20));
});
