import { DatabaseSync } from "node:sqlite";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import test from "node:test";
import { auditHandoff, handoffDiagnostics } from "../support/specialist-receipt.mjs";
import { answer, modelTurn, nativeProduct } from "../../apps/chat/test/advanced-product-native-fixture.mjs";

test("a correct parent reply alone cannot verify a private reviewer handoff", { timeout: 45_000 }, async t => {
  const code = randomUUID();
  let scenario;
  const { client, directory } = await nativeProduct(t, async body => {
    const { context, results, call } = modelTurn(body);
    if (context.current_request.startsWith("You are the private")) {
      return answer(scenario === "omitted" ? "No code." : code);
    }
    const system = body.messages.filter(message => message.role === "system").map(message => message.content).join(" ");
    assert.match(system, /Honor explicit delegation even for a simple task/);
    assert.match(system, /position of units and currency codes/);
    if (!results.length) return call("start", scenario === "fork" ? "fork_agent" : "spawn_agent", {
      name: "audit", role: scenario === "role" ? "research" : "review",
      task: scenario === "assignment" ? "Repeat the code." : "Repeat " + code,
    });
    if (results.length === 1) {
      if (scenario === "skip" || scenario === "wrong") {
        // Let the specialist finish independently. Even a perfect copy of the input
        // in both replies must not substitute for returning this child's result.
        const child = await client.waitForRun(JSON.parse(results[0].content).id, undefined, t.signal);
        assert.equal(child.state, "succeeded");
        if (scenario === "skip") return answer(code);
        return call("wait", "wait_agent", { name: "other" });
      }
      return call("wait", "wait_agent", { name: "audit" });
    }
    return answer(scenario === "summary" ? "Done." : code);
  }, { apiEnv: { HYPERBOT_MAX_ACTIVE_RUNS: "2" } });
  const bot = await client.createBot("Coordinator", "Use a private reviewer.");
  const db = join(directory, "state.sqlite");
  for (const [mode, missing] of Object.entries({
    valid: [], skip: ["matchingWait"], wrong: ["matchingWait"], fork: ["spawnedReviewer"],
    role: ["spawnedReviewer"], assignment: ["codeInAssignment"], omitted: ["codeInSpecialistReply"],
    summary: ["exactParentReply"],
  })) {
    scenario = mode;
    const chat = await client.createConversation(bot.id);
    const run = await client.sendMessage(chat.id, "Verify " + code, randomUUID());
    const report = await client.waitForRun(run.id, undefined, t.signal);
    const checks = await auditHandoff(client, db, report, code);
    assert(Object.values(checks).every(value => typeof value === "boolean"));
    assert.deepEqual(Object.keys(checks).filter(key => !checks[key]), missing, mode);
    if (mode === "valid") {
      const stale = await auditHandoff(client, db, { ...report, attempt: 1 }, code);
      assert.equal(stale.matchingWait, false);
    }
    // Failure diagnostics describe the handoff without copying the private code,
    // assignments, replies or tool arguments.
    const diagnostics = handoffDiagnostics(db, report);
    assert.equal(diagnostics.parentState, report.state, mode);
    assert.equal(diagnostics.specialists.length, 1, mode);
    assert.equal(diagnostics.specialists[0].name, "audit", mode);
    assert.equal(diagnostics.specialists[0].state === "succeeded", checks.specialistSucceeded, mode);
    assert(diagnostics.parentCalls.some(call => ["spawn_agent", "fork_agent"].includes(call.name)), mode);
    assert.equal(diagnostics.specialistModelCalls.length, 1, mode);
    assert(diagnostics.specialistModelCalls[0].calls >= 1, mode);
    const serialized = JSON.stringify(diagnostics);
    assert(!serialized.includes(code), mode);
    assert(!serialized.includes("Repeat"), mode);
  }
});

