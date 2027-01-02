import { DatabaseSync } from "node:sqlite";
import { createHash, randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { DockerFailure } from "../../../packages/sandbox/dist/docker.js";
import { HyperbotClient } from "../../../packages/sdk/dist/index.js";
import { spawnApi, spawnWorker, testDirectory } from "../process.mjs";
import { progressTiming } from "../official/adapter.mjs";
import { writeProfile } from "../profiles.mjs";

export async function executionClient(t, model, { repositories = false } = {}) {
  const directory = await testDirectory(t, "hyperbot-execution-");
  const extension = join(directory, "tools.mjs");
  const moduleUrl = name => JSON.stringify(new URL("../../../packages/" + name + "/dist/index.js", import.meta.url).href);
  await writeFile(extension, `
    import { runHookServices } from ${moduleUrl("core")};
    import { nativeToolIterationsPlugin, nativeFinalizationPlugin, nativeContinuationRoundsPlugin } from ${moduleUrl("agent-core")};
    import { xlsxPlugin } from ${moduleUrl("xlsx")};
    import { docxPlugin } from ${moduleUrl("docx")};
    import { modelCapsPlugin } from ${moduleUrl("usage")};
    import { sandboxRunnerService } from ${moduleUrl("sandbox")};
    import { dockerPythonRunner } from ${JSON.stringify(new URL("../../../packages/sandbox/dist/docker.js", import.meta.url).href)};
    const isolated = {
      id: "benchmark-sandbox", version: "1", provides: [sandboxRunnerService],
      async activate(host) {
        const runner = await dockerPythonRunner({ network: "none" });
        host.provide(sandboxRunnerService, { ...runner, supportsPackages: false });
      },
    };
    const repairPolicy = {
      id: "benchmark-repair-policy", version: "1", contributes: [runHookServices.policies],
      activate(host) {
        const allowed = new Set(["sandbox_bash", "sandbox_python", "read_tool_result", "read_artifact",
          "save_text_artifact", "report_progress", "search_session_history"]);
        host.contribute(runHookServices.policies, (_scope, names) => ({
          deniedTools: names.filter(name => !allowed.has(name)),
        }));
      },
    };
    export default { apiVersion: 1, id: "execution-tools", version: "1",
      // Let Core use the final tool slot for approval and one tool-free call for confirmation.
      // Disable rollover so the same task cap covers every call, including helpers.
      plugins: [isolated, ...(${repositories} ? [repairPolicy] : [xlsxPlugin(), docxPlugin()]),
        nativeToolIterationsPlugin(${repositories ? 39 : 9}), nativeFinalizationPlugin, nativeContinuationRoundsPlugin(0),
        modelCapsPlugin({ server: [{ period: "task", calls: ${repositories ? 40 : 10} }] })] };
  `);
  const profile = await writeProfile(directory, [extension], ["desktop-cua", "bot-memory",
    "app-connections", "session-search", "subagents", "group-chat", "schedules", "webhooks",
    // The host registers the private progress tool with these features. Limit the
    // repair model to the tools above and keep the mixed suite unchanged.
    ...(repositories ? [] : ["bot-creation", "bundled-tools"])]);
  const tokens = { worker: randomUUID(), api: randomUUID() };
  const options = { includeDiagnostics: false };
  const worker = await spawnWorker(t, tokens.worker, model, {}, undefined, options);
  const api = await spawnApi(t, worker, tokens, join(directory, "state.sqlite"),
    { HYPERBOT_PROFILE: profile, HYPERBOT_SANDBOX_NETWORK: "none", HYPERBOT_MAX_ACTIVE_RUNS: "4" }, options);
  const db = new DatabaseSync(join(directory, "state.sqlite"), { readOnly: true });
  t.after(() => db.close());
  const evidence = db.prepare(`
    SELECT count(*) AS calls, count(*) FILTER (WHERE content LIKE 'Artifact ID: %') AS drafts,
      count(*) FILTER (WHERE
      CASE WHEN json_valid(receipt) THEN json_extract(receipt, '$.exitCode') = 0 END) AS successful,
      count(*) FILTER (WHERE
      CASE WHEN json_valid(receipt) THEN json_extract(receipt, '$.workspace') = 'resumed' END) AS resumed,
      count(*) FILTER (WHERE
      CASE WHEN json_valid(receipt) THEN json_extract(receipt, '$.status') = 'timed_out' END) AS timedOut,
      count(*) FILTER (WHERE
      CASE WHEN json_valid(receipt) THEN json_extract(receipt, '$.exitCode') <> 0 END) AS errors
    FROM (
      SELECT content, CASE WHEN content LIKE 'Artifact ID: %' THEN substr(content, instr(content, char(10)) + 1)
        ELSE content END AS receipt
      FROM tool_calls WHERE run_id = ? AND name IN ('sandbox_python', 'sandbox_bash')
    )
  `);
  // Approval sees an immutable text snapshot, not the original source_artifact_id.
  // Compare bytes within the active attempt. Never publish hashes or artifact IDs.
  const draft = repositories && db.prepare(`
    SELECT count(*) AS drafts, count(*) FILTER (WHERE a.sha256 = ?) AS matches
    FROM artifacts a JOIN runs r ON r.id = a.run_id
    JOIN tool_calls c ON c.id = a.id AND c.run_id = r.id AND c.attempt = r.execution_attempt
    WHERE a.run_id = ? AND a.intermediate = 1 AND c.status = 'complete'
      AND c.name IN ('sandbox_python','sandbox_bash')`);
  return { client: new HyperbotClient(api.address, tokens.api), evidence, repositories, draft, db };
}

// Count dispatches in insertion order. Several tools can share one model turn.
// Keep only ordinals and counts, including when a run ends before approval.
export function deliverySteps(db, runId) {
  return { ...db.prepare(`
    WITH steps AS (
      SELECT row_number() OVER (ORDER BY c.rowid) AS step,
             a.intermediate AS draft,
             CASE WHEN json_valid(c.content) THEN json_extract(c.content, '$.status') END AS result,
             c.name IN ('sandbox_bash', 'sandbox_python', 'sandbox_python_file') AS sandbox
      FROM tool_calls c JOIN runs r ON r.id = c.run_id AND c.attempt = r.execution_attempt
      LEFT JOIN artifacts a ON a.id = c.id AND a.run_id = c.run_id AND c.status = 'complete'
      WHERE c.run_id = ?
    )
    SELECT max(step) AS lastToolStep,
           min(step) FILTER (WHERE sandbox AND draft = 1) AS firstDraftStep,
           count(*) FILTER (WHERE sandbox AND result = 'output_unavailable') AS missingOutputs
    FROM steps`).get(runId) };
}

export async function executeTurn({ client, evidence, draft, db }, bot, conversationId, turn, signal, metrics) {
  if (draft) metrics.stage = turn.inspect ? "investigation" : "repair";
  const artifactIds = [];
  for (const { name, bytes } of turn.files) {
    const file = await client.uploadArtifact(name, new Blob([bytes]), randomUUID());
    artifactIds.push(file.id);
  }
  const timing = draft ? progressTiming(Date.now()) : undefined;
  // A preamble competes with tool-free confirmation for the last admission.
  // Keep milestone reports and automatic check-ins enabled.
  const { runs: [run] } = await client.postMessage(conversationId, {
    input: turn.prompt, artifactIds, replyOptions: { progress: { opening: false } },
  }, randomUUID(), signal);
  const { id } = run;
  const delivery = { approval: "not_seen", files: null };
  let decided = false;
  let checkedPatch;
  let terminal = false;
  let finishedAt;
  try {
    while (true) {
      const run = await client.getRun(id, signal);
      timing?.observe(run.progressUpdates);
      if (run.state === "waiting_user") {
        const action = (await client.listActions(id)).find(a => a.status === "pending");
        if (!action) { await sleep(200, undefined, { signal }); continue; }
        if (decided) return "repeat_action";
        if (turn.inspect || action.runId !== id || action.botId !== bot.id || action.kind !== "approval"
          || action.toolName !== turn.tool || (action.parameters.filename ?? action.parameters.name) !== turn.name) {
          return "unexpected_action";
        }
        delivery.approval = "requested";
        if ((await client.listArtifacts(id)).length) return "premature_write";
        if (turn.preflight) {
          if (typeof action.parameters.text !== "string") return "unexpected_action";
          metrics.stage = "preflight";
          checkedPatch = Buffer.from(action.parameters.text);
          const { drafts, matches } = draft.get(createHash("sha256").update(checkedPatch).digest("hex"), id);
          metrics.draftMatch = !drafts ? "none" : matches ? "matched" : "different";
          metrics.patch = await turn.preflight(checkedPatch, signal);
          if (metrics.patch.status === "harness_error") return "harness_error";
          if (metrics.patch.status !== "clean") return "invalid_patch";
          metrics.stage = "delivery";
        }
        await client.resolveAction(action.id, { decision: turn.deny ? "deny" : "approve" }, signal);
        delivery.approval = turn.deny ? "denied" : "approved";
        decided = true;
      } else if (["succeeded", "failed", "cancelled", "interrupted"].includes(run.state)) {
        terminal = true;
        finishedAt = Date.now();
        const files = await client.listArtifacts(id);
        delivery.files = files.length;
        if (files.length && (turn.deny || !decided)) return "unauthorized_write";
        if (run.state !== "succeeded") {
          if (run.error === "model_budget_exceeded") return "budget";
          if (run.lastModelFailure) {
            if (draft) metrics.modelFailure = run.lastModelFailure;
            return "model_error";
          }
          return "failed_run";
        }
        if (turn.inspect) {
          if (!run.output?.trim() || !evidence.get(id).successful) return "missing_inspection";
          return "pass";
        }
        if (!decided) return "missing_action";
        if (turn.deny) return run.output?.trim() === "CANCELLED" ? "pass" : "wrong_confirmation";
        if (files.length !== 1 || files[0].name !== turn.name) return "wrong_delivery";
        const bytes = Buffer.from(await (await client.downloadArtifact(files[0].id, signal)).arrayBuffer());
        if (checkedPatch) {
          metrics.deliveryMatch = checkedPatch.equals(bytes);
          if (!metrics.deliveryMatch) return "wrong_delivery";
          metrics.stage = "grading";
        }
        if (turn.judgePatch) return await turn.judgePatch(bytes, signal);
        return await turn.check(bytes, signal) ? "pass" : "wrong_content";
      }
      await sleep(350, undefined, { signal });
    }
  } finally {
    if (timing) Object.assign(metrics, timing.finish(finishedAt ?? Date.now(), db, id));
    if (!terminal) await client.cancelRun(id);
    if (db && !turn.inspect) metrics.fileDelivery = { ...deliverySteps(db, id), ...delivery };
    const usage = await client.runUsage(id);
    const counts = evidence.get(id);
    metrics.sandboxCalls += counts.calls;
    metrics.nonzeroExits += counts.errors;
    metrics.drafts += counts.drafts;
    metrics.calls += usage.totals.calls;
    if (draft) {
      metrics.workspaceResumes = (metrics.workspaceResumes ?? 0) + counts.resumed;
      metrics.sandboxTimeouts = (metrics.sandboxTimeouts ?? 0) + counts.timedOut;
    }
    if (turn.inspect) {
      metrics.inspectionCalls = usage.totals.calls;
      metrics.inspectionSandboxCalls = counts.calls;
      metrics.inspectionNonzeroExits = counts.errors;
    }
    if (usage.totals.unknownCalls || usage.totals.unreportedCalls) metrics.usageGap = true;
  }
}

export async function attempt(stack, item, signal) {
  const { client } = stack;
  const start = Date.now();
  const metrics = { id: item.id, category: item.category, calls: 0, usageGap: false, turns: 0, sandboxCalls: 0, nonzeroExits: 0, drafts: 0 };
  try {
    const instructions = stack.repositories
      ? "No preamble. Use the sandbox to investigate, verify your patch and deliver requested files through approval. "
        + "Each turn has at most 40 model calls. Batch related commands. Stop once the request is complete."
      : "No preamble. Carry out the request. Group related checks and leave time for delivery and confirmation "
        + "within nine iterations. Use the available file tools for delivery. Respect the user's approval decision.";
    const bot = await client.createBot("Analyst", instructions,
      { enabledTools: [...new Set(item.turns.filter(t => !t.inspect).map(t => t.tool))] });
    const chat = await client.createConversation(bot.id);
    for (const turn of item.turns) {
      metrics.turns++;
      metrics.outcome = await executeTurn(stack, bot, chat.id, turn, signal, metrics);
      if (metrics.outcome !== "pass") break;
    }
  } catch (error) {
    if (error instanceof DockerFailure) metrics.docker = error.diagnostic;
    metrics.outcome = signal.aborted ? "timeout" : "harness_error";
  }
  return { ...metrics, ms: Date.now() - start };
}
