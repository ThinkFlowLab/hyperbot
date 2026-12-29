export { localHarnessPlugin, localHarnessService, type LocalHarnesses } from "./local-harness.js";
import { pluginService, type HyperbotPlugin } from "@hyperbot/runtime";
import { persistenceServices } from "@hyperbot/persistence/ports";
import { createQueue, type QueueFactory } from "./session.js";
import { memoryCaptureRunnerService } from "./memory-capture.js";
import { agentStateChannelService } from "./agent-channel.js";
import { computerServices } from "./computers.js";

export { createExecutionSession, createQueue, type ExecutionReports, type ExecutionSessionOptions, type QueueFactory } from "./session.js";
export { readProgramPlugin } from "./read-program.js";
export { createHostToolExecutor } from "./host-tool-executor.js";
export { trustedHostExecutionPlugin } from "./host-execution.js";

export const executionServices = Object.freeze({ queue: pluginService<QueueFactory>("execution-queue"),
  memoryCaptureRunner: memoryCaptureRunnerService, agentStateChannel: agentStateChannelService });

export const executionPlugin: HyperbotPlugin = {
  id: "execution-queue",
  version: "1",
  provides: [executionServices.queue],
  requires: [persistenceServices.store],
  optional: [agentStateChannelService, computerServices.manager],
  activate(host) {
    const store = host.require(persistenceServices.store);
    let queue: ReturnType<QueueFactory> | undefined;
    host.onDispose(() => queue?.stop(0));
    host.provide(executionServices.queue, (queueStore, ...options) => {
      if (queueStore !== store) throw new Error("Execution queue requires the profile's run store");
      if (queue) throw new Error("The profile already has an execution queue");
      return queue = createQueue(store, ...options);
    });
  },
};

export { builtinToolPlugins, createRunTools, executionToolServices, toolsFromPlugins, type DesktopToolFactory, type RunToolOptions } from "./tool-plugins.js";

export { runHooksFromPlugins } from "./run-hooks.js";
export { idleMemoryCapturePlugin, createMemoryCaptureRunner, memoryCaptureRunnerPlugin, retainedMemoryCapturePlugin, type MemoryCaptureRunner } from "./memory-capture.js";
export { auxiliaryModelsPlugin, agentStateChannelPlugin, createAgentStateChannel, type AgentStateChannelFactory } from "./agent-channel.js";

export { approvalReviewer } from "./approval-review.js";