test("private specialists fork completed history, wait on one slot and return one answer", { timeout: 45_000 }, async t => {
  const seen = [];
  let assignmentGuidance;
  const openings = [];
  const { client, directory } = await nativeProduct(t, body => {
    if (body.messages[0]?.content?.startsWith("Write a brief opening line")) {
      openings.push(JSON.parse(body.messages.at(-1).content).request);
      return answer("Checking the request.");
    }
    const { context, call, results } = modelTurn(body);
    const input = context.current_request;
    assignmentGuidance ??= body.tools?.find(({ function: tool }) => tool.name === "spawn_agent")?.function.description;
    if (input === "Seed") return answer("Previous fact K87");
    if (input.includes("private research") || input.includes("private review")) {
      const fork = input.includes("private review");
      assert.equal(JSON.stringify(body.messages).includes("K87"), fork);
      assert.equal(context.parent_request, fork ? assignment : undefined);
      assert(!body.tools?.some(({ function: tool }) => tool.name === "read_github_tool"));
      assert(!body.tools?.some(({ function: tool }) => ["spawn_agent", "propose_bot_memory", "send_message"].includes(tool.name)));
      seen.push(input);
      return answer(fork ? "Reviewed K87" : "Fact 42");
    }
    switch (results.length) {
      case 0: return call("a", "spawn_agent", { name: "source", task: "Find the number." });
      case 1: return call("b", "fork_agent", { name: "check", role: "review", task: "Check prior fact." });
      case 2: return call("c", "wait_agent", { name: "source" });
      case 3: return call("d", "wait_agent", { name: "check" });
      default:
        assert.match(results[2].content, /Fact 42/);
        assert.match(results[3].content, /Reviewed K87/);
        return answer("Final K87 and 42");
    }
  }, { apiEnv: { HYPERBOT_MAX_ACTIVE_RUNS: "1" }, workerEnv: { HYPERBOT_MODEL: "deepseek-flash" } });
  const bot = await client.createBot("Owner", "Use specialists.");
  const conversation = await client.createConversation(bot.id);
  const send = async input => {
    const run = await client.sendMessage(conversation.id, input, randomUUID());
    return client.waitForRun(run.id, undefined, t.signal);
  };
  await send("Seed");
  const assignment = "Research and check. Ask a researcher for the number and a reviewer to check the prior fact. "
    + "Keep the original history private to the reviewer. Wait for both specialists before answering. "
    + "Combine their findings in one short reply with the exact code from the earlier message and the new number.";
  const final = await send(assignment);
  assert.equal(final.output, "Final K87 and 42", JSON.stringify(final));
  assert.equal(seen.length, 2);
  assert.match(assignmentGuidance, /lack connector access/);
  assert.match(assignmentGuidance, /exact identifiers.*output format/);
  assert(seen.every(input => input.includes("Preserve exact identifiers")));
  assert(seen.some(input => input.endsWith("Check prior fact.")));
  const children = await client.listSubagents(final.id);
  assert.deepEqual(children.map(task => task.state), ["succeeded", "succeeded"]);
  assert.deepEqual(openings, []);
  const trace = await client.runTrajectory(final.id);
  const ids = children.map(task => task.id);
  assert.deepEqual(trace.childRunIds, ids);
  assert.equal(final.childRunId, null);
  const db = new DatabaseSync(join(directory, "state.sqlite"), { readOnly: true });
  try {
    const rows = db.prepare(`SELECT r.id, r.parent_run_id, c.model_call_id, c.status
      FROM subagent_tasks s JOIN runs r ON r.id = s.child_id
      LEFT JOIN tool_calls c ON s.wait_call = c.id AND c.run_id = s.root_id
      WHERE s.root_id = ? ORDER BY s.rowid`).all(final.id);
    assert.deepEqual(rows.map(row => Object.values(row)), ids.map((id, i) => [id, final.id, ["c", "d"][i], "complete"]));
  } finally { db.close(); }
  assert.deepEqual(trace.spans.filter(span => span.category === "wait_agent").map(span => span.childRunId), ids);
  for (const id of ids) {
    assert.equal((await client.getRun(id)).parentRunId, final.id);
    assert.equal((await client.runTrajectory(id)).parentRunId, final.id);
  }
  assert.equal((await client.getRun(children[0].id)).input, "Find the number.");
  assert.equal((await client.listRuns(conversation.id)).length, 2);
  const total = (await client.runUsage(final.id)).totals.calls;
  assert(total >= 7, `Root usage should include all five parent and both specialist calls, got ${total}`);
  const events = await Array.fromAsync(client.events(final.id, 0, t.signal));
  assert(events.some(event => event.state === "waiting_child"));
});

