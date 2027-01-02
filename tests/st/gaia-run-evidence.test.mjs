import { randomUUID } from "node:crypto";
import { startFakeModel, modelReply } from "../support/openai.mjs";
import { officialNoComputer, officialProfile } from "../support/profiles.mjs";
import { launchStack, testDirectory } from "../support/process.mjs";
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { awaitOfficialRun, collectAgentTail, collectBatchErrors, collectToolEvidence, searchUnavailable, collectWindowEvidence, evidenceOutcomes, failedRunEvidence, lastAgentCall, unknownAgentReasons, lockOfficialAttempt, officialAttemptDirectory, pendingOfficialCases } from "../support/gaia-run-evidence.mjs";

test("the official no-computer profile keeps web and isolated analysis tools without host shell or Bot creation", { timeout: 40_000 }, async t => {
  const directory = await testDirectory(t, "gaia-profile-");
  const { profile, hostEnv } = await officialProfile(directory, officialNoComputer, false);
  const model = await startFakeModel(t, (body, response) =>
    modelReply(response, body, { role: "assistant", content: "42" }, { id: randomUUID(), model: "fixture" }));
  const { client } = await launchStack(t, { database: ":memory:", profile, model: { name: "fixture", url: model.url },
    env: { server: { DEEPSEEK_API_KEY: "fixture", ...hostEnv } } });
  const enabledTools = ["web_search", "fetch_webpage", "sandbox_python", "sandbox_bash", "sandbox_python_file"];
  const bot = await client.createBot("Analyst", "Return the result.", { enabledTools });
  const chat = await client.createConversation(bot.id);
  const run = await client.sendMessage(chat.id, "Calculate six times seven.", randomUUID());
  assert.equal((await client.waitForRun(run.id, undefined, t.signal)).output, "42");
  const request = model.requests.find(body => body.stream);
  assert.equal(model.requests.filter(body => body.stream).length, 1);
  assert.match(JSON.stringify(request.messages), /A short answer still needs verification.*Keep private data.*self-contained tasks/);
  const tools = new Map(request.tools.map(({ function: fn }) => [fn.name, fn.description]));
  // A new application default must not silently change a tracked evaluation.
  assert.deepEqual(new Set(tools.keys()), new Set([
    ...enabledTools, "read_artifact", "read_tool_result", "download_public_file",
    "search_session_history", "search_sessions", "read_session_turn",
    "spawn_agent", "fork_agent", "list_agents", "wait_agent", "send_message", "interrupt_agent",
  ]));
  for (const name of enabledTools.slice(2)) assert.match(tools.get(name), /Networking is unavailable/);
  assert.match(tools.get("read_artifact"), /next_offset.*same file and member/);
  assert.match(tools.get("sandbox_python"), /workspace=task on each call/);
  const desktop = await officialProfile(directory, "examples/gaia-validation-tools.mjs", true);
  assert.deepEqual(desktop.hostEnv, {});
  assert.ok(!desktop.disabled.includes("desktop-cua"));
});

test("window evidence isolates agent input peaks, switch events and exact repeat calls", t => {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  db.exec(`
    CREATE TABLE agent_model_calls (run_id, purpose, denied, usage);
    CREATE TABLE agent_events (run_id, type);
    CREATE TABLE tool_calls (run_id, status, name, parameters);
    INSERT INTO agent_model_calls VALUES
      ('a','agent',0,'{"input_tokens":20}'), ('a','agent',0,'{"input_tokens":90}'),
      ('a','agent',0,NULL), ('a','agent',1,'{"input_tokens":800}'),
      ('a','context_compaction',0,'{"input_tokens":540}'), ('b','agent',0,'{"input_tokens":1000}');
    INSERT INTO agent_events VALUES ('a','window.switched'), ('a','other'), ('b','window.switched');
    INSERT INTO tool_calls VALUES ('a','complete','read','private'), ('a','complete','read','private'),
      ('a','complete','write','private'), ('a','complete','read','other'), ('a','failed','read','private'),
      ('b','complete','read','private');
  `);
  assert.deepEqual({ ...collectWindowEvidence(db, "a") }, {
    agentRequests: 3, measuredRequests: 2, peakInputTokens: 90, windowSwitches: 1, repeatedToolCalls: 1,
  });
  assert.equal(collectWindowEvidence(db, "b").repeatedToolCalls, 0);
});

test("failure evidence only reports allowlisted stages and the last event from this run", t => {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  db.exec(`
    CREATE TABLE events (id, run_id, state, payload);
    CREATE TABLE agent_events (run_id, type);
    INSERT INTO events VALUES (1,'a','failed','{"failureStage":"private"}'),
      (2,'b','failed','{"failureStage":"tool","detail":"private"}'), (3,'b','running','{}');
    INSERT INTO agent_events VALUES ('b','tool.intent'), ('b','tool.completed'), ('a','private');
  `);
  assert.deepEqual(failedRunEvidence(db, "a"), { lastAgentEvent: "unknown", failureStage: null });
  assert.deepEqual(failedRunEvidence(db, "b"), { lastAgentEvent: "tool.completed", failureStage: "tool" });
  assert.deepEqual(failedRunEvidence(db, "c"), { lastAgentEvent: "none", failureStage: null });
});

