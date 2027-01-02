import type { TaskWorkspace } from "./workspaces.js";
import type { ToolDefinition } from "@hyperbot/contracts";
import { toolServices, type ToolProvider } from "@hyperbot/core";
import { imageMediaType } from "@hyperbot/persistence/artifact-media";
import { persistenceServices } from "@hyperbot/persistence/ports";
import { pluginService, type HyperbotPlugin } from "@hyperbot/runtime";
import { defaultOutputBytes, outputLimit } from "./output.js";
import { DockerFailure, dockerPythonRunner, type DockerSandboxOptions } from "./docker.js";
import { packageParameter, parsePackages, type SandboxPackages } from "./packages.js";

export interface SandboxRequest {
  /** Internal scope, supplied only after authorization. Never passed to the container. */
  taskWorkspace?: TaskWorkspace;
  packages?: SandboxPackages;
  code: string;
  language?: "bash";
  workspaceZip?: number;
  inputs: { name: string; data: string }[];
  output?: string;
}

export interface SandboxResult {
  status: "completed" | "timed_out" | "package_install_failed";
  exitCode: number | null;
  stdout: string;
  stderr: string;
  file?: string;
  outputSize?: number;
  workspace?: "created" | "resumed" | "discarded";
}

export interface SandboxRunner {
  readonly id: string;
  /** The working directory and scratch files are discarded after each call. */
  readonly ephemeralWorkspace?: boolean;
  readonly supportsNetwork?: boolean;
  readonly supportsDeveloperTools?: boolean;
  /** Developer Bash exposes absolute numbered input paths and a private output directory. */
  readonly bashPathVariables?: boolean;
  /** Python receives absolute paths in artifact_ids order for the current call. */
  readonly pythonPathVariables?: boolean;
  readonly supportsTaskWorkspace?: boolean;
  /** Separate Python task workspace with the original Python runner limits. */
  readonly supportsPythonWorkspace?: boolean;
  closeWorkspaces?(): Promise<void>;
  workspaceSelection?(runId: string, attempt: number, language?: "bash" | "python"): Pick<TaskWorkspace, "artifactIds" | "workspaceZip"> | undefined;
  readonly supportsZipWorkspace?: boolean;
  readonly supportsBash?: boolean;
  /** True enables apt and pip on all tools. "pip" limits installation to Python wheels on Python tools. */
  readonly supportsPackages?: boolean | "pip";
  /** Host deadlines in milliseconds. Runner resource limits and cancellation still apply. */
  readonly toolTimeoutMs?: Readonly<{ python?: number; bash?: number; packages?: number }>;
  run(request: SandboxRequest, signal: AbortSignal): Promise<SandboxResult>;
}

export const sandboxRunnerService = pluginService<SandboxRunner>("task-sandbox-runner");
export { hasDefaultSandboxImage } from "./docker.js";
const maxCombinedInput = 16 * 1024 * 1024;
const inputs = {
  type: "array", maxItems: 8, uniqueItems: true, items: { type: "string", minLength: 1, maxLength: 128 },
  description: "Pass the required artifact IDs on each call. Files are numbered in this order. "
    + "Use glob patterns inputs/1-*, inputs/2-* or list inputs/ to find the exact names.",
};
const code = { type: "string", minLength: 1, maxLength: 12_000 };
const filename = "[A-Za-z0-9][A-Za-z0-9 _.()-]{0,119}";
const outputName = new RegExp(`^${filename}$`);
const sandboxRecovery = {
  invalid_workspace: "Use task or fresh with a supported runner. ZIP workspaces require Bash and a 1-based index in artifact_ids.",
  invalid_request: "Supply a script up to 12,000 characters and use a simple filename if requesting output.",
  invalid_packages: "Check that the tool supports packages and supply valid apt or pip package names.",
  invalid_artifact_ids: "Supply up to eight distinct artifact IDs from this task.",
  input_unavailable_or_too_large: "Use accessible attachments or same-task artifacts within the 16 MiB combined limit.",
  sandbox_unavailable: "Report that the sandbox could not start or complete. Use another granted tool if appropriate.",
  timed_out: "Reduce the amount of work or split the script into smaller steps.",
  package_install_failed: "Check the package names and versions, or use already installed packages.",
};