test("session search separates private conversations, Bot identities and exact turn reads", { timeout: 45_000 }, async t => {
  let turn;
  const { client } = await nativeProduct(t, body => {
    const { context: { current_request: input }, call, results } = modelTurn(body);
    if (input.startsWith("Seed")) return answer("Record R78 " + input);
    if (!results.length) return call("search", "search_sessions", { query: "R78" });
    if (results.length === 1) {
      assert.match(results[0].content, /Seed authorized/);
      assert.doesNotMatch(results[0].content, /foreign|current/);
      return call("read", "read_session_turn", { id: turn.id });
    }
    assert.match(results[1].content, /Record R78 Seed authorized/);
    return answer("Found R78");
  });
  const primary = await client.createBot("Main", "Search private sessions.");
  const peer = await client.createBot("Other", "Keep records.");
  const conversation = await client.createConversation(primary.id);
  const send = async (id, input) => client.waitForRun((await client.sendMessage(id, input, randomUUID())).id, undefined, t.signal);
  turn = await send((await client.createConversation(primary.id)).id, "Seed authorized");
  await send((await client.createConversation(peer.id)).id, "Seed foreign");
  await send(conversation.id, "Seed current");
  assert.equal((await send(conversation.id, "Find old record")).output, "Found R78");
});

test("cancelling a waiting parent also stops its specialist", { timeout: 30_000 }, async t => {
  const block = Promise.withResolvers();
  const { client } = await nativeProduct(t, async body => {
    const { context, call, results } = modelTurn(body);
    if (context.current_request.includes("private research")) {
      await block.promise;
      return answer("Late result");
    }
    return results.length ? call("wait", "wait_agent", { name: "child" })
      : call("start", "spawn_agent", { name: "child", task: "Read a report." });
  }, { apiEnv: { HYPERBOT_MAX_ACTIVE_RUNS: "1" } });
  try {
    const bot = await client.createBot("Parent", "Use a specialist.");
    const chat = await client.createConversation(bot.id);
    const run = await client.sendMessage(chat.id, "Research", randomUUID());
    for await (const event of client.events(run.id, 0, t.signal)) if (event.state === "waiting_child") break;
    assert.equal((await client.cancelRun(run.id)).state, "cancelled");
    assert.equal((await client.listSubagents(run.id))[0].state, "cancelled");
  } finally { block.resolve(); }
});

test("a host restart resumes a parked parent once after interrupted child work", { timeout: 40_000 }, async t => {
  const block = Promise.withResolvers();
  const started = Promise.withResolvers();
  let resumed = 0;
  const { client, boot } = await nativeProduct(t, async body => {
    const { context, call, results } = modelTurn(body);
    if (context.current_request.includes("private research")) {
      started.resolve();
      await block.promise;
      return answer("Discard stale work");
    }
    if (!results.length) return call("start", "spawn_agent", { name: "proof", task: "Check a reference" });
    if (results.length === 1) return call("wait", "wait_agent", { name: "proof" });
    assert.match(results[1].content, /interrupted|failed|cancelled/);
    resumed++;
    return answer("Partial report");
  }, { apiEnv: { HYPERBOT_MAX_ACTIVE_RUNS: "1" } });
  try {
    const bot = await client.createBot("Report", "Delegate research.");
    const chat = await client.createConversation(bot.id);
    const run = await client.sendMessage(chat.id, "Verify references", randomUUID());
    await started.promise;
    assert.equal((await client.getRun(run.id)).state, "waiting_child");
    const { client: restarted } = await boot();
    const final = await restarted.waitForRun(run.id, undefined, AbortSignal.timeout(12_000));
    assert.equal(final.output, "Partial report", JSON.stringify(final));
    assert.equal(resumed, 1);
    assert.equal((await restarted.listSubagents(run.id)).length, 1);
  } finally { block.resolve(); }
});