test("failed-run evidence follows the last main call, excluding helpers and unrelated runs", t => {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  db.exec("CREATE TABLE agent_model_calls (run_id, purpose, denied, usage)");
  const add = db.prepare("INSERT INTO agent_model_calls VALUES (?, ?, ?, ?)");
  assert.equal(lastAgentCall(db, "a"), "no_call");
  for (const [usage, expected] of [[null, "unreported"], [{ status: "unknown", reason: "private" }, "unknown"],
    [{ status: "unknown", reason: "model_http_429" }, "model_http_429"], [{ status: "known" }, "measured"],
    [{ status: "known", reason: "empty_response" }, "empty_response"],
    [{ status: "known", reason: "empty_response private" }, "measured"]]) {
    add.run("a", "agent", 0, JSON.stringify(usage));
    add.run("a", "memory_capture", 1, null);
    add.run("b", "agent", 1, null);
    assert.equal(lastAgentCall(db, "a"), expected);
  }
  for (const reason of ["output_truncated", "model_provider_524", "model_api_error", "model_context_overflow"]) {
    add.run("a", "agent", 0, JSON.stringify({ status: reason === "output_truncated" ? "known" : "unknown", reason }));
    assert.equal(lastAgentCall(db, "a"), reason);
  }
  add.run("a", "agent", 0, JSON.stringify({ status: "unknown", reason: "model_provider_524 private" }));
  assert.equal(lastAgentCall(db, "a"), "unknown");
  assert.equal(lastAgentCall(db, "b"), "denied");
  add.run("a", "helper", 0, JSON.stringify({ status: "unknown", reason: "model_timeout" }));
  add.run("a", "agent", 1, JSON.stringify({ status: "unknown", reason: "model_timeout" }));
  add.run("a", "agent", 0, JSON.stringify({ status: "known" }));
  assert.equal(lastAgentCall(db, "a"), "measured");
  assert.deepEqual(unknownAgentReasons(db, "a"), [
    "unknown", "model_http_429", "model_provider_524", "model_api_error", "model_context_overflow", "unknown",
  ]);
  assert.deepEqual(unknownAgentReasons(db, "b"), []);
});

test("GAIA first-pass receipts survive a restart and retries have a separate destination", async t => {
  const root = await testDirectory(t, "gaia-attempt-");
  const first = officialAttemptDirectory(root);
  const retry = officialAttemptDirectory(root, "2");
  assert.equal(first, root);
  assert.equal(retry, join(root, "attempts", "2"));
  assert.throws(() => officialAttemptDirectory(root, "../other"), /positive integer/);

  const cases = [{ id: "existing" }, { id: "unstarted" }];
  const unlockFirst = await lockOfficialAttempt(first);
  await assert.rejects(lockOfficialAttempt(first), /already running/);
  await writeFile(join(first, "outcomes", "existing.json"), "{}");
  await assert.rejects(pendingOfficialCases(cases, first, false), /already has case receipts/);
  assert.deepEqual(await pendingOfficialCases(cases, first, true), [cases[1]]);
  await unlockFirst();
  await (await lockOfficialAttempt(first))();
  await (await lockOfficialAttempt(retry))();
  assert.deepEqual(await pendingOfficialCases(cases, retry, false), cases);
});

test("the case clock aborts a pending SDK poll and reports the run deadline", async () => {
  const abort = new AbortController();
  const client = {
    getRun(_id, signal) {
      assert.equal(signal, abort.signal);
      return new Promise((resolve, reject) => {
        signal.addEventListener("abort", () => reject(signal.reason), { once: true });
        abort.abort(new DOMException("Deadline reached", "TimeoutError"));
      });
    },
  };
  await assert.rejects(awaitOfficialRun(client, "run", abort.signal), /run_deadline/);
  await assert.rejects(awaitOfficialRun(client, "run", AbortSignal.abort()), /run_cancelled/);
  await assert.rejects(awaitOfficialRun({ getRun: async (_id, signal) => {
    assert.equal(signal, undefined);
    return { state: "waiting_user" };
  } }, "run"), /waiting_user/);
});

test("the desktop evaluator waits for capacity and approves staging only the authorized task artifact", async () => {
  const states = ["waiting_computer", "waiting_user", "succeeded"];
  const action = { id: "action", runId: "run", kind: "approval", status: "pending", toolName: "computer_stage_artifact",
    inputArtifact: { id: "attachment" }, parameters: { artifact_id: "attachment" } };
  const approvals = [];
  const client = {
    getRun: async () => ({ state: states.shift() }),
    listActions: async () => [action],
    resolveAction: async (...args) => approvals.push(args),
  };
  assert.equal((await awaitOfficialRun(client, "run", undefined, { computer: true })).state, "succeeded");
  assert.deepEqual(approvals, [["action", { decision: "approve" }]]);
  for (const change of [{ runId: "other" }, { inputArtifact: undefined }, { toolName: "computer_export_file" }]) {
    const other = { ...client, getRun: async () => ({ state: "waiting_user" }), listActions: async () => [{ ...action, ...change }] };
    await assert.rejects(awaitOfficialRun(other, "run", undefined, { computer: true }), /waiting_user/);
  }
  assert.equal(approvals.length, 1);
});

