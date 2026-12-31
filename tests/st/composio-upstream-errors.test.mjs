import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { KeywordMemories, RecentTurns, ConnectorFailure } from "../../packages/core/dist/index.js";
import { HyperbotClient } from "../../packages/sdk/dist/index.js";
import { createApi } from "../../packages/http/dist/api.js";
import { ComposioProvider } from "../../packages/composio/dist/gateway.js";
import { ComposioSdkTransport } from "../../packages/composio/dist/index.js";
import { executionResultDetail, safeUpstreamReason, thrownErrorDetail } from "../../packages/composio/dist/upstream-error.js";
import { Store } from "../../packages/persistence/dist/store.js";
import { publicConnectorAuthConfigId } from "../../packages/persistence/dist/index.js";

const read = "GITHUB_GET_A_REPOSITORY";
const apiKey = "composio-test-api-key-604";
const ownerToken = "connector-owner-token-only-for-tests";

function sdkTransport(execute) {
  const transport = new ComposioSdkTransport(apiKey);
  transport.client = {
    sessions: { async create() { return { sessionId: "session-604" }; } },
    getClient() {
      return { toolRouter: { session: { execute, async delete() { return {}; } } } };
    },
  };
  return transport;
}

const account = { id: "account", toolkit: "github", userId: "user", remoteId: "remote", authConfigId: "config", status: "active" };

async function sdkFailure(result) {
  const transport = sdkTransport(async () => result);
  try {
    await transport.execute(account, read, { owner: "org", repo: "private" }, new AbortController().signal, () => true);
  } catch (error) {
    return error;
  }
  assert.fail("expected the execution to fail");
}

test("non-completed Composio results keep the upstream HTTP status and message", async () => {
  const notFound = await sdkFailure({ result_type: "failed", log_id: "log",
    error: '{"message":"Not Found","documentation_url":"https://docs.github.com/rest","status":"404"}', data: {} });
  assert.equal(notFound.message, "Composio tool did not complete");
  assert.equal(notFound.status, 404);
  assert.match(notFound.upstreamReason, /Not Found/);

  const forbidden = await sdkFailure({ result_type: "failed", log_id: "log", error: "403 Forbidden",
    data: { message: "Resource not accessible by integration" } });
  assert.equal(forbidden.status, 403);

  const nested = await sdkFailure({ result_type: "failed", log_id: "log", error: null,
    data: { status_code: 404, message: "Not Found" } });
  assert.equal(nested.status, 404);
  assert.equal(nested.upstreamReason, "Not Found");

  const text = await sdkFailure({ result_type: "failed", log_id: "log",
    error: "404 Client Error: Not Found for url: https://api.github.com/repos/org/private", data: {} });
  assert.equal(text.status, 404);

  const blocked = await sdkFailure({ result_type: "blocked", message: "Tool execution blocked by policy",
    reason: { type: "request_blocked", hook_id: "hook" } });
  assert.equal(blocked.status, undefined);
  assert.equal(blocked.upstreamReason, "Blocked by Composio: Tool execution blocked by policy");

  const empty = await sdkFailure({ result_type: "failed", log_id: "log", error: null, data: {} });
  assert.equal(empty.status, undefined);
  assert.equal(empty.upstreamReason, undefined);

  assert.deepEqual(executionResultDetail({ result_type: "input_required", input_requests: {} }), {});
});

test("thrown SDK errors expose status and body message without trusting arbitrary messages", () => {
  const sdk = Object.assign(new Error('404 {"error":{"message":"Connected account not found"}}'), {
    status: 404, error: { error: { message: "Connected account not found", code: 606, slug: "x", status: 404 } },
  });
  assert.deepEqual(thrownErrorDetail(sdk), { status: 404, reason: "Connected account not found" });

  const prefixed = Object.assign(new Error("403 Forbidden resource"), { statusCode: 403 });
  assert.deepEqual(thrownErrorDetail(prefixed), { status: 403, reason: "Forbidden resource" });

  const opaque = Object.assign(new Error("private provider response"), { status: 403 });
  assert.deepEqual(thrownErrorDetail(opaque), { status: 403 });

  const leading = new Error("404 Not Found");
  assert.deepEqual(thrownErrorDetail(leading), { status: 404, reason: "Not Found" });

  assert.deepEqual(thrownErrorDetail(new Error("Connection permission was removed")), {});
  assert.deepEqual(thrownErrorDetail(Object.assign(new Error("x"), { code: "ETIMEDOUT" })), {});
});

test("upstream reasons are redacted, stripped of URL queries and control characters, and bounded", () => {
  const redact = text => text.replaceAll(apiKey, "[redacted]");
  const safe = safeUpstreamReason(`Denied ${apiKey} token=abc123secret\n\u0007 see https://example.com/cb?code=xyz#frag ghp_${"a".repeat(30)}`, redact);
  assert(!safe.includes(apiKey));
  assert(!safe.includes("abc123secret"));
  assert(!safe.includes("code=xyz"));
  assert(!safe.includes("ghp_"));
  assert(!/[\u0000-\u001f]/.test(safe));
  assert.match(safe, /https:\/\/example\.com\/cb/);
  const long = safeUpstreamReason("Not Found ".repeat(60));
  assert.equal(long.length, 200);
  assert(long.endsWith("…"));
  assert.equal(safeUpstreamReason(" \n "), undefined);
  assert.equal(safeUpstreamReason(undefined), undefined);
});

