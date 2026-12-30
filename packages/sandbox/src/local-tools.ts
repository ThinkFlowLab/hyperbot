import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync, rmSync } from "node:fs";
import { basename, isAbsolute, resolve, sep } from "node:path";
import type { ArtifactMediaType, ToolDefinition } from "@hyperbot/contracts";
import { maxDownloadedArtifactBytes, toolServices, type ScopedToolProvider, type ToolResult, type ToolScope } from "@hyperbot/core";
import { imageMediaType, isSvgArtifact } from "@hyperbot/persistence/artifact-media";
import { type HyperbotPlugin } from "@hyperbot/runtime";
import { applyLocalPatch } from "./local-patch.js";
import { defaultLocalWorkspace, omittedOutput, runLocalBash, type LocalBashMode } from "./local.js";
import { inspectLocalEnvironment } from "./local-environment.js";

const modes = new Set<LocalBashMode>(["read-only", "workspace-write"]);

const networkHint = "Outbound networking is disabled. PATH=/usr/bin:/bin with optional dedicated Python commands first. HOME points to the workspace. "
  + (process.platform === "linux"
    ? "In workspace-write mode TMPDIR is cleared after each command. Keep reusable files in the workspace. "
    : "TMPDIR points to the workspace. ")
  + "Host CLIs outside these system paths, user configuration, credentials and host environment tokens are unavailable. "
  + "Do not probe for them. Use web_search or fetch_webpage for public data, or a granted connected-app tool. "
  + "If no tool supports the action, explain the missing permission.";

const scratchHint = " Files written in this workspace are scratch files: they are not attached to the conversation"
  + " and the user cannot download them. When the user asks for a downloadable text, Markdown, HTML or CSV file,"
  + " deliver it with save_text_artifact instead of only writing it here. When the user asks for a downloadable"
  + " binary file (for example .xlsx, .zip or .pdf) that you created here, call export_local_file with its relative"
  + " path. Say a file is downloadable or delivered only after save_text_artifact, export_local_file or another"
  + " file tool confirms it. If no export tool is available or the export fails, say that the downloadable file"
  + " was not delivered.";

const shellDescription = (lifetime: string) =>
  "Run offline Bash in an isolated workspace. Files persist across calls " + lifetime + ". Prefer sandbox_bash when available."
  + " The first result lists system commands. Reuse that inventory and batch related checks. Each call starts a new shell."
  + " Use environment.python for the tested interpreter and NumPy availability. Verify the actual source before claiming it passed."
  + scratchHint + " " + networkHint;

