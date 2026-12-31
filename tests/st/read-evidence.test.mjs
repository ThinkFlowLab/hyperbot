import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { HyperbotClient } from "../../packages/sdk/dist/index.js";
import { startFakeModel, modelReply } from "../support/openai.mjs";
import { testDirectory, spawnApi, spawnWorker } from "../support/process.mjs";
import { inspect, submittedExecution, summaryRoute, releaseLabelRequest } from "../support/bot-call.mjs";
import { writeProfile } from "../support/profiles.mjs";

test("deferred reads distinguish empty and failed receipts and suggest another source", { timeout: 40_000 }, async (t) => {
  const directory = await testDirectory(t, "hyperbot-read-evidence-");
  const extension = join(directory, "read-evidence.mjs");
  const lookup = "mcp_fixture_lookup";
  const reference = "mcp_fixture_reference";
  await writeFile(extension, `
    import { toolServices } from ${JSON.stringify(new URL("../../packages/core/dist/index.js", import.meta.url).href)};
    export default { apiVersion: 1, id: "fixture-reads", version: "1", plugins: [{
      id: "fixture-reader", version: "1", contributes: [toolServices.scoped],
      activate(host) {
        host.contribute(toolServices.scoped, {
          definitions() {
            return [${JSON.stringify(lookup)}, ${JSON.stringify(reference)}].map(name => ({
              binding: name,
              definition: { name, version: "1", description: name,
                discovery: "deferred", effect: "read",
                parameters: { type: "object", properties: { query: { type: "string" } }, required: ["query"] } },
            }));
          },
          async execute(tool, { query }) {
            const result = query === "broken" ? { title: "Record", summary: null, error: "Source unavailable" }
              : query === "missing" ? { total_count: 0 }
              : tool.definition.name.endsWith("_reference") ? { results: [{ title: "Reference answer" }] }
              : { query, results: [{ title: "Same record" }] };
            return { content: JSON.stringify({ result }) };
          },
        });
      },
    }] };
  `);
  const requests = [];
  const steps = [
    ["tool_search", { query: "list:all" }],
    ["tool_search", { query: `select:${lookup},${reference}` }],
    [lookup, { query: "broken" }],
    [lookup, { query: "missing" }],
    [reference, { query: "alternate" }],
    ...["first", "second", "third"].map(query => [lookup, { query }]),
  ];
  const model = await startFakeModel(t, (body, response) => {
    const replies = body.messages.filter(message => message.role === "tool");
    requests.push(body);
    const step = steps[replies.length];
    const message = step ? { role: "assistant", content: null, tool_calls: [{
      id: `check-${replies.length}`, type: "function",
      function: { name: step[0], arguments: JSON.stringify(step[1]) },
    }] } : { role: "assistant", content: "Record: Reference answer. Coordinates: unresolved." };
    modelReply(response, body, message, { id: `receipt-${requests.length}`, model: "fixture-model" });
  });
  const worker = await spawnWorker(t, "read-evidence-worker-fixture", { name: "fixture-model", url: model.url, key: "loopback-fixture" });
  const profile = await writeProfile(directory, [extension]);
  const host = await spawnApi(t, worker, { api: "read-evidence-client-fixture", worker: "read-evidence-worker-fixture" }, join(directory, "fixture.sqlite"), {
    HYPERBOT_PROFILE: profile,
  });
  const client = new HyperbotClient(host.address, "read-evidence-client-fixture");
  const bot = await client.createBot("Reader", "Help with the request.");
  const run = await client.createRun(bot.id, "Find the record and its coordinates.", "read-evidence");
  const result = await client.waitForRun(run.id, undefined, AbortSignal.timeout(15_000));
  assert.equal(result.output, "Record: Reference answer. Coordinates: unresolved.", worker.diagnostics());
  assert.equal(requests.length, 9);
  assert(!requests[0].tools.some(({ function: tool }) => tool.name === lookup));
  assert(requests[0].messages.some(message => message.role === "system" && message.content.includes("check each explicit question")));
  const lastReceipt = index => requests[index].messages.findLast(message => message.role === "tool").content;
  const reminders = index => requests[index].messages.filter(message => message.role === "user"
    && message.content.includes("Hyperbot read progress:"));
  assert.match(lastReceipt(1), /mcp_fixture_lookup/);
  assert.match(lastReceipt(1), /mcp_fixture_reference/);
  assert(!requests[1].tools.some(({ function: tool }) => tool.name === lookup), "listing names does not load their schemas");
  assert(requests[2].tools.some(({ function: tool }) => tool.name === lookup), "selection adds the schema on the next turn");
  const failed = JSON.parse(lastReceipt(3));
  assert.deepEqual(failed.result, { title: "Record", summary: null, error: "Source unavailable" });
  assert.match(failed.hyperbot_read_receipt, /read failed/);
  assert.equal(reminders(3).length, 0);
  const empty = JSON.parse(lastReceipt(4));
  assert.equal(empty.result.total_count, 0);
  assert.match(empty.hyperbot_read_receipt, /empty result/);
  assert.equal(reminders(4).length, 1);
  assert.match(reminders(4)[0].content, /switch to a different tool or source/);
  assert.deepEqual(JSON.parse(lastReceipt(5)), { result: { results: [{ title: "Reference answer" }] } });
  assert.equal(reminders(5).length, 1, "new evidence should reset the chain");
  assert.equal(reminders(7).length, 1, "one repeated result is below the reminder threshold");
  const calls = [{ kind: "execution", input: "old request" }, { kind: "opening" }, ...requests.map(inspect)];
  assert.match(calls.at(-1).input, /^Hyperbot read progress:/);
  assert.equal(submittedExecution(calls, 1, run.input), calls[2]);
  assert.throws(() => submittedExecution(calls, 0, run.input), assert.AssertionError);
  assert.throws(() => submittedExecution(calls, calls.length, run.input), /Missing execution/);
  assert.equal(reminders(8).length, 2, "query echoes should not disguise identical result rows");
});