function sandboxFailure(status: keyof typeof sandboxRecovery, error?: unknown) {
  const docker = error instanceof DockerFailure ? error.diagnostic : undefined;
  return { content: JSON.stringify({ status, next: sandboxRecovery[status], docker }) };
}
const intermediateFile = {
  type: "string", pattern: "^" + filename + "$",
  description: "Write output/<this name> for reuse by artifact ID in this task. For tested code or diffs, save the exact file here, then pass its ID to save_text_artifact for approval if available.",
};
const zipParameter = {
  type: "integer", minimum: 1, maximum: 8,
  description: "Start at the root of this ZIP (1-based artifact_ids index) with a clean Git commit. "
    + "Batch git grep, git ls-files and line reads. Save git diff under $HB_OUTPUT_DIR. Fresh on every call.",
};
const calculate = {
  name: "sandbox_python", version: "3", effect: "read",
  description: "Run Python in an isolated task sandbox to verify a calculation. Pass up to eight attached or same-task generated artifact IDs (16 MiB total). Read staged files in inputs/ and print the verified result. To inspect a derived file in a later step, set intermediate_filename and write output/<that name>. This does not deliver a download. Use sandbox_python_file with conversation delivery for a requested download. PNG, JPEG and WebP files can be up to 8 MiB. For larger images crop to the relevant region or reduce the image size.",
  parameters: { type: "object", properties: { code, artifact_ids: inputs, intermediate_filename: intermediateFile }, required: ["code"], additionalProperties: false },
} satisfies ToolDefinition;
const shell = {
  name: "sandbox_bash", version: "3", effect: "read",
  description: "Run Bash in the isolated task sandbox. Batch independent searches, file excerpts and checks. Inspect the failing path and its tests together. Stop once the evidence supports a diagnosis. For repairs, generate and verify a diff against clean sources in one script. Keep it with intermediate_filename for reuse.",
  parameters: { type: "object", properties: { code, artifact_ids: inputs, intermediate_filename: intermediateFile }, required: ["code"], additionalProperties: false },
} satisfies ToolDefinition;
const exportFile = {
  name: "sandbox_python_file", version: "1", effect: "write",
  description: "Generate a file with Python. Write output/<filename>. By default the returned artifact ID is private to this task for further analysis. Set delivery to conversation only when the user requested a downloadable file; that delivery requires approval.",
  parameters: { type: "object", properties: { code, artifact_ids: inputs, filename: { type: "string", pattern: "^" + filename + "$" }, delivery: { enum: ["task", "conversation"] } },
    required: ["code", "filename"], additionalProperties: false },
} satisfies ToolDefinition;

export function dockerPythonSandboxPlugin(options: DockerSandboxOptions = {}): HyperbotPlugin {
  return {
    id: "docker-task-sandbox", version: "1", provides: [sandboxRunnerService],
    async activate(host) { host.provide(sandboxRunnerService, await dockerPythonRunner(options)); },
  };
}