test("search counts partition completed calls across DSH text and structured replies without retaining sources", async () => {
  const { searchTool } = await import("../../packages/web-search/dist/search-tool.js");
  const fixture = { id: "local", async search(query) {
    return { status: "ok", sources: query === "empty" ? [] : [
      { url: "https://private.example.org/", title: "private", snippet: query, date: "" },
    ] };
  } };
  const rows = [];
  for (const native of [true, false]) {
    const tool = searchTool(fixture, Infinity, native);
    for (const query of ["private", "private", "updated", "empty"]) {
      const { content } = await tool.execute([query], AbortSignal.timeout(1000));
      rows.push({ name: "web_search", status: "complete", content });
    }
    const first = rows.at(-4);
    rows.push({ ...first, content: native
      ? "Partial web search. Unavailable query positions (1-based): 2.\n\n" + first.content
      : JSON.stringify({ ...JSON.parse(first.content), unavailableQueries: [2] }) });
  }
  rows.push({ ...rows[4], content: rows[4].content.replace("External web", "HTTP 402. Search unavailable.\n\nExternal web") });
  for (const status of ["unavailable", "missing_credentials", "retrieval_budget_exhausted", "private"]) {
    rows.push({ name: "web_search", status: "complete", content: JSON.stringify({ status }) });
  }
  rows.push({ ...rows[0], status: "failed" }, { ...rows[0], content: "private" },
    { ...rows[0], content: rows[0].content.slice(0, 60) }, { ...rows[0], content: null });
  const result = evidenceOutcomes({ state: "failed" }, rows);
  assert.deepEqual(result.searchOutcomes, { distinct: 4, repeated: 2, partial: 3, empty: 2,
    unavailable: 1, missing_credentials: 1, budget_exhausted: 1, unknown: 4 });
  assert.equal(result.toolFailures.failed, 1);
  assert.equal(evidenceOutcomes({ state: "failed" }, [rows[0]]).searchOutcomes.distinct, 1);
  assert.doesNotMatch(JSON.stringify(result), /private|updated|example\.org/);
});

test("sandbox receipts distinguish dispatch from script success without exposing inputs or stderr", t => {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  db.exec("CREATE TABLE tool_calls (run_id, name, status, content, parameters, id)");
  const add = db.prepare("INSERT INTO tool_calls VALUES (?, ?, ?, ?, 'private script', NULL)");
  const receipt = (exitCode, stderr, inputs = ["1-private.csv"]) =>
    JSON.stringify({ status: "completed", exitCode, inputs, stderr, stdout: "private output" });
  const path = "FileNotFoundError: [Errno 2] No such file or directory: 'inputs/private.csv'";
  const missing = "ModuleNotFoundError: No module named ";
  for (const content of [receipt(0, path), receipt(1, path, []), receipt(1, path), receipt(1, missing + "'PIL'"),
    receipt(1, missing + "'openpyxl'"), receipt(1, missing + "'private'"), receipt(1, "private error"),
    receipt(1, "FileNotFoundError: /tmp/private"), receipt("0", ""), "private text",
    '{"status":"timed_out"}', '{"status":"package_install_failed"}', '{"status":"__proto__"}',
    '{"status":"input_unavailable_or_too_large"}']) add.run("run", "sandbox_python", "complete", content);
  add.run("run", "sandbox_python_file", "complete", "Artifact ID: private\n" + receipt(0, ""));
  add.run("run", "sandbox_bash", "complete", receipt(1, "cat: inputs/private.csv: No such file or directory"));
  add.run("run", "sandbox_python", "denied", receipt(0, ""));
  add.run("other", "sandbox_python", "complete", receipt(0, ""));
  add.run("run", "local_bash", "complete", receipt(0, ""));
  const result = collectToolEvidence(db, { runId: "run", state: "failed" });
  assert.deepEqual(result.evidence.sandboxOutcomes, { ok: 2, unstaged: 1, input_path: 2, image_import: 1,
    sheet_import: 1, other_import: 1, nonzero: 2, timed_out: 1, install_failed: 1, tool_error: 1, unknown: 3 });
  assert.equal(result.evidence.toolFailures.denied, 1);
  assert.doesNotMatch(JSON.stringify(result), /private|__proto__|stderr|PIL/);
});

test("recovery evidence matches exact pages and keeps the last completed sandbox outcome", () => {
  const page = (offset, next_offset, extra = {}) => ({ name: "read_artifact", status: "complete",
    parameters: JSON.stringify({ artifact_id: "private", member: "private", offset, ...extra }),
    content: JSON.stringify({ text: "private", next_offset }) });
  const script = exitCode => ({ name: "sandbox_python", status: "complete",
    content: JSON.stringify({ status: "completed", exitCode, stderr: "private" }) });
  const first = page(0, 100);
  const receipts = [first, first, page(100, null, { member: "other" }), page(100, null, { artifact_id: "other" }),
    page(100, null, { find: "private" }), page(100, "private"), script(1)];
  receipts[5].content = '{"status":"not_found"}';
  const evidence = evidenceOutcomes({}, receipts);
  assert.equal(evidence.unfollowedAttachmentOffsets, 1);
  assert.equal(evidence.lastSandboxOutcome, "nonzero");
  assert.doesNotMatch(JSON.stringify(evidence), /private/);
  const complete = evidenceOutcomes({}, [page(100, 200), ...receipts, page(200, null), script(0),
    { ...script(1), status: "denied" }]);
  assert.equal(complete.unfollowedAttachmentOffsets, 0);
  assert.equal(complete.lastSandboxOutcome, "ok");
  assert.equal(evidenceOutcomes({}, [{ ...first, parameters: "" }]).unfollowedAttachmentOffsets, null);
});

