// Regression tests for issue #804: preserve expired write-tool approval payload and allow re-approval without full retry.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import test from "node:test";
import { KeywordMemories, RecentTurns } from "../../packages/core/dist/index.js";
import { ToolRegistry } from "../../packages/execution/dist/tools.js";
import { createApi } from "../../packages/http/dist/api.js";
import { localAdmin } from "../../packages/persistence/dist/access.js";
import { Store } from "../../packages/persistence/dist/store.js";
import { HyperbotClient } from "../../packages/sdk/dist/index.js";

const ownerToken = "hyperbot-expired-approval-owner";

async function waitFor(check, label, timeoutMs = 6_000) {
  const deadline = performance.now() + timeoutMs;
  while (performance.now() < deadline) {
    const value = await check();
    if (value) return value;
    await sleep(20);
  }
  throw new Error(`Timed out waiting for ${label}`);
}

test("expired write approval preserves saved payload, reopens without re-running reads or auto-executing, and completes on approval", async (t) => {
  const store = new Store(":memory:");
  const readDef = {
    name: "fetch_pr",
    version: "1",
    description: "Read PR metadata",
    effect: "read",
    parameters: { type: "object", properties: { pr: { type: "number" } }, required: ["pr"], additionalProperties: false },
  };
  const writeDef = {
    name: "use_github_tool",
    version: "1",
    description: "Run a GitHub connector write tool",
    effect: "write",
    parameters: {
      type: "object",
      properties: {
        slug: { type: "string" },
        arguments: { type: "object" },
      },
      required: ["slug", "arguments"],
      additionalProperties: false,
    },
  };
  const savedParams = {
    slug: "GITHUB_CREATE_AN_ISSUE_COMMENT",
    arguments: {
      owner: "ThinkFlowLab",
      repo: "hyperbot",
      issue_number: 804,
      body: "Reviewed all 16 files.\n\nLGTM!",
    },
  };

  let readCalls = 0;
  let writeCalls = 0;
  let receivedWriteParams = null;
  let discarded = 0;

  const app = createApi({
    store,
    token: ownerToken,
    memories: store,
    compressor: new RecentTurns(),
    retriever: new KeywordMemories(),
    runtime: {
      execute: async ({ runId }) => ({
        protocol: 1,
        runId,
        continuation: "a1a1a1a1",
        tools: [{ interruptId: "read-1", callId: "call-read-1", name: "fetch_pr", parameters: { pr: 804 } }],
      }),
      resume: async (runId, continuation, replies) => {
        if (continuation === "a1a1a1a1") {
          assert.equal(replies.length, 1);
          assert.equal(replies[0].ok, true);
          return {
            protocol: 1,
            runId,
            continuation: "b2b2b2b2",
            tools: [{ interruptId: "write-1", callId: "call-write-1", name: "use_github_tool", parameters: savedParams }],
          };
        }
        assert.equal(continuation, "b2b2b2b2");
        assert.equal(replies.length, 1);
        assert.equal(replies[0].ok, true);
        return { protocol: 1, runId, output: "Posted review comment." };
      },
      discard: async () => { discarded++; },
    },
    tools: new ToolRegistry([{
      definitions: () => [readDef, writeDef],
      async execute(name, parameters) {
        if (name === "fetch_pr") {
          readCalls++;
          return { content: JSON.stringify({ pr: parameters.pr, files: 16 }) };
        }
        if (name === "use_github_tool") {
          writeCalls++;
          receivedWriteParams = parameters;
          return { content: JSON.stringify({ ok: true }) };
        }
        throw new Error(`Unexpected tool: ${name}`);
      },
    }]),
  });
  t.after(() => app.close());

  const baseUrl = await app.listen({ port: 0, host: "127.0.0.1" });
  const owner = new HyperbotClient(baseUrl, ownerToken);
  const bot = await owner.createBot("Reviewer", "Review PRs carefully.");
  await owner.setBotTool(bot.id, "fetch_pr", true);
  await owner.setBotTool(bot.id, "use_github_tool", true);

  // Create another human user (non-owner) and a non-human service principal to verify access control.
  const appReg = store.access.createApplication("Test App", ["bots"]);
  const otherUser = store.access.createUser("Other Human");
  const otherCred = store.access.issueCredential(appReg.id, otherUser.id, "other");
  const otherClient = new HyperbotClient(baseUrl, otherCred.token);

  const serviceUser = store.access.createServicePrincipal("Automation Bot", null);
  const serviceCred = store.access.issueCredential(appReg.id, serviceUser.id, "svc");
  const serviceClient = new HyperbotClient(baseUrl, serviceCred.token);
  const serviceBot = await serviceClient.createBot("Service Reviewer", "Review PRs.");
  await serviceClient.setBotTool(serviceBot.id, "fetch_pr", true);
  await serviceClient.setBotTool(serviceBot.id, "use_github_tool", true);

  // Start the owner's run and wait for the write approval to pause.
  const run = await owner.createRun(bot.id, "Review PR #804", randomUUID());
  const initialAction = await waitFor(async () => (await owner.listActions(run.id))[0], "initial pending approval");
  assert.equal(initialAction.toolName, "use_github_tool");
  assert.equal(readCalls, 1);
  assert.equal(writeCalls, 0);

  // Expire the approval pause.
  const discardedPauses = store.expireToolPauses(Date.now() + 30 * 60_000);
  assert.deepEqual(discardedPauses, []);
  assert.equal(discarded, 0);

  const interrupted = await owner.getRun(run.id);
  assert.equal(interrupted.state, "interrupted");
  assert.equal(interrupted.error, "action_expired");
  assert.deepEqual(await owner.listActions(run.id), []);

  // GET /v1/runs/:id/expired-approval returns the exact saved payload.
  const summary = await owner.expiredApproval(run.id);
  assert.equal(summary.runId, run.id);
  assert.equal(summary.canRequestApproval, true);
  assert.equal(summary.actions.length, 1);
  assert.equal(summary.actions[0].toolName, "use_github_tool");
  assert.equal(summary.actions[0].status, "expired");
  assert.deepEqual(summary.actions[0].parameters, savedParams);

  // Non-owner cannot read or reopen the expired approval.
  await assert.rejects(otherClient.expiredApproval(run.id), { status: 404, code: "run_not_found" });
  await assert.rejects(otherClient.requestApprovalAgain(run.id), { status: 404, code: "run_not_found" });

  // Non-human service principal cannot call request-approval even on its own run.
  const svcRun = await serviceClient.createRun(serviceBot.id, "Service review", randomUUID());
  await waitFor(() => store.tools.pause(svcRun.id), "service run pause");
  store.expireToolPauses(Date.now() + 30 * 60_000);
  const svcSummary = await serviceClient.expiredApproval(svcRun.id);
  assert.equal(svcSummary.canRequestApproval, false);
  await assert.rejects(serviceClient.requestApprovalAgain(svcRun.id), { status: 403, code: "human_action_required" });

  // Re-request approval as the human owner: must reopen as pending WITHOUT executing or re-running reads.
  const reopened = await owner.requestApprovalAgain(run.id);
  assert.equal(reopened.state, "waiting_user");
  assert.equal(reopened.error, null);
  assert.equal(readCalls, 2); // 1 for owner run + 1 for svcRun; owner run did NOT re-run fetch_pr
  assert.equal(writeCalls, 0);

  const pendingActions = await owner.listActions(run.id);
  assert.equal(pendingActions.length, 1);
  assert.equal(pendingActions[0].id, initialAction.id);
  assert.equal(pendingActions[0].status, "pending");
  assert.deepEqual(pendingActions[0].parameters, savedParams);

  // Approving the reopened action executes the exact saved write call and completes the run.
  await owner.resolveAction(pendingActions[0].id, { decision: "approve" });
  const completed = await owner.waitForRun(run.id, undefined, AbortSignal.timeout(6_000));
  assert.equal(completed.state, "succeeded");
  assert.equal(completed.output, "Posted review comment.");
  assert.equal(writeCalls, 1);
  assert.equal(readCalls, 2);
  assert.deepEqual(receivedWriteParams, savedParams);
});