test("summary switching honors an explicit second model and avoids arbitrary catalog order for DeepSeek", () => {
  const catalog = { defaultModelId: "deepseek-flash", models: ["other", "deepseek-flash", "deepseek-pro"].map(id => ({ id })) };
  assert.equal(summaryRoute(catalog), "deepseek-pro");
  assert.equal(summaryRoute(catalog, " other "), "other");
  assert.throws(() => summaryRoute(catalog, "deepseek-flash"));
  assert.throws(() => summaryRoute(catalog, "unlisted"));
  assert.throws(() => summaryRoute({ ...catalog, models: [{ id: "deepseek-flash" }] }));
  assert.equal(summaryRoute({ ...catalog, models: [{ id: "other" }] }), "other");
});

test("strict cancellation probes use distinct records without leaking earlier labels into a new submission", () => {
  for (const [stage, label] of [["Published", "REL-682"], ["Staged", "OLD-298"], ["Current", "NEW-337"]]) {
    const prompt = releaseLabelRequest(stage, label);
    assert.deepEqual(prompt.match(/[A-Z]{3}-\d{3}/g), [label]);
    assert.match(prompt, /only the release record in this message/);
    assert(prompt.endsWith(stage + " release record\nLabel: " + label));
  }
});

test("the HX-68 policy switch preserves native model selection and HX-66 rejects foreign sources", async t => {
  const { versionedContext } = await import("../support/bot-call.mjs");
  const { NativeHistory } = await import("../../packages/agent-core/dist/history-window.js");
  const { ContextBuilder } = await import("../../packages/execution/dist/context.js");
  const { filler } = await import("../support/rolling-archive.mjs");
  const model = { id: "deepseek-pro" };
  const frame = { input: "Summarize", memories: [] };
  const calls = [];
  const native = new NativeHistory({
    contextWindow: async () => 128000, historyCost: async () => 4900,
    compactContext: async request => { calls.push(request); return "Earlier records."; },
  });
  const route = policy => new ContextBuilder(policy).forModel(model, t.signal, 16384, frame);
  const expected = await route(native);
  const changed = await route(versionedContext(native, "2"));
  assert.deepEqual(changed.checkpoint, expected.checkpoint);
  assert.equal(changed.historyLimit, expected.historyLimit);
  const history = filler(8).map(([input, output], i) => ({ kind: "turn", id: String(i), value: { input, output } }));
  const built = await changed.build(history, t.signal, assert.fail, undefined, model);
  assert.deepEqual(built.snapshot.strategy, { id: native.id, version: "2" });
  assert.equal(built.snapshot.tokenBudget, (Math.floor(16384 * 0.8) - 4900 - 1638) * 3);
  assert.equal(built.snapshot.fragments[0].kind, "summary");
  assert.equal(calls.length, 1);
  assert.equal(calls[0].model.id, model.id);
  assert.equal(calls[0].layout.input, ".");
  assert.notEqual(native.version, "2");
  const invalid = await route(versionedContext(native, "foreign-source-fixture", "foreign"));
  let fallback;
  const recovered = await invalid.build(history, t.signal, cause => { fallback = cause; }, undefined, model);
  assert(fallback);
  assert.equal(recovered.snapshot.fallbackFrom.version, "foreign-source-fixture");
  assert(!recovered.snapshot.fragments.some(fragment => fragment.sourceId === "foreign"));
});

test("rebuild evidence distinguishes absent calls and absent headers without exposing model payloads", async () => {
  const { rebuildEvidence } = await import("../support/bot-call.mjs");
  const calls = [
    { kind: "compaction", model: "alternate", at: 100, status: 200 },
    { kind: "compaction", model: "alternate", at: 200, messages: ["private source"] },
    { kind: "execution", at: 21270, status: 200, input: "private question" },
  ];
  assert.deepEqual(rebuildEvidence(calls.slice(2), "alternate"), { count: 0 });
  assert.deepEqual(rebuildEvidence(calls.slice(0, 1), "other"),
    { count: 1, expectedRoute: false, status: 200, nextCallMs: null });
  assert.deepEqual(rebuildEvidence(calls, "alternate"),
    { count: 2, expectedRoute: true, status: null, nextCallMs: 21070 });
});