export function sandboxToolsPlugin({ defaultReadTools = false, taskBash = false, taskPython = false } = {}): HyperbotPlugin {
  const { store, artifacts } = persistenceServices;
  return {
    id: "task-sandbox-tools", version: "1",
    requires: [sandboxRunnerService, store, artifacts],
    contributes: defaultReadTools ? [toolServices.registered, toolServices.scoped] : [toolServices.registered],
    activate(host) {
      const state = host.require(store);
      const storage = host.require(artifacts);
      const runner = host.require(sandboxRunnerService);
      if (runner.closeWorkspaces) host.onDispose(() => runner.closeWorkspaces!());
      const deadlines = { ...runner.toolTimeoutMs };
      for (const ms of [deadlines.python, deadlines.bash, deadlines.packages]) {
        if (ms !== undefined && (!Number.isSafeInteger(ms) || ms < 1 || ms > 2_147_483_647)) {
          throw new Error("Sandbox tool timeout must be a positive 32-bit integer in milliseconds");
        }
      }
      const pipOnly = runner.supportsPackages === "pip";
      const canInstall = (name: string) => runner.supportsPackages === true || (pipOnly && name !== shell.name);
      const networkHint = runner.supportsNetwork
        ? " Networking is enabled for public downloads and APIs. Do not send private data or credentials."
        : " Networking is unavailable. Use web tools or a granted computer_shell for remote URLs.";
      const workspaceHint = runner.ephemeralWorkspace
        ? " Each call starts in a fresh workspace. Repeat artifact_ids and extract archives again on each call. Group related checks in one script."
        : "";
      const supportsWorkspace = (name: string) => name === shell.name
        ? runner.supportsTaskWorkspace && runner.supportsZipWorkspace
        : (name === calculate.name || name === exportFile.name) && runner.supportsPythonWorkspace;
      const defaultWorkspace = (name: string) => name === shell.name ? taskBash : taskPython;
      const describe = (tool: typeof calculate | typeof shell | typeof exportFile): ToolDefinition => {
        const developerHint = tool.name === shell.name && runner.supportsDeveloperTools === true
          ? " Git, Node.js, npm and pnpm are available. Use --ignore-scripts for untrusted packages. The workspace is noexec. Invoke JavaScript through node."
          : "";
        const pathHint = tool.name === shell.name && runner.bashPathVariables
          ? ' Use "$HB_INPUT_1", "$HB_INPUT_2", etc. in artifact_ids order even after cd. Work in "$TMPDIR" and save to "$HB_OUTPUT_DIR".'
          : tool.name !== shell.name && runner.pythonPathVariables
            ? ' For staged files use os.environ["HB_INPUT_1"], os.environ["HB_INPUT_2"], etc. in artifact_ids order. Verify the selected rows or members and print the requested result.'
            : "";
        const zip = tool.name === shell.name && runner.supportsZipWorkspace === true;
        const reusable = supportsWorkspace(tool.name);
        const hint = reusable
          ? zip ? " For ZIPs use workspace_zip instead of unpacking manually. workspace_zip defaults to task mode. Set workspace=fresh for a fresh workspace."
            : " Python tools share task files separately from Bash. Each call starts a new interpreter with an empty output directory. Set workspace=fresh for a fresh workspace."
          : zip ? " Each call starts in a fresh workspace. Repeat artifact_ids and any workspace_zip selection." : workspaceHint;
        const reuse = reusable && defaultWorkspace(tool.name);
        const description = tool.description + hint + (reusable ? (reuse
          ? " Your task workspace persists by default. Omit unchanged inputs. Check existing files before setup."
          : " Calls without a workspace selection are fresh by default. Set workspace=task on each call to reuse inputs and files.") : "") + developerHint + pathHint + networkHint;
        const properties = {
          ...tool.parameters.properties,
          ...(zip && {
            workspace_zip: reusable ? { ...zipParameter,
              description: "Start in a ZIP by its 1-based artifact_ids index, with Git initialized. On first task use, index 1 can select a sole attached ZIP. Use workspace=task to keep changes between calls.",
            } : zipParameter,
            intermediate_filename: { ...intermediateFile, description: "Capture an existing output for reuse or approval via save_text_artifact. "
              + "Your code must write and verify \"$HB_OUTPUT_DIR/<this name>\" in this call. Setting the name alone creates no file." },
          }),
          ...(reusable && { artifact_ids: { ...inputs,
            description: "Repeat artifact_ids on every fresh call needing files. In task mode omit to reuse selected IDs or pass [] to clear. Use inputs/1-*, inputs/2-* or list inputs/.",
          }, workspace: { type: "string", enum: ["task", "fresh"],
            description: zip
              ? "task keeps files and home for this task only. Shell variables and outputs reset. Check $HB_WORKSPACE (created or resumed) before setup."
              : "task keeps Python scratch files for this task. fresh runs once in isolation. Variables and output/ reset every call.",
          } }),
        };
        if (!canInstall(tool.name)) return zip || reusable
          ? { ...tool, version: reuse ? "9" : reusable ? "7" : "5", description, parameters: { ...tool.parameters, properties } }
          : { ...tool, description };
        const packages = pipOnly ? {
          ...packageParameter, properties: { pip: packageParameter.properties.pip },
          description: "Install Python wheels by name or name==version. Omit packages to reuse the task's last set.",
        } : packageParameter;
        return { ...tool, version: reuse ? "10" : reusable ? "8" : zip ? "6" : tool.name === shell.name || pipOnly ? "4" : "2",
          description: description + (pipOnly ? " Declare Python wheels in packages.pip."
            : " Declare missing tools or libraries in packages. Use them directly in code. The same task reuses its last installed set."),
          parameters: { ...tool.parameters, properties: { ...properties, packages } } };
      };
      const readTools = (runner.supportsBash ? [calculate, shell] : [calculate]).map(describe);
      const fileTool = describe(exportFile);
      const installedPackages = (runId: string) => {
        for (const receipt of state.tools.completedResultsWithArgument(runId,
          [calculate.name, shell.name, exportFile.name], "packages")) {
          // File delivery prefixes the receipt with the artifact ID.
          const payload = receipt.replace(/^Artifact ID: [^\n]+\n/, "");
          try {
            const result = JSON.parse(payload);
            if (result.status === "timed_out") continue;
            const previous = parsePackages(result.installedPackages);
            if (previous && (!pipOnly || !previous.apt.length)) return previous;
          } catch { /* Older or interrupted tool receipts can contain plain text. */ }
        }
      };
      const timeoutMs: ToolProvider["timeoutMs"] = (name, parameters, runId) => {
        if (canInstall(name) && (parameters.packages || installedPackages(runId))) return deadlines.packages ?? 150_000;
        return name === shell.name ? deadlines.bash : deadlines.python;
      };
      const provider: ToolProvider = {
        implementation: { id: runner.id, version: "1" },
        timeoutMs,
        producesIntermediate: (name, parameters) => name === exportFile.name && parameters.delivery !== "conversation",
        definitions: () => defaultReadTools ? [fileTool] : [...readTools, fileTool],
        async execute(name, parameters, { runId, signal }) {
          signal.throwIfAborted();
          const output = name === exportFile.name ? parameters.filename : parameters.intermediate_filename;
          if (typeof parameters.code !== "string" || parameters.code.length > 12_000
            || ((name === exportFile.name || output !== undefined) && (typeof output !== "string" || !outputName.test(output)))) {
            return sandboxFailure("invalid_request");
          }
          const packages = parameters.packages === undefined && canInstall(name)
            ? installedPackages(runId) : parsePackages(parameters.packages);
          if (parameters.packages !== undefined && (!canInstall(name) || !packages
            || (pipOnly && Object.hasOwn(parameters.packages as object, "apt")))) {
            if (pipOnly) return { content: JSON.stringify({ status: "invalid_packages", next: name === shell.name
              ? "Omit packages for Bash." : "Use packages.pip with Python wheel names or name==version." }) };
            return sandboxFailure("invalid_packages");
          }
          const supportsTask = supportsWorkspace(name);
          const workspace = parameters.workspace === undefined && supportsTask && (defaultWorkspace(name) || parameters.workspace_zip !== undefined)
            ? "task" : parameters.workspace;
          if (workspace !== undefined && (!supportsTask || (workspace !== "task" && workspace !== "fresh"))) {
            return sandboxFailure("invalid_workspace");
          }
          const attempt = workspace === "task" ? state.getRun(runId)?.attempt : undefined;
          if (workspace === "task" && attempt === undefined) return sandboxFailure("invalid_workspace");
          const selection = attempt === undefined ? undefined : runner.workspaceSelection?.(runId, attempt, name === shell.name ? "bash" : "python");
          const attachments = state.authorizedInputArtifacts(runId);
          // Only an explicit ZIP request on a new task workspace can select
          // the sole attachment. Never infer from drafts or prior turns.
          const soleZip = name === shell.name && workspace === "task" && !selection
            && parameters.workspace_zip === 1 && attachments.length === 1 && /\.zip$/i.test(attachments[0]!.name);
          const ids = parameters.artifact_ids === undefined
            ? selection?.artifactIds ?? (soleZip ? [attachments[0]!.id] : []) : parameters.artifact_ids;
          if (!Array.isArray(ids) || ids.length > 8 || new Set(ids).size !== ids.length
            || ids.some(id => typeof id !== "string")) {
            return sandboxFailure("invalid_artifact_ids");
          }
          const sameInputs = selection && ids.length === selection.artifactIds.length
            && ids.every((id, i) => id === selection.artifactIds[i]);
          const workspaceZip = parameters.workspace_zip === undefined && sameInputs
            ? selection.workspaceZip : parameters.workspace_zip;
          if (workspaceZip !== undefined && (name !== shell.name || !runner.supportsZipWorkspace
            || typeof workspaceZip !== "number" || !Number.isInteger(workspaceZip) || workspaceZip < 1 || workspaceZip > ids.length)) {
            return sandboxFailure("invalid_workspace");
          }
          const authorized = [...attachments, ...state.tools.artifacts(runId, true, true)];
          const staged: SandboxRequest["inputs"] = [];
          let bytes = 0;
          for (const id of ids) {
            const file = authorized.find(artifact => artifact.id === id);
            if (!file || (bytes += file.size) > maxCombinedInput) {
              return sandboxFailure("input_unavailable_or_too_large");
            }
            const data = state.tools.readContent(storage, file);
            if (!data) return sandboxFailure("input_unavailable_or_too_large");
            const safe = file.name.replace(/[^A-Za-z0-9 _.()-]/g, "_").slice(0, 100);
            staged.push({ name: `${staged.length + 1}-${safe}`, data: Buffer.from(data).toString("base64") });
          }
          try {
            const { file, outputSize, ...result } = await runner.run({
              ...(attempt !== undefined && { taskWorkspace: {
                runId, attempt, artifactIds: [...ids], workspaceZip,
                active: () => state.canExecute(runId) && state.getRun(runId)?.attempt === attempt,
              } }),
              ...(workspaceZip !== undefined && { workspaceZip }),
              code: parameters.code, inputs: staged, ...(packages && { packages }), ...(name === shell.name && { language: "bash" as const }),
              ...(typeof output === "string" && { output }),
            }, signal);
            const next = result.status !== "completed" ? sandboxRecovery[result.status]
              : result.workspace === "discarded" ? "The task workspace was discarded. Start clean on the next call."
              : result.exitCode !== 0 ? scriptRecovery(result.stderr, staged.length)
              : workspace === "task" && name !== shell.name ? "Python scratch files remain in this task. Use workspace=task again to reuse inputs. Write new files to output/."
              : workspace === "task" ? "Files and local installs remain in this task workspace. Use workspace=task again to reuse inputs. Use $HB_OUTPUT_DIR for new outputs."
              : workspaceZip !== undefined && !output ? "Repeat artifact_ids and workspace_zip for a fresh checkout. Reapply any saved changes."
              : staged.length && !output ? workspaceHint.trim() : undefined;
            const receipt = { ...result, inputs: staged.map(item => item.name), ...(next && { next }),
              ...(packages && result.status === "completed" && { installedPackages: packages }) };
            const content = JSON.stringify(receipt);
            if (typeof output !== "string" || result.status !== "completed" || result.exitCode !== 0) return { content };
            const data = file === undefined ? undefined : Buffer.from(file, "base64");
            const image = data && imageMediaType(data);
            const limit = data && !image ? defaultOutputBytes : outputLimit(output);
            const size = data?.byteLength ?? outputSize;
            const directory = name === shell.name && runner.bashPathVariables ? "$HB_OUTPUT_DIR" : "output/";
            if (size !== undefined && size > limit) return { content: JSON.stringify({ ...receipt,
              status: "output_too_large", size_bytes: size, limit_bytes: limit,
              next: `Create a smaller file in ${directory}. For a photo, crop the region of interest or save it as JPEG and set the matching filename.` }) };
            if (!data) return { content: JSON.stringify({ ...receipt, status: "output_unavailable",
              expectedFilename: output,
              next: `No file was saved. Write a regular file named exactly as expectedFilename under ${directory} in the same call. Check it before submitting.` }) };
            const intermediate = name !== exportFile.name || parameters.delivery !== "conversation";
            const delivery = intermediate ? {
              delivery: "task",
              next: "This file is private to the task and not downloadable. Do not claim it was sent. "
                + "If the user requested a download, use sandbox_python_file with delivery set to conversation "
                + "or save_text_artifact with source_artifact_id for UTF-8 text. Reuse this ID in artifact_ids to continue editing.",
            } : { delivery: "conversation" };
            return { content: JSON.stringify({ ...receipt, ...delivery }),
              artifact: { name: output, mediaType: image || "application/octet-stream", bytes: data,
                ...(intermediate && { intermediate: true }) } };
          } catch (error) {
            signal.throwIfAborted();
            return sandboxFailure("sandbox_unavailable", error);
          }
        },
      };
      host.contribute(toolServices.registered, provider);
      if (defaultReadTools) host.contribute(toolServices.scoped, {
        timeoutMs,
        implementation: { id: `${runner.id}-default-read`, version: "1" },
        definitions: () => readTools.map(definition => ({ definition, binding: runner.id })),
        execute: ({ definition }, parameters, context) => provider.execute(definition.name, parameters, context),
      });
    },
  };
}

function scriptRecovery(stderr: string, inputCount: number) {
  if (stderr.includes("inputs/") && /FileNotFoundError:|No such file or directory/.test(stderr)) {
    return inputCount
      ? "Check the numbered filenames in this receipt's inputs list. Use each name under inputs/ and pass the IDs again in the same order."
      : "No inputs were staged. Pass the required artifact_ids on this call and list inputs/ to find their numbered filenames.";
  }
  return "Review stderr, correct the script, and verify its exit status.";
}

export { localBashToolsPlugin, localBashToolDefinition } from "./local-tools.js";
export { runLocalBash, defaultLocalWorkspace, type LocalBashMode, type LocalBashResult } from "./local.js";