test("worker replacement discards kept expired approval pauses while preserving saved payload visibility", async (t) => {
  const store = new Store(":memory:");
  t.after(() => store.close());
  const bot = store.createBot("WorkerBot", "Write");
  const conv = store.createConversation(bot.id, localAdmin.userId);
  const run = store.enqueue(bot.id, conv.id, "Post comment", randomUUID()).run;
  const claimed = store.claim("worker-a");
  assert.equal(claimed.id, run.id);
  const expiresAt = Date.now() + 20_000;
  store.startToolPause(run.id, "cont-worker-a", [{
    name: "use_github_tool",
    interruptId: "w-1",
    callId: "c-1",
    parameters: { slug: "GITHUB_CREATE_AN_ISSUE_COMMENT", arguments: { owner: "o", repo: "r", issue_number: 1, body: "Hi" } },
    definition: { name: "use_github_tool", version: "1", description: "GitHub", effect: "write", parameters: {} },
  }], expiresAt, "worker-a");
  store.releaseRunLease(claimed);

  // Expire the approval -> pause is preserved.
  assert.deepEqual(store.expireToolPauses(expiresAt + 1), []);
  assert.equal(store.expiredApproval(run.id, localAdmin).canRequestApproval, true);

  // Worker is replaced -> kept pause bound to worker-a is discarded.
  store.interruptLostContinuations("worker-b");
  const after = store.expiredApproval(run.id, localAdmin);
  assert.equal(after.actions.length, 1);
  assert.equal(after.canRequestApproval, false);
  assert.equal(store.requestApprovalAgain(run.id, localAdmin), "unavailable");
});
