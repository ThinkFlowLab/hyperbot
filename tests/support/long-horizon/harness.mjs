import { randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { HyperbotClient } from "../../../packages/sdk/dist/index.js";
import { spawnApi, spawnWorker, stop, testDirectory } from "../process.mjs";
import { writeProfile } from "../profiles.mjs";
import { loadTaskState, saveTaskState } from "./tracks.mjs";
import { scoreTaskRun } from "./score.mjs";

export async function runLongHorizonTask(t, {
  model,
  task,
  arm = "continuation-on",
  maxIterations = 2,
  maxContinuationRounds = 3,
  timeoutMs = 60_000,
}) {
  const dir = await testDirectory(t, `lh-${task.id}-`);
  const stateFile = join(dir, "state.json");
  saveTaskState(stateFile, structuredClone(task.initialState));

  const extension = join(dir, "lh-extension.mjs");
  const agentCoreUrl = JSON.stringify(new URL("../../../packages/agent-core/dist/index.js", import.meta.url).href);
  const tracksUrl = JSON.stringify(new URL("./tracks.mjs", import.meta.url).href);
  const coreUrl = JSON.stringify(new URL("../../../packages/core/dist/index.js", import.meta.url).href);
  const rounds = arm === "continuation-off" ? 0 : maxContinuationRounds;

  await writeFile(extension, `
    import { nativeFinalizationPlugin, nativeToolIterationsPlugin, nativeContinuationRoundsPlugin } from ${agentCoreUrl};
    import { longHorizonToolDefinitions, executeLongHorizonTool } from ${tracksUrl};
    import { ToolNotDispatched } from ${coreUrl};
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
              async execute(name, params) {
                const result = executeLongHorizonTool(stateFile, name, params);
                if (result.isError) throw new ToolNotDispatched(result.content);
                return result;
              },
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
  try {
    return await evaluate(new HyperbotClient(api.address, tokens.api), task, arm, stateFile, timeoutMs);
  } finally {
    await stop(api.child);
    await stop(worker.child);
  }
}

async function evaluate(client, task, arm, stateFile, timeoutMs) {
  const bot = await client.createBot(
    `LH-${task.track}`,
    "Complete the multi-step task accurately. Call report_progress at milestones. Never repeat a completed write.",
    { enabledTools: ["lh_inspect", "lh_mutate"] },
  );
  const chat = await client.createConversation(bot.id);
  const started = Date.now();
  const signal = AbortSignal.timeout(timeoutMs);
  const run = await client.sendMessage(chat.id, task.prompt, randomUUID());

  // Inject the correction while the original run is parked for approval.
  // A second turn could repair a failed first run and hide its cost.
  let steering;
  let finalRun;
  while (true) {
    finalRun = await client.getRun(run.id, signal);
    if (finalRun.state === "waiting_user") {
      const actions = (await client.listActions(run.id, signal)).filter(a => a.status === "pending");
      for (const action of actions) {
        if (action.kind !== "approval" || action.toolName !== "lh_mutate") {
          throw new Error("Unexpected action in benchmark: " + action.toolName);
        }
        if (task.steeringPrompt && !steering) {
          steering = await client.steerRun(run.id, task.steeringPrompt, randomUUID(), finalRun.attempt);
        }
        await client.resolveAction(action.id, { decision: "approve" }, signal);
      }
    } else if (["succeeded", "failed", "cancelled", "interrupted"].includes(finalRun.state)) break;
    await sleep(100, undefined, { signal });
  }
  const received = steering && (await client.runSteering(run.id)).some(r => r.id === steering.id && r.status === "received");
  const usage = await client.runUsage(run.id);
  const finalState = loadTaskState(stateFile);
  return scoreTaskRun(task, {
    arm,
    finalState,
    ...(task.steeringPrompt && { recoveredFromFault: Boolean(received && finalState.steeringApplied) }),
    continuationRounds: finalRun.continuationRound ?? 0,
    modelCalls: usage.totals.calls,
    totalTokens: (usage.totals.inputTokens ?? 0) + (usage.totals.outputTokens ?? 0),
    progressUpdates: finalRun.progressUpdates ?? [],
    hadTransientFault: (task.initialState.transientFaultsRemaining ?? 0) > 0,
    ms: Date.now() - started,
    error: finalRun.state === "succeeded" ? null : (finalRun.error ?? finalRun.state),
  });
}