test("evidence distinguishes repeated research, provider failures and Chat delivery without storing tool content", () => {
  const reply = (name, data) => ({ name, status: "complete", content: JSON.stringify(data) });
  const result = evidenceOutcomes({ state: "succeeded", browserVerified: false }, [
    reply("web_search", { status: "ok", research: { newSources: 2 }, source: "private" }),
    reply("fetch_webpage", { status: "ok", reused: true }),
    reply("web_search", { status: "empty" }),
    reply("fetch_webpage", { status: "unavailable" }),
    reply("fetch_webpage", { status: "retrieval_budget_exhausted" }),
    { status: "unknown", name: "write_file", content: "private receipt" },
  ]);
  assert.deepEqual(result, {
    sandboxOutcomes: { ok: 0, unstaged: 0, input_path: 0, image_import: 0, sheet_import: 0,
      other_import: 0, nonzero: 0, timed_out: 0, install_failed: 0, tool_error: 0, unknown: 0 },
    searchOutcomes: { distinct: 0, repeated: 0, partial: 0, empty: 1, unavailable: 0,
      missing_credentials: 0, budget_exhausted: 0, unknown: 1 },
    research: { new: 2, repeated: 1, empty: 1, unavailable: 1, budgetExhausted: 1 },
    pageEvidence: { fresh: 0, repeated: 0, empty: 0, unknown: 1 },
    pageFailures: { cached: 0, timeout: 0, transport_error: 0, http_status: 0, invalid_source: 0,
      parse_failed: 0, unsupported: 0, other: 1 },
    pageExtracts: { inline: 0, inline_clipped: 0, batch: 0, batch_clipped: 0,
      extended: 0, extended_clipped: 0, cached: 1, unknown: 0 },
    pageRetries: null,
    attachmentReads: { distinct: 0, repeated: 0, unclassified: 0 },
    unfollowedAttachmentOffsets: 0, lastSandboxOutcome: null,
    webReads: { fetch_webpage: { ok: 1, unavailable: 1, retrieval_budget_exhausted: 1 } },
    toolFailures: { failed: 0, denied: 0, unknown: 1 },
    delivery: "unverified",
  });
});

test("web read outcomes classify provider responses without treating transport success as evidence", () => {
  const reads = [
    { name: "web_fetch", content: "Fetched https://example.org/a (HTTP 200)\n\nVerifying your browser" },
    { name: "web_fetch", content: "Fetched https://example.org/a (HTTP 403)\n\nAccess denied" },
    { name: "web_fetch", content: '{"status":"unavailable"}' },
    { name: "computer_fetch_url", content: '{"status":"passage_not_found"}' },
    { name: "computer_fetch_url", content: '{"status":"sensitive page text"}' },
    { name: "computer_fetch_url", status: "failed" },
  ].map(r => ({ status: "complete", ...r }));
  const { webReads } = evidenceOutcomes({ state: "failed" }, reads);
  assert.deepEqual(webReads, {
    web_fetch: { http_2xx: 1, http_non_2xx: 1, unavailable: 1 },
    computer_fetch_url: { passage_not_found: 1, unclassified: 1, tool_incomplete: 1 },
  });
});

test("batch retrieval telemetry counts each source and preserves individual failures", () => {
  const pages = [{ status: "ok", reused: true }, { status: "ok" }, { status: "unavailable" }];
  const receipt = { name: "fetch_webpage", status: "complete", content: "Artifact ID: generated\n" + JSON.stringify({ pages }) };
  const result = evidenceOutcomes({ state: "succeeded", browserVerified: true }, [receipt]);
  assert.deepEqual(result.webReads.fetch_webpage, { ok: 2, unavailable: 1 });
  assert.deepEqual(result.research, { new: 1, repeated: 1, empty: 0, unavailable: 1, budgetExhausted: 0 });
});

test("GAIA counts evidence per successful page even when different URLs return the same records", () => {
  const page = evidence => ({ status: "ok", evidence, reused: false, requestedUrl: "https://private.example" });
  const reply = content => ({ name: "fetch_webpage", status: "complete", content });
  const pages = [page({ observed: 3, new: 0 }), page({ observed: 0, new: 0 }), { status: "unavailable" }];
  const result = evidenceOutcomes({}, [
    reply(JSON.stringify(page({ observed: 4, new: 3 }))),
    reply("Artifact ID: private-id\n" + JSON.stringify({ pages })),
    reply("Artifact ID: private-id\n{"),
    ...[null, { observed: 1, new: true }, { observed: 1, new: 2 }, { observed: 2, new: -1 }]
      .map(value => reply(JSON.stringify(page(value)))),
  ]);
  assert.deepEqual(result.research, { new: 1, repeated: 1, empty: 1, unavailable: 1, budgetExhausted: 0 });
  assert.deepEqual(result.webReads.fetch_webpage, { ok: 7, unavailable: 1, unclassified: 1 });
  assert.deepEqual(result.pageEvidence, { fresh: 1, repeated: 1, empty: 1, unknown: 4 });
  assert.doesNotMatch(JSON.stringify(result), /private|requestedUrl/);
});

test("page diagnostics separate cached failures from interrupted reads and count explicit retries once", () => {
  const receipt = content => ({ name: "fetch_webpage", status: "complete", content });
  const failed = { status: "unavailable", reused: false, requestedUrl: "private-url", retryable: false };
  const fresh = { status: "ok", evidence: { observed: 1, new: 1 }, retried: true, reused: false };
  const pages = [
    { ...failed, reason: "transport_error", retryable: true },
    { ...failed, reason: "timeout", retryable: true },
    { ...failed, reason: "timeout", reused: true },
    { ...failed, reason: "invalid_source" },
    { ...failed, reason: "http_status", httpStatus: 429, retried: true },
    { ...failed, reason: "unsupported_encoding" },
    { ...failed, reason: "private-message" },
    { ...failed, reason: "__proto__" },
    fresh, { ...fresh, reused: true }, { ...fresh, evidence: { observed: 1, new: 0 } },
  ];
  const result = evidenceOutcomes({}, [
    receipt(JSON.stringify({ ...failed, reason: "timeout", retryable: true })),
    receipt("Artifact ID: private-id\n" + JSON.stringify({ pages })),
  ]);
  assert.deepEqual(result.pageFailures, { cached: 1, timeout: 2, transport_error: 1, http_status: 1,
    invalid_source: 1, parse_failed: 0, unsupported: 1, other: 2 });
  assert.deepEqual(result.pageRetries, { fresh: 1, other: 1, failed: 1 });
  assert.doesNotMatch(JSON.stringify(result), /private|__proto__|429/);
});