test("ConnectorFailure formats a status phrase and reason with safe fallbacks", () => {
  assert.equal(new ConnectorFailure(404, false, "Not Found").upstreamReason, "404 Not Found.");
  assert.equal(new ConnectorFailure(404, false, '{"message":"Not Found"}').upstreamReason, '404 Not Found: {"message":"Not Found"}');
  assert.equal(new ConnectorFailure(403, false, "Resource not accessible by integration").upstreamReason,
    "403 Forbidden: Resource not accessible by integration");
  assert.equal(new ConnectorFailure(undefined, false, "Blocked by Composio: policy").upstreamReason, "Blocked by Composio: policy");
  assert.equal(new ConnectorFailure(403, false).upstreamReason, "403 Forbidden.");
  assert.equal(new ConnectorFailure(418, false).upstreamReason, "Connector returned HTTP 418.");
  assert.equal(new ConnectorFailure(undefined, true).upstreamReason, "Connector timed out.");
  assert.equal(new ConnectorFailure(undefined, false).upstreamReason, "Connector failed.");
  const failure = new ConnectorFailure(404, false, "Not Found");
  assert.equal(failure.upstreamCode, "404");
  assert.equal(failure.diagnostic, "connector_http_404");
});

test("tool_read_failed receipts carry the upstream status and short reason", async t => {
  const store = new Store(":memory:");
  const reads = [read, "GITHUB_GET_AN_ISSUE", "GITHUB_LIST_REPOSITORY_ISSUES", "GITHUB_GET_A_PULL_REQUEST"];
  const sdk = sdkTransport(async (_session, params) => {
    if (params.tool_slug === read) return { result_type: "failed", log_id: "log", data: {},
      error: `{"message":"Not Found - although the connected user is an org admin, the OAuth App has no organization access","documentation_url":"https://docs.github.com/rest?key=${apiKey}","status":"404"}` };
    if (params.tool_slug === reads[1]) return { result_type: "failed", log_id: "log", error: null, data: {} };
    if (params.tool_slug === reads[2]) throw Object.assign(new Error("502 upstream"), { status: 502,
      error: { error: { message: `Upstream proxy failed token=${apiKey}`, code: 1, slug: "s", status: 502 } } });
    throw Object.assign(new Error(apiKey), { status: 403 });
  });
  const transport = {
    redact: sdk.redact,
    async resolveToolkitAuth() { return publicConnectorAuthConfigId; },
    async listToolkitTools() { return reads; },
    async loadTool() { return { toolkit: "github", description: "Test", parameters: { type: "object" } }; },
    execute: (...args) => sdk.execute(...args),
  };
  const connector = new ComposioProvider(store, transport, new Map(), new URL("http://127.0.0.1"), undefined, undefined, true);
  const app = createApi({ store, token: ownerToken, connector, memories: store, retriever: new KeywordMemories(),
    compressor: new RecentTurns(), runtime: {
      async execute({ runId, input, tools }) {
        assert(tools.some(tool => tool.name === input));
        return { protocol: 1, runId, continuation: "fixture", tools: [
          { interruptId: "test", callId: "test", name: input, parameters: {} },
        ] };
      },
      async resume(runId, _, replies) { return { protocol: 1, runId, output: replies[0].content }; },
    } });
  t.after(() => app.close());
  const diagnostics = [];
  store.observeRuns(event => diagnostics.push(event));
  const client = new HyperbotClient(await app.listen({ port: 0, host: "127.0.0.1" }), ownerToken);
  const link = await client.connectToolkit("github");
  const { connectionId } = await client.connectionLinkStatus(link.id);
  const bot = await client.createBot("Reader", "Use the requested GitHub tool.");
  for (const tool of reads) {
    const grant = await client.grantConnection(connectionId, { botId: bot.id, tool });
    assert.equal(grant.effect, "read");
  }
  const receipts = [];
  for (const tool of reads) {
    const { id } = await client.createRun(bot.id, tool, randomUUID());
    const result = await client.waitForRun(id, undefined, AbortSignal.timeout(5000));
    assert.equal(result.state, "succeeded");
    receipts.push(JSON.parse(result.output));
    assert(!result.output.includes(apiKey), result.output);
  }
  assert.equal(receipts[0].error, "tool_read_failed");
  assert.equal(receipts[0].upstream_code, "404");
  assert.equal(receipts[0].upstream_reason,
    "404 Not Found: although the connected user is an org admin, the OAuth App has no organization access");
  assert.equal(receipts[1].upstream_code, "upstream_failure");
  assert.equal(receipts[1].upstream_reason, "Connector failed.");
  assert.equal(receipts[2].upstream_code, "502");
  assert.equal(receipts[2].upstream_reason, "502 Bad Gateway: Upstream proxy failed token=[redacted]");
  assert.equal(receipts[3].upstream_code, "403");
  assert.equal(receipts[3].upstream_reason, "403 Forbidden.");
  assert(diagnostics.some(e => e.code === "connector_http_404"));
  assert(!JSON.stringify(diagnostics).includes(apiKey));
});
