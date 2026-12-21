import { rmSync } from "node:fs";
import type { ToolDefinition } from "@hyperbot/contracts";
import { toolServices, type ScopedToolProvider } from "@hyperbot/core";
import { type HyperbotPlugin } from "@hyperbot/runtime";
import { defaultLocalWorkspace, runLocalBash, type LocalBashMode } from "./local.js";

const modes = new Set<LocalBashMode>(["read-only", "workspace-write"]);

const localBash = {
  name: "local_bash",
  version: "1",
  effect: "read",
  description:
    "Run offline Bash in an isolated workspace. Files persist across calls within this run. Prefer sandbox_bash when available.",
  parameters: {
    type: "object",
    additionalProperties: false,
    required: ["command"],
    properties: {
      command: { type: "string", minLength: 1, maxLength: 12_000 },
      mode: {
        type: "string",
        enum: ["read-only", "workspace-write"],
        description:
          "File-effect mode. workspace-write (default) confines writes to the workspace. read-only denies host writes.",
      },
    },
  },
} satisfies ToolDefinition;

/** Host Bash under DSH OS confinement. Offered like Docker sandbox read tools when local-tools are enabled. */
export function localBashToolsPlugin(options: {
  workspaceRoot?: string;
  env?: NodeJS.ProcessEnv;
} = {}): HyperbotPlugin {
  const env = options.env ?? process.env;
  const configured = options.workspaceRoot ?? env.HYPERBOT_LOCAL_WORKSPACE?.trim();
  return {
    id: "local-bash-tools",
    version: "1",
    contributes: [toolServices.scoped],
    activate(host) {
      const scratch = new Map<string, string>();
      host.onDispose(() => {
        for (const root of scratch.values()) rmSync(root, { force: true, recursive: true });
        scratch.clear();
      });
      const provider: ScopedToolProvider = {
        implementation: { id: "dsh-local-bash", version: "1" },
        timeoutMs: () => 75_000,
        definitions: () => [{ definition: localBash, binding: "local_bash" }],
        async execute(_tool, parameters, { signal, runId }) {
          signal.throwIfAborted();
          const mode = parameters.mode === undefined ? "workspace-write" : parameters.mode;
          if (typeof mode !== "string" || !modes.has(mode as LocalBashMode)) {
            return {
              content: JSON.stringify({
                status: "invalid_request",
                next: "Set mode to read-only or workspace-write.",
              }),
            };
          }
          if (typeof parameters.command !== "string") {
            return {
              content: JSON.stringify({
                status: "invalid_request",
                next: "Supply a Bash command up to 12,000 characters.",
              }),
            };
          }
          let workspaceRoot = configured || scratch.get(runId);
          if (!workspaceRoot) {
            workspaceRoot = defaultLocalWorkspace({});
            scratch.set(runId, workspaceRoot);
          }
          const result = await runLocalBash({
            command: parameters.command,
            workspaceRoot,
            privateWorkspace: true,
            mode: mode as LocalBashMode,
            signal,
          });
          return { content: JSON.stringify(result) };
        },
      };
      host.contribute(toolServices.scoped, provider);
    },
  };
}

export { localBash as localBashToolDefinition };