test("official evaluation resolves granted file approvals for the same run and records the receipt", async () => {
  for (const tool of ["sandbox_python_file", "computer_export_file"]) {
    const approvals = [];
    let approved = false;
    const client = {
      getRun: async () => ({ state: approved ? "succeeded" : "waiting_user" }),
      listActions: async () => [{ id: "action", runId: "run", kind: "approval", status: "pending", toolName: tool }],
      resolveAction: async () => { approved = true; },
    };
    assert.equal((await awaitOfficialRun(client, "run", undefined, { computer: true, fileGrants: [tool],
      onApproval: a => approvals.push(a) })).state, "succeeded");
    assert.deepEqual(approvals, [{ id: "action", tool }]);
  }
});

test("GAIA distinguishes clipped extracts from later batch reads without retaining sources", t => {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  db.exec("CREATE TABLE tool_calls (run_id, name, status, content, parameters, id)");
  const insert = db.prepare("INSERT INTO tool_calls VALUES (?, 'fetch_webpage', 'complete', ?, ?, NULL)");
  const url = "https://private.example/a?q=private";
  const inline = (run, url, truncated, reused = false) => insert.run(run,
    JSON.stringify({ status: "ok", reused, untrustedPage: { url: "private redirect", truncated } }), JSON.stringify({ url }));
  const page = (requestedUrl, truncated) => ({ requestedUrl, status: "ok", reused: false, truncated });
  const batch = (...pages) => insert.run("run", "Artifact ID: private\n" + JSON.stringify({ pages }),
    JSON.stringify({ urls: pages.map(p => p.requestedUrl) }));
  inline("other", url + "2", true);
  inline("run", url + "#notice", true);
  inline("run", url, true, true);
  inline("run", url + "3", false);
  inline("run", url + "4", true);
  inline("run", url + "5", "true");
  batch(page(url + "2", false), page(url + "3", true), page(url, false), page(url + "4", true),
    { ...page(url, false), reused: true }, { requestedUrl: url, status: "unavailable" });
  batch(page(url, false));
  const result = collectToolEvidence(db, { runId: "run" });
  assert.deepEqual(result.evidence.pageExtracts, { inline: 1, inline_clipped: 2, batch: 2, batch_clipped: 1,
    extended: 1, extended_clipped: 1, cached: 2, unknown: 1 });
  assert.doesNotMatch(JSON.stringify(result), /private|redirect|notice|requestedUrl/);
});

test("GAIA counts completed attachment locations per run without exporting request data", t => {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  db.exec("CREATE TABLE tool_calls (run_id, name, status, content, parameters, id)");
  const add = db.prepare("INSERT INTO tool_calls VALUES (?, 'read_artifact', ?, 'private content', ?, NULL)");
  const first = { artifact_id: "private id" };
  const member = { ...first, member: "private file" };
  for (const input of [first, { ...first, offset: 0 }, { ...first, offset: 1000 }, member,
    { ...member, member: "private second" }, { artifact_id: "private second" }, member,
    {}, { ...first, offset: -1 }, { ...first, offset: null }, { ...first, member: 2 }]) {
    add.run("case", "complete", JSON.stringify(input));
  }
  add.run("case", "complete", "{");
  add.run("case", "denied", JSON.stringify(first));
  add.run("case", "failed", JSON.stringify(first));
  add.run("other", "complete", JSON.stringify(first));
  const data = collectToolEvidence(db, { runId: "case", state: "failed" });
  assert.equal(data.tools.length, 14);
  assert.deepEqual(data.evidence.attachmentReads, { distinct: 5, repeated: 2, unclassified: 5 });
  assert.deepEqual(data.evidence.toolFailures, { failed: 1, denied: 1, unknown: 0 });
  assert.doesNotMatch(JSON.stringify(data), /private|1000|parameters|artifact_id/);
  const other = collectToolEvidence(db, { runId: "other" });
  assert.deepEqual(other.evidence.attachmentReads, { distinct: 1, repeated: 0, unclassified: 0 });
});

test("unreadable batches count each source without a saved artifact", () => {
  const failed = { status: "unavailable", reason: "timeout", retryable: true, reused: false, requestedUrl: "https://private.invalid" };
  const pages = [failed, { status: "invalid_url" }, { status: "retrieval_budget_exhausted" }];
  const row = value => ({ name: "fetch_webpage", status: "complete", content: JSON.stringify(value) });
  const input = row({ pages, noNewEvidence: true });
  const result = evidenceOutcomes({}, [input]);
  assert.deepEqual(result.webReads.fetch_webpage, { unavailable: 1, invalid_url: 1, retrieval_budget_exhausted: 1 });
  assert.equal(result.pageFailures.timeout, 1);
  assert.equal(result.research.unavailable, 2);
  assert.equal(result.research.budgetExhausted, 1);
  assert(!JSON.stringify(result).includes("private.invalid"));
  for (const invalid of [[], Array(17).fill(failed), [null], [failed, { status: "ok" }], [failed, { status: "unknown" }]]) {
    assert.deepEqual(evidenceOutcomes({}, [row({ pages: invalid, noNewEvidence: true })]).webReads.fetch_webpage, { unclassified: 1 });
  }
  assert.deepEqual(evidenceOutcomes({}, [row({ pages, noNewEvidence: 1 })]).webReads.fetch_webpage, { unclassified: 1 });
});

