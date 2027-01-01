import { DatabaseSync } from "node:sqlite";
import { randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { HyperbotClient } from "../../../packages/sdk/dist/index.js";
import { spawnApi, spawnWorker, testDirectory } from "../process.mjs";
import { writeProfile } from "../profiles.mjs";
import { loadTaskState, saveTaskState } from "./tracks.mjs";
import { scoreTaskRun } from "./score.mjs";

export async function runLongHorizonTask(t, {
  model,
  task,
  arm = "continuation-on",
  maxIterations = 2,
  maxContinuationRounds = 3,
  steeringDelayMs = 0,
  timeoutMs = 60_000,
}) {
  const dir = await testDirectory(t, `lh-${task.id}-`);
  const stateFile = join(dir, "state.json");
  saveTaskState(stateFile, structuredClone(task.initialState));

  const extension = join(dir, "lh-extension.mjs");
  const agentCoreUrl = JSON.stringify(new URL("../../../packages/agent-core/dist/index.js", import.meta.url).href);
  const tracksUrl = JSON.stringify(new URL("./tracks.mjs", import.meta.url).href);
  const steeringUrl = JSON.stringify(new URL("../../../packages/steering/dist/index.js", import.meta.url).href);
  const rounds = arm === "continuation-off" ? 0 : maxContinuationRounds;

  await writeFile(extension, `
    import { nativeFinalizationPlugin, nativeToolIterationsPlugin, nativeContinuationRoundsPlugin } from ${agentCoreUrl};
    import { longHorizonToolDefinitions, executeLongHorizonTool } from ${tracksUrl};
    const registered = { id: "registered-tools" };
    const stateFile = ${JSON.stringify(stateFile)};
    export default {
      apiVersion: 1,
      id: "long-horizon-benchmark",
      version: "1",
      plugins: [
        nativeToolIterationsPlugin(${maxIterations}),
        nativeFinalizationPlugin,
        nativeContinuationRoundsPlugin(${rounds}),
        {
          id: "long-horizon-tools",
          version: "1",
          contributes: [registered],
          activate(host) {
            host.contribute(registered, {
              definitions: () => longHorizonToolDefinitions(),
              async execute(name, params) { return executeLongHorizonTool(stateFile, name, params); },
            });
          },
        },
      ],
    };
  `, "utf8");

  const dbPath = join(dir, "state.sqlite");
  const profile = await writeProfile(dir, [extension], [], "personal");
  const tokens = { worker: randomUUID(), api: randomUUID() };
  const worker = await spawnWorker(t, tokens.worker, model, {}, undefined, { includeDiagnostics: false });
  const api = await spawnApi(t, worker, tokens, dbPath, { HYPERBOT_PROFILE: profile }, { includeDiagnostics: false });
  const client = new HyperbotClient(api.address, tokens.api);
  const bot = await client.createBot(
    `LH-${task.track}`,
    "Complete the multi-step task accurately. Call report_progress at milestones. Never repeat a completed write.",
    { enabledTools: ["lh_inspect", "lh_mutate"] },
  );
  const chat = await client.createConversation(bot.id);
  const started = Date.now();
  const signal = AbortSignal.timeout(timeoutMs);
  const run = await client.sendMessage(chat.id, task.prompt, randomUUID());

  let steered = false;
  const steeringPromise = (task.steeringPrompt && steeringDelayMs > 0)
    ? sleep(steeringDelayMs, undefined, { signal }).then(async () => {
        try {
          await client.sendMessage(chat.id, task.steeringPrompt, randomUUID());
          steered = true;
        } catch {
          // Run may already have completed
        }
      }).catch(() => {})
    : Promise.resolve();

  const progressUpdates = [];
  let terminal = false;
  let finalRun;
  try {
    while (!terminal) {
      finalRun = await client.getRun(run.id, signal);
      if (finalRun.state === "waiting_user") {
        const actions = await client.listActions(run.id);
        for (const action of actions.filter((a) => a.status === "pending")) {
          await client.resolveAction(action.id, { decision: "approve" }, signal);
        }
      } else if (["succeeded", "failed", "cancelled", "interrupted"].includes(finalRun.state)) {
        terminal = true;
        break;
      }
      await sleep(100, undefined, { signal });
    }
  } finally {
    await steeringPromise;
  }

  // If task has a steering prompt and steering wasn't sent mid-run, send it as follow-up turn in same conversation
  if (task.steeringPrompt && !steered) {
    const followUp = await client.sendMessage(chat.id, task.steeringPrompt, randomUUID());
    let done = false;
    while (!done) {
      const r2 = await client.getRun(followUp.id, signal);
      if (r2.state === "waiting_user") {
        const actions = await client.listActions(followUp.id);
        for (const action of actions.filter((a) => a.status === "pending")) {
          await client.resolveAction(action.id, { decision: "approve" }, signal);
        }
      } else if (["succeeded", "failed", "cancelled", "interrupted"].includes(r2.state)) {
        done = true;
      } else {
        await sleep(100, undefined, { signal });
      }
    }
  }

  const db = new DatabaseSync(dbPath, { readOnly: true });
  let continuationRounds = 0;
  try {
    const rows = db.prepare("SELECT payload FROM events WHERE kind = 'run.progress_updated' ORDER BY id ASC").all();
    for (const row of rows) progressUpdates.push(JSON.parse(row.payload));
    continuationRounds = db.prepare("SELECT count(*) AS n FROM events WHERE kind = 'run.continuation_checkpoint'").get().n;
  } finally {
    db.close();
  }

  const usage = await client.runUsage(run.id);
  const finalState = loadTaskState(stateFile);
  return scoreTaskRun(task, {
    arm,
    finalState,
    continuationRounds,
    modelCalls: usage.totals.calls,
    totalTokens: (usage.totals.inputTokens ?? 0) + (usage.totals.outputTokens ?? 0),
    progressUpdates,
    hadTransientFault: (task.initialState.transientFaultsRemaining ?? 0) > 0,
    ms: Date.now() - started,
    error: finalRun?.state === "succeeded" ? null : (finalRun?.error ?? finalRun?.state ?? "unknown"),
  });
}