const localBash = {
  name: "local_bash",
  version: "1",
  effect: "read",
  description: shellDescription("within this run"),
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

// Like local_bash, this edits private scratch only. Delivery still requires approval.
const localPatch = {
  name: "local_apply_patch", version: "1", effect: "read",
  description: "Edit local_bash scratch with *** Begin Patch, Add/Update/Delete File and *** End Patch using relative paths,"
    + " or a unified Git diff with a/ and b/ paths."
    + " Requires git. Combine related implementation and regression test edits in one patch. Include verify to run focused checks"
    + " immediately after a successful edit. If patchApplied is true, the exit code and output describe verification."
    + " Does not edit Docker files or deliver artifacts.",
  parameters: {
    type: "object", additionalProperties: false, required: ["patch"],
    properties: {
      patch: { type: "string", minLength: 1, maxLength: 32_000 },
      verify: {
        ...localBash.parameters.properties.command,
        description: "Optional offline Bash command with pipefail in the same writable scratch directory. A failed check leaves the edit in place.",
      },
    },
  },
} satisfies ToolDefinition;

const exportLocalFile = {
  name: "export_local_file",
  version: "1",
  effect: "write",
  description:
    "Attach a regular file created in this run's local_bash workspace to the conversation as a downloadable file. "
    + "Pass its path relative to that workspace, for example report.xlsx. Use this for binary files such as .xlsx, "
    + ".zip or .pdf, or for text files not delivered with save_text_artifact, when the user asked for a downloadable file. "
    + "Delivery requires user approval. A file in the local_bash workspace is not downloadable until this tool returns "
    + "an artifact ID; say it was delivered only after that confirmation.",
  parameters: {
    type: "object",
    additionalProperties: false,
    required: ["path"],
    properties: {
      path: {
        type: "string", minLength: 1, maxLength: 512,
        description: "Path of the file relative to the local_bash workspace. Absolute paths and parent traversal are rejected.",
      },
      name: {
        type: "string", minLength: 1, maxLength: 120,
        description: "Optional download filename without directories. Defaults to the file's own name.",
      },
    },
  },
} satisfies ToolDefinition;

function exportFailure(status: string, next: string): ToolResult {
  return { content: JSON.stringify({ status, delivered: false, next }) };
}

const inside = (root: string, path: string) => path === root || path.startsWith(root.endsWith(sep) ? root : root + sep);

/** Read a regular file inside the workspace without following a final symlink or escaping through a directory link. */
function readWorkspaceFile(root: string, relative: string): { bytes: Buffer } | { status: string; next: string } {
  if (isAbsolute(relative) || relative.includes("\0") || relative.split(/[\\/]/).includes("..")) {
    return { status: "invalid_path", next: "Pass a relative path inside the local_bash workspace, without '..' segments." };
  }
  let workspace: string;
  try { workspace = realpathSync(root); } catch {
    return { status: "file_unavailable", next: "No local_bash workspace exists for this run yet. Create the file with local_bash first." };
  }
  const target = resolve(workspace, relative);
  let fd: number | undefined;
  try {
    const link = lstatSync(target);
    if (link.isSymbolicLink() || !link.isFile()) {
      return { status: "not_regular_file", next: "Export a regular file, not a directory, symlink or special file." };
    }
    if (!inside(workspace, realpathSync(target))) {
      return { status: "invalid_path", next: "Pass a path that stays inside the local_bash workspace." };
    }
    fd = openSync(target, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.ino !== link.ino || stat.dev !== link.dev) {
      return { status: "not_regular_file", next: "Export a regular file, not a directory, symlink or special file." };
    }
    if (!inside(workspace, realpathSync(target))) {
      return { status: "invalid_path", next: "Pass a path that stays inside the local_bash workspace." };
    }
    if (stat.size > maxDownloadedArtifactBytes) {
      return { status: "file_too_large", next: `Export files up to ${maxDownloadedArtifactBytes} bytes. Create a smaller file.` };
    }
    const bytes = Buffer.alloc(stat.size);
    let offset = 0;
    while (offset < bytes.length) {
      const read = readSync(fd, bytes, offset, bytes.length - offset, offset);
      if (read === 0) break;
      offset += read;
    }
    return { bytes: bytes.subarray(0, offset) };
  } catch {
    return { status: "file_unavailable", next: "Check the relative path with local_bash (for example ls) and export an existing regular file." };
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function exportMediaType(name: string, bytes: Buffer): ArtifactMediaType {
  const image = imageMediaType(bytes);
  if (image) return image;
  if (isSvgArtifact(name, bytes)) return "image/svg+xml";
  if (bytes.byteLength <= 100_000 && /\.(txt|md|markdown|csv|tsv|json|log)$/i.test(name)) {
    try {
      new TextDecoder("utf-8", { fatal: true }).decode(bytes);
      return /\.(md|markdown)$/i.test(name) ? "text/markdown" : "text/plain";
    } catch { /* Serve non-UTF-8 files as byte downloads. */ }
  }
  return "application/octet-stream";
}

const validDownloadName = (name: string) => !!name && name.length <= 120 && !/[/\\\x00-\x1f\x7f]/.test(name);

/** Host Bash under DSH OS confinement. Offered like Docker sandbox read tools when local-tools are enabled. */
export function localBashToolsPlugin(options: {
  workspaceRoot?: string;
  env?: NodeJS.ProcessEnv;
} = {}): HyperbotPlugin {
  const env = options.env ?? process.env;
  const configured = options.workspaceRoot ?? env.HYPERBOT_LOCAL_WORKSPACE?.trim();
  const scopeSetting = env.HYPERBOT_LOCAL_WORKSPACE_SCOPE?.trim();
  const conversations = scopeSetting ? scopeSetting === "conversation" : !configured;
  if (conversations && configured) throw new Error("Conversation scratch requires an unset HYPERBOT_LOCAL_WORKSPACE.");
  const privateChat = (scope?: ToolScope) => !configured && scope?.groupId === null
    && (scope.appId === null || !!scope.appId) && !scope.triggerSource && !scope.hostExecution
    && !!scope.userId && !!scope.botId && !!scope.conversationId;
  const chatShell = {
    ...localBash,
    description: shellDescription("in this private conversation until the host stops")
      + " Bash pipefail is on. Continue from existing files. Inspect relevant source, tests and Git state together in one command."
      + " Prefer local_apply_patch with verify for focused edits. Reuse passing checks while inputs are unchanged.",
  };
  return {
    id: "local-bash-tools",
    version: "1",
    contributes: [toolServices.scoped],
    activate(host) {
      const scratch = new Map<string, { root: string; lastRun?: string }>();
      let inventory: Awaited<ReturnType<typeof inspectLocalEnvironment>>;
      host.onDispose(() => {
        if (!configured) for (const { root } of scratch.values()) rmSync(root, { force: true, recursive: true });
        scratch.clear();
      });
      const provider: ScopedToolProvider = {
        isolatedWorkspace: !configured && ["linux", "darwin"].includes(process.platform),
        implementation: { id: "dsh-local-bash", version: conversations ? "conversation-1" : "1" },
        timeoutMs: () => 75_000,
        definitions: scope => [
          { definition: conversations && privateChat(scope) ? chatShell : localBash, binding: "local_bash" },
          { definition: exportLocalFile, binding: "export_local_file" },
          ...(privateChat(scope) ? [{ definition: localPatch, binding: localPatch.name }] : []),
        ],
        async execute(tool, parameters, context) {
          const { signal, runId } = context;
          signal.throwIfAborted();
          const key = configured ? "configured" : conversations && privateChat(context)
            ? JSON.stringify(["chat", context.appId, context.userId, context.botId, context.conversationId, context.workspaceGeneration])
            : JSON.stringify(["run", runId]);
          const previous = scratch.get(key);
          if (tool.definition.name === exportLocalFile.name) {
            if (typeof parameters.path !== "string" || !parameters.path) {
              return exportFailure("invalid_request", "Supply the relative path of a file in the local_bash workspace.");
            }
            const name = typeof parameters.name === "string" ? parameters.name.trim() : basename(parameters.path);
            if (!validDownloadName(name)) {
              return exportFailure("invalid_name", "Use a download filename of 1–120 characters without directories.");
            }
            const workspaceRoot = configured || previous?.root;
            if (!workspaceRoot) {
              return exportFailure("file_unavailable", "No local_bash workspace exists for this run yet. Create the file with local_bash first.");
            }
            const file = readWorkspaceFile(workspaceRoot, parameters.path);
            if (!("bytes" in file)) return exportFailure(file.status, file.next);
            signal.throwIfAborted();
            return {
              content: JSON.stringify({ status: "exported", delivered: true, name, size_bytes: file.bytes.byteLength,
                note: "The file is attached to this conversation as a downloadable artifact." }),
              artifact: { name, mediaType: exportMediaType(name, file.bytes), bytes: file.bytes },
            };
          }
          const mode = parameters.mode === undefined ? "workspace-write" : parameters.mode;
          if (typeof mode !== "string" || !modes.has(mode as LocalBashMode)) {
            return {
              content: JSON.stringify({
                status: "invalid_request",
                next: "Set mode to read-only or workspace-write.",
              }),
            };
          }
          const patch = tool.definition.name === localPatch.name;
          const verify = patch ? parameters.verify : undefined;
          if (patch && (!privateChat(context) || typeof parameters.patch !== "string" || !parameters.patch.trim()
            || parameters.patch.length > 32_000 || parameters.patch.includes("\0")
            || Object.keys(parameters).some(key => key !== "patch" && key !== "verify"))) {
            return { content: JSON.stringify({ status: "invalid_request", next: "Supply a text patch in a private project workspace." }) };
          }
          if (verify !== undefined && (typeof verify !== "string" || !verify.trim() || verify.includes("\0")
            || verify.length > localBash.parameters.properties.command.maxLength)) {
            return { content: JSON.stringify({ status: "invalid_request", next: "Supply a nonempty verify command up to 12,000 characters." }) };
          }
          if (!patch && (tool.definition.name !== localBash.name || typeof parameters.command !== "string")) {
            return {
              content: JSON.stringify({
                status: "invalid_request",
                next: "Supply a Bash command up to 12,000 characters.",
              }),
            };
          }
          const entry = previous ?? { root: configured || defaultLocalWorkspace({}) };
          if (!previous) scratch.set(key, entry);
          const first = entry.lastRun !== runId;
          if (first) inventory ??= await inspectLocalEnvironment(entry.root, signal);
          const editOrCommand = patch
            ? await applyLocalPatch(entry.root, parameters.patch as string, signal)
            : await runLocalBash({
              command: parameters.command as string, workspaceRoot: entry.root,
              privateWorkspace: true, pipefail: conversations && privateChat(context), mode: mode as LocalBashMode, signal,
            });
          const applied = editOrCommand.status === "completed" && editOrCommand.exitCode === 0;
          const result = verify && applied
            ? await runLocalBash({
              command: verify, workspaceRoot: entry.root, privateWorkspace: true, pipefail: true, mode: "workspace-write", signal,
            })
            : editOrCommand;
          const verification = verify ? { patchApplied: applied } : {};
          if (editOrCommand.status !== "completed") return { content: shellReceipt({ ...result, ...verification }) };
          entry.lastRun = runId;
          return { content: shellReceipt({
            ...result, ...verification, workspace: previous ? "resumed" : configured ? "configured" : "created",
            ...(first && inventory && { environment: inventory }),
          }) };
        },
      };
      host.contribute(toolServices.scoped, provider);
    },
  };
}

export { localBash as localBashToolDefinition, exportLocalFile as exportLocalFileToolDefinition };

// Budget the escaped envelope in bytes, including truncation metadata. Keep
// both channels useful when a verbose command also emits diagnostics.
export function shellReceipt(result: Awaited<ReturnType<typeof runLocalBash>> & {
  patchApplied?: boolean;
  workspace?: "created" | "configured" | "resumed";
  environment?: Awaited<ReturnType<typeof inspectLocalEnvironment>>;
}): string {
  const { stdout, stderr, truncation, ...metadata } = result;
  const encode = (out: string, err: string) => JSON.stringify({
    ...metadata, ...(metadata.next && { next: metadata.next + " " + networkHint }), stdout: out, stderr: err,
    truncation: {
      stdout: out !== stdout || !!truncation?.stdout,
      stderr: err !== stderr || !!truncation?.stderr,
    },
  });
  const full = encode(stdout, stderr);
  if (Buffer.byteLength(full) <= 128_000) return full;
  // Slice the original strings directly. Expanding long logs to per-character
  // arrays and joining them on each budget probe is expensive.
  const preview = (text: string, length: number) => {
    if (length >= text.length) return text;
    const half = Math.floor(length / 2);
    const split = (index: number) => {
      const code = text.charCodeAt(index);
      return code >= 0xdc00 && code <= 0xdfff;
    };
    const end = split(half) ? half - 1 : half;
    const start = text.length - half;
    return text.slice(0, end) + omittedOutput + text.slice(split(start) ? start + 1 : start);
  };
  let low = 0;
  let high = Math.max(stdout.length, stderr.length);
  let receipt = encode("", "");
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    const candidate = encode(preview(stdout, mid), preview(stderr, mid));
    if (Buffer.byteLength(candidate) > 128_000) high = mid - 1;
    else {
      receipt = candidate;
      low = mid;
    }
  }
  return receipt;
}