test("sandbox errors survive tool pauses and trigger a targeted recovery reminder", { timeout: 40_000 }, async t => {
  const directory = await testDirectory(t, "sandbox-recovery-");
  const { profile, hostEnv } = await officialProfile(directory, officialNoComputer, false);
  const model = await startFakeModel(t, (body, response) => {
    const count = body.messages.filter(m => m.role === "tool").length;
    // Unavailable inputs fail at staging, before Docker starts.
    const args = { code: "pass", artifact_ids: [randomUUID()] };
    const message = body.stream && count < 2 ? { role: "assistant", content: null, tool_calls: [{
      id: "script-" + count, type: "function", function: { name: "sandbox_python", arguments: JSON.stringify(args) },
    }] } : { role: "assistant", content: "Missing input." };
    modelReply(response, body, message, { id: randomUUID(), model: "fixture" });
  });
  const { client } = await launchStack(t, { database: ":memory:", profile, model: { name: "fixture", url: model.url },
    env: { server: { DEEPSEEK_API_KEY: "fixture", ...hostEnv } } });
  const bot = await client.createBot("Analyst", "Check the files.", { enabledTools: ["sandbox_python"] });
  const chat = await client.createConversation(bot.id);
  const run = await client.sendMessage(chat.id, "Check both inputs.", randomUUID());
  assert.equal((await client.waitForRun(run.id, undefined, t.signal)).output, "Missing input.");
  const calls = model.requests.filter(body => body.stream);
  assert.equal(calls.length, 3);
  const reminders = i => calls[i].messages.filter(m => m.role === "user" && m.content.includes("Check the sandbox status"));
  assert.equal(reminders(1).length, 0);
  assert.equal(reminders(2).length, 1);
  for (const message of calls[2].messages.filter(m => m.role === "tool")) {
    assert.equal(JSON.parse(message.content).status, "input_unavailable_or_too_large");
  }
});

test("unreadable batches across different URLs trigger the Worker source reminder", { timeout: 40_000 }, async t => {
  const directory = await testDirectory(t, "unreadable-batches-");
  const { profile, hostEnv } = await officialProfile(directory, officialNoComputer, false);
  const model = await startFakeModel(t, (body, response) => {
    const count = body.messages.filter(m => m.role === "tool").length;
    // Unsupported ports fail the native reader's URL policy before any network request.
    const urls = ["https://example.invalid:8443/" + count, "invalid-" + count];
    const message = body.stream && count < 2 ? { role: "assistant", content: null, tool_calls: [{
      id: "batch-" + count, type: "function", function: { name: "fetch_webpage", arguments: JSON.stringify({ urls }) },
    }] } : { role: "assistant", content: "Unavailable." };
    modelReply(response, body, message, { id: randomUUID(), model: "fixture" });
  });
  const database = join(directory, "evidence.sqlite");
  const { client } = await launchStack(t, { database, profile, model: { name: "fixture", url: model.url },
    env: { server: { DEEPSEEK_API_KEY: "fixture", ...hostEnv } } });
  const bot = await client.createBot("Reader", "Check the sources.", { enabledTools: ["fetch_webpage"] });
  const chat = await client.createConversation(bot.id);
  const run = await client.sendMessage(chat.id, "Check both sets of sources.", randomUUID());
  assert.equal((await client.waitForRun(run.id, undefined, t.signal)).output, "Unavailable.");
  const calls = model.requests.filter(body => body.stream);
  assert.equal(calls.length, 3);
  const reminders = i => calls[i].messages.filter(m => m.role === "user" && m.content.includes("Hyperbot read progress:"));
  for (const message of calls[2].messages.filter(m => m.role === "tool")) {
    const receipt = JSON.parse(message.content);
    assert.equal(receipt.noNewEvidence, true);
    assert.deepEqual(receipt.pages.map(p => p.status), ["unavailable", "invalid_url"]);
  }
  assert.equal(reminders(1).length, 0);
  assert.equal(reminders(2).length, 1);
  const db = new DatabaseSync(database, { readOnly: true });
  t.after(() => db.close());
  const { evidence } = collectToolEvidence(db, { runId: run.id, state: "succeeded" });
  assert.deepEqual(evidence.webReads.fetch_webpage, { unavailable: 2, invalid_url: 2 });
  assert.equal(evidence.pageFailures.invalid_source, 2);
});

test("empty model turns preserve native recovery, measured usage and missing usage", { timeout: 40_000 }, async t => {
  const directory = await testDirectory(t, "gaia-empty-");
  const { profile, hostEnv } = await officialProfile(directory, officialNoComputer, false);
  let stream = 0;
  const model = await startFakeModel(t, (body, response) => {
    if (body.stream) stream++;
    const content = !body.stream || stream === 4 ? "Ready" : " ";
    const usage = stream <= 4 ? { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 } : undefined;
    modelReply(response, body, { role: "assistant", content }, { id: randomUUID(), model: "fixture", usage });
  });
  const database = join(directory, "evidence.sqlite");
  const { client } = await launchStack(t, { database, profile, model: { name: "fixture", url: model.url },
    env: { server: { DEEPSEEK_API_KEY: "fixture", ...hostEnv } } });
  const db = new DatabaseSync(database, { readOnly: true });
  t.after(() => db.close());
  for (const [calls, state, reason] of [[2, "failed", "empty_response"], [4, "succeeded", "measured"],
    [6, "failed", "missing_usage"]]) {
    const bot = await client.createBot("Analyst", "Return the result.");
    const chat = await client.createConversation(bot.id);
    const run = await client.sendMessage(chat.id, "Report readiness.", randomUUID());
    const final = await client.waitForRun(run.id, undefined, t.signal);
    assert.equal(stream, calls);
    assert.equal(final.state, state);
    if (state === "succeeded") assert.equal(final.output, "Ready");
    assert.equal(lastAgentCall(db, run.id), reason);
    const usage = (await client.runUsage(run.id)).buckets.find(bucket => bucket.key === "agent");
    assert.equal(usage.measuredCalls, calls === 6 ? 0 : 2);
    assert.equal(usage.unknownCalls, calls === 6 ? 2 : 0);
  }
});