test("specialist controls list, steer and interrupt within one parent", { timeout: 36_000 }, async t => {
  const block = Promise.withResolvers();
  const revised = Promise.withResolvers();
  const { client } = await nativeProduct(t, async body => {
    const { contextTurns, call, results } = modelTurn(body);
    // The most recent user message can now be an update to the specialist.
    if (contextTurns.some(turn => turn.current_request.includes("private research"))) {
      if (contextTurns.some(turn => turn.current_request.includes("Only check public documentation."))) revised.resolve();
      await block.promise;
      return answer("Late finding");
    }
    const name = "sources";
    if (!results.length) return call("a", "spawn_agent", { name, task: "Find the source." });
    if (results.length === 1) return call("b", "list_agents", {});
    if (results.length === 2) {
      assert.match(results[1].content, /sources/);
      return call("c", "send_message", { name, message: "Only check public documentation." });
    }
    if (results.length === 3) {
      assert.doesNotMatch(results[2].content, /error|unavailable|denied/);
      await revised.promise;
      return call("d", "interrupt_agent", { name });
    }
    if (results.length === 4) return call("e", "wait_agent", { name });
    assert.match(results[4].content, /cancelled/);
    return answer("Research stopped");
  }, { apiEnv: { HYPERBOT_MAX_ACTIVE_RUNS: "2" } });
  try {
    const bot = await client.createBot("Analyst", "Delegate research.");
    const chat = await client.createConversation(bot.id);
    const run = await client.sendMessage(chat.id, "Research an item", randomUUID());
    const final = await client.waitForRun(run.id, undefined, AbortSignal.timeout(20_000));
    assert.equal(final.output, "Research stopped", JSON.stringify(final));
    assert.equal((await client.listSubagents(run.id))[0].state, "cancelled");
  } finally { block.resolve(); revised.resolve(); }
});

test("spawn_agent passes only selected current outputs and authorized inputs to a real specialist", { timeout: 60000 }, async t => {
  const { setTimeout: sleep } = await import("node:timers/promises");
  const { postFiles } = await import("../../apps/chat/test/advanced-product-native-fixture.mjs");
  const evidence = randomUUID();
  let foreign, selected, child;
  const { client } = await nativeProduct(t, body => {
    const { context, call, results } = modelTurn(body);
    if (context.current_request.startsWith("You are the private")) {
      assert.deepEqual(context.input_artifacts.map(item => item.id).sort(), [...selected].sort());
      if (!results.length) return call("read", "read_artifact", { artifact_id: selected[0] });
      assert(results[0].content.includes(evidence));
      return answer("Verified");
    }
    const start = (id, task, files) => call(id, "spawn_agent", { name: "audit", task, artifact_ids: files });
    if (!results.length) return call("save", "save_text_artifact", { name: "report.md", text: evidence, format: "markdown" });
    selected = [results[0].content.match(/Artifact ID: ([a-f0-9-]{36})/)[1], context.input_artifacts[0].id];
    if (results.length === 1) return start("empty", " ", selected);
    if (results.length === 2) {
      assert.match(results[1].content, /specialist assignment/);
      return start("foreign", "Read.", [...selected, foreign]);
    }
    if (results.length === 3) {
      assert.match(results[2].content, /authorized inputs/);
      return start("ok", "Read.", selected);
    }
    child = JSON.parse(results[3].content).id;
    if (results.length === 4) return call("wait", "wait_agent", { name: "audit" });
    assert.match(results[4].content, /Verified/);
    return answer("Done");
  });
  const bot = await client.createBot("Coordinator", "Review documents.", { enabledTools: ["save_text_artifact"] });
  foreign = (await client.uploadArtifact("unrelated.txt", new Blob(["private"]), randomUUID())).id;
  const { run } = await postFiles(client, bot, "Check the report", [{ name: "input.txt", bytes: "source" }]);
  let action;
  while (!(action = (await client.listActions(run.id))[0])) await sleep(50, undefined, { signal: t.signal });
  await client.resolveAction(action.id, { decision: "approve" });
  assert.equal((await client.waitForRun(run.id, undefined, t.signal)).output, "Done");
  assert.equal((await client.getRun(child)).output, "Verified");
  assert.deepEqual((await client.listSubagents(run.id)).map(item => item.id), [child]);
});