test("invalid mixed batches run no tool, retry once with fresh admission and retain only safe reasons", { timeout: 45_000 }, async t => {
  const directory = await testDirectory(t, "gaia-batch-");
  const { profile, hostEnv } = await officialProfile(directory, officialNoComputer, false);
  let remaining;
  const model = await startFakeModel(t, (body, response) => {
    const message = body.stream && remaining-- > 0 ? { role: "assistant", content: null, tool_calls: [
      { type: "function", id: randomUUID(), function: { name: "read_artifact", arguments: JSON.stringify({ artifact_id: randomUUID() }) } },
      { type: "function", id: randomUUID(), function: { name: "sandbox_python", arguments: '{"code":"private-sentinel"' } },
    ] } : { role: "assistant", content: "done" };
    modelReply(response, body, message, { id: randomUUID(), model: "fixture",
      usage: { prompt_tokens: 50, completion_tokens: 20, total_tokens: 70 } });
  });
  const database = join(directory, "state.sqlite");
  const { client } = await launchStack(t, { database, profile, model: { name: "fixture", url: model.url },
    env: { server: { DEEPSEEK_API_KEY: "fixture", ...hostEnv } } });
  const db = new DatabaseSync(database, { readOnly: true });
  t.after(() => db.close());
  for (const failures of [1, 2]) {
    remaining = failures;
    const start = model.requests.length;
    const bot = await client.createBot("Analyst", "Check files.", { enabledTools: ["sandbox_python"] });
    const chat = await client.createConversation(bot.id);
    const run = await client.sendMessage(chat.id, "Check the file.", randomUUID());
    const final = await client.waitForRun(run.id, undefined, t.signal);
    assert.equal(final.state, failures === 1 ? "succeeded" : "failed");
    const streams = model.requests.slice(start).filter(body => body.stream);
    assert.equal(streams.length, 2);
    assert.match(JSON.stringify(streams[1].messages), /None of that batch ran/);
    assert.doesNotMatch(JSON.stringify(streams[1].messages), /private-sentinel/);
    assert.equal(collectWindowEvidence(db, run.id).agentRequests, 2);
    assert.deepEqual(collectToolEvidence(db, { runId: run.id }).tools, []);
    assert.equal(collectBatchErrors(db, run.id).tool_arguments_invalid, failures);
    assert.equal(lastAgentCall(db, run.id), failures === 1 ? "measured" : "tool_arguments_invalid");
  }
});

test("input coverage joins overlapping Unicode pages by uploaded member and excludes search and generated files", t => {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  db.exec(`CREATE TABLE run_artifact_inputs(run_id, artifact_id);
    INSERT INTO run_artifact_inputs VALUES ('run', 'private'), ('other', 'generated');
    CREATE TABLE tool_calls(run_id, name, status, parameters, content, id)`);
  const add = db.prepare("INSERT INTO tool_calls VALUES ('run', 'read_artifact', 'complete', ?, ?, NULL)");
  const page = (member, offset, text, next_offset, extra = {}, truncated = false) =>
    add.run(JSON.stringify({ artifact_id: "private", member, offset, ...extra }), JSON.stringify({ text, next_offset, truncated }));
  page("a", 1, "private", null);
  page("a", 0, "🐬p", 2);
  page("b", 1, "private", null);
  page("c", 0, "private", 7);
  page("d", 0, "private", null, {}, true);
  page("e", 0, "private", 7, { find: "private" });
  page("f", 0, "private", 7, { artifact_id: "generated" });
  const result = () => collectToolEvidence(db, { runId: "run", attachment: true });
  add.run(JSON.stringify({ artifact_id: "private" }), JSON.stringify({ text: "private", next_offset: null, archive_index: true }));
  assert.deepEqual(result().inputCoverage, { documents: 4, gaps: 2, truncated: 1, indexes: 1 });
  assert.doesNotMatch(JSON.stringify(result()), /private|generated|🐬/);
  page("c", 7, "x", 12);
  assert.equal(result().inputCoverage, null);
});

test("long research diagnostics separate unopened batch indexes, explicit staging and successful page access", t => {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  db.exec(`CREATE TABLE run_artifact_inputs(run_id, artifact_id);
    INSERT INTO run_artifact_inputs VALUES ('run', 'private');
    CREATE TABLE tool_calls(run_id, name, status, parameters, content, id)`);
  const add = db.prepare("INSERT INTO tool_calls VALUES ('run', ?, ?, ?, ?, ?)");
  const save = (key, name, args, data, status = "complete") =>
    add.run(name, status, JSON.stringify(args), typeof data === "string" ? data : JSON.stringify(data), key);
  const batches = [randomUUID(), randomUUID(), randomUUID()];
  for (const id of batches) save(randomUUID(), "fetch_webpage", {}, "Artifact ID: " + id + '\n{"pages":[{"status":"ok"}]}');
  const script = (ids, exitCode, inputs) => save(randomUUID(), "sandbox_python", { code: "private", artifact_ids: ids },
    { status: "completed", exitCode, stdout: "private", stderr: "", inputs });
  save("read", "read_artifact", { artifact_id: batches[0] }, { text: "private", next_offset: null });
  script([batches[0], batches[1], "private"], 1, ["a", "b", "c"]);
  script(["private"], 0, ["data"]);
  script([batches[2]], 1, []);
  save("later", "read_artifact", { artifact_id: batches[2] }, { status: "not_found" });
  for (const id of ["first", "second"]) save(id, "fetch_webpage", {}, { status: "ok", preferPaging: true });
  save("x", "read_tool_result", {}, { text: "private", result_id: "first" });
  save("y", "read_tool_result", {}, { text: "private", result_id: "first" });
  save("z", "read_tool_result", {}, { text: "private", result_id: "second" }, "denied");
  const result = collectToolEvidence(db, { runId: "run", attachment: true });
  assert.deepEqual(result.researchUse, { batchReads: 1, batchStages: 1, batchUnused: 1,
    progressive: 2, continued: 1, uploadOk: 1, uploadError: 1 });
  assert.doesNotMatch(JSON.stringify(result), /private|[a-f0-9-]{36}/);
});

test("late agent usage uses main admissions only and preserves unknown usage", t => {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  db.exec("CREATE TABLE agent_model_calls(run_id, purpose, denied, usage)");
  const add = db.prepare("INSERT INTO agent_model_calls VALUES (?, ?, ?, ?)");
  for (let i = 0; i < 32; i++) add.run("r", "agent", 0, null);
  for (const args of [["other", "agent", 0], ["r", "agent", 1], ["r", "helper", 0]]) add.run(...args, null);
  assert.equal(collectAgentTail(db, "r").calls, 0);
  add.run("r", "agent", 0, '{"input_tokens":99,"cached_input_tokens":72,"output_tokens":5}');
  assert.deepEqual(collectAgentTail(db, "r"), { calls: 1, measuredCalls: 1, inputTokens: 99, cachedInputTokens: 72, outputTokens: 5 });
  add.run("r", "agent", 0, '{"input_tokens":100,"output_tokens":5}');
  assert.equal(collectAgentTail(db, "r"), null);
});

test("AssistantBench distinguishes a web outage from empty results and successful fallback reads", () => {
  const search = status => ({ name: "web_search", status: "complete", content: JSON.stringify({ status }) });
  const failed = search("unavailable");
  const unavailable = (...calls) => searchUnavailable(evidenceOutcomes({}, calls));
  assert.equal(unavailable(), false);
  assert.equal(unavailable(failed, search("missing_credentials")), true);
  assert.equal(unavailable(failed, search("empty")), false);
  assert.equal(unavailable(failed, { ...search("ok"), name: "fetch_webpage" }), false);
  assert.equal(unavailable(failed, { ...failed, name: "fetch_webpage" }), true);
  assert.equal(unavailable(failed, { ...failed, content: "Sources:\n- [Example](https://example.org/)" }), false);
});

test("official timeouts keep completed web receipts after cancellation without a score or private content", async t => {
  const { cancelIncompleteRun, recordWebEvidence } = await import("../support/official/attempt.mjs");
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  db.exec("CREATE TABLE tool_calls (run_id, name, status, content, parameters, id)");
  const add = db.prepare("INSERT INTO tool_calls VALUES (?, ?, 'complete', ?, 'private parameters', NULL)");
  add.run("other", "web_search", JSON.stringify({ status: "missing_credentials" }));
  add.run("active", "web_search", JSON.stringify({ status: "empty" }));
  add.run("active", "fetch_webpage", JSON.stringify({ status: "unavailable", reason: "timeout" }));
  const entry = { status: "runtime", reason: "timeout" };
  const client = {
    async cancelRun(id) {
      add.run(id, "web_search", JSON.stringify({ status: "retrieval_budget_exhausted" }));
      add.run(id, "fetch_webpage", JSON.stringify({ status: "ok", text: "private page" }));
    },
    async runUsage() { return { totals: { calls: 7, inputTokens: 21, outputTokens: 17 } }; },
  };
  await cancelIncompleteRun(client, "active", entry, db);
  assert.equal(entry.calls, 7);
  assert.equal(entry.tokens, 38);
  assert.equal(entry.status, "runtime");
  assert.equal(entry.reason, "timeout");
  assert.equal(entry.score, undefined);
  assert.equal(entry.searchCalls, 2);
  assert.equal(entry.searchBudgetExhausted, 1);
  assert.equal(entry.failedSearches, 0);
  assert.equal(entry.pagesRead, 1);
  assert.equal(entry.pagesUnavailable, 1);
  assert.equal(entry.searchUnavailable, undefined);
  assert.ok(!JSON.stringify(entry).includes("private"));
  add.run("active", "web_search", JSON.stringify({ status: "ok", research: { omittedQueries: 2 },
    untrustedSources: [{ url: "https://example.org/private" }] }));
  recordWebEvidence(db, "active", entry);
  assert.deepEqual([entry.searchCalls, entry.withSources, entry.searchBudgetExhausted,
    entry.partialBudgetCalls, entry.omittedQueries], [3, 1, 2, 1, 2]);
  assert.ok(!JSON.stringify(entry).includes("private"));
  const other = {};
  recordWebEvidence(db, "other", other);
  assert.equal(other.searchUnavailable, true);
  assert.equal(other.failedSearches, 1);
});

test("incomplete runs preserve existing usage if cleanup fails and skip web metrics outside web tracks", async () => {
  const { cancelIncompleteRun } = await import("../support/official/attempt.mjs");
  const fail = async () => { throw Error("offline"); };
  const client = { cancelRun: fail, runUsage: fail };
  const entry = { status: "blocked", calls: 3 };
  await cancelIncompleteRun(client, "r", entry, false);
  assert.deepEqual(entry, { status: "blocked", calls: 3 });
  await cancelIncompleteRun(client, "r", entry, { prepare() { throw Error("closed"); } });
  assert.equal(entry.status, "environment");
  assert.equal(entry.calls, 3);
  assert.equal(entry.searchCalls, undefined);
});
