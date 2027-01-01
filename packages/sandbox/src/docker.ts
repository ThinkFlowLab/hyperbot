import { execFile, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { promisify } from "node:util";
import type { SandboxRequest, SandboxResult, SandboxRunner } from "./index.js";
import { Workspaces } from "./workspaces.js";
import { outputLimit } from "./output.js";
import { parsePackages, type SandboxPackages } from "./packages.js";

const exec = promisify(execFile);
const defaultSandboxImage = "hyperbot-sandbox:python3.12";

type DockerStage = "inspect" | "create" | "start" | "receipt";
type DockerReason = "command_failed" | "timeout" | "missing_cli" | "invalid_image" | "invalid_receipt" | "size_limit";

// Keep CLI arguments, process errors and untrusted response bytes out of receipts.
export class DockerFailure extends Error {
  readonly diagnostic;
  constructor(stage: DockerStage, reason: DockerReason, started: number) {
    super("Docker sandbox unavailable");
    this.diagnostic = { stage, reason, elapsedMs: Math.round(performance.now() - started) };
  }
}

function commandFailure(stage: DockerStage, started: number, error: unknown) {
  const failure = error as { code?: string; killed?: boolean };
  const reason = failure.code === "ENOENT" ? "missing_cli"
    : failure.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER" ? "size_limit"
    : failure.killed || failure.code === "ETIMEDOUT" ? "timeout" : "command_failed";
  return new DockerFailure(stage, reason, started);
}

async function installedImage(cli: string, image: string, signal?: AbortSignal): Promise<string> {
  const started = performance.now();
  const { stdout } = await exec(cli, ["image", "inspect", "--format", "{{.Id}}", image], {
    signal, timeout: 5000, maxBuffer: 1024,
  });
  const id = stdout.trim();
  if (!/^sha256:[a-f0-9]{64}$/.test(id)) throw new DockerFailure("inspect", "invalid_image", started);
  return id;
}

export async function hasDefaultSandboxImage(cli = "docker"): Promise<boolean> {
  return installedImage(cli, defaultSandboxImage).then(() => true, () => false);
}

// A runner owns its CLI, mirror and in-flight builds. Only the normalized
// recipe can be shared. Task input and execution never enter this map.
function packageImages(cli: string, mirror: string) {
  interface Build { controller: AbortController; image: Promise<string>; users: number }
  const pending = new Map<string, Build>();
  return async (base: string, packages: SandboxPackages, signal: AbortSignal) => {
    signal.throwIfAborted();
    const key = JSON.stringify([base, packages.apt, packages.pip]);
    let build = pending.get(key);
    if (!build) {
      const controller = new AbortController();
      const image = imageWithPackages(cli, base, packages, controller.signal, mirror);
      build = { controller, image, users: 0 };
      pending.set(key, build);
    }
    const current = build;
    current.users++;
    try {
      return await new Promise<string>((resolve, reject) => {
        const cancel = () => reject(signal.reason);
        signal.addEventListener("abort", cancel, { once: true });
        current.image.then(resolve, reject).finally(() => signal.removeEventListener("abort", cancel));
      });
    } finally {
      if (--current.users === 0) {
        pending.delete(key);
        current.controller.abort();
      }
    }
  };
}

// Build only from validated package names. No task code, attachments, or host files enter the build context.
async function imageWithPackages(cli: string, base: string, packages: SandboxPackages, signal: AbortSignal, mirror: string) {
  const baseTag = `hyperbot-sandbox-base:${base.slice(7)}`;
  const recipe = [`FROM ${baseTag}`];
  if (packages.apt.length) recipe.push(`RUN apt-get update && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends ${packages.apt.join(" ")} && rm -rf /var/lib/apt/lists/*`);
  if (packages.pip.length) recipe.push(`RUN python -m pip --isolated --disable-pip-version-check install --index-url ${mirror === "cn" ? "https://pypi.tuna.tsinghua.edu.cn/simple" : "https://pypi.org/simple"} --no-cache-dir --only-binary=:all: ${packages.pip.join(" ")}`);
  const dockerfile = recipe.join("\n") + "\n";
  const tag = "hyperbot-sandbox-deps:" + createHash("sha256").update(dockerfile).digest("hex");
  try { return await installedImage(cli, tag, signal); }
  catch { signal.throwIfAborted(); }

  await exec(cli, ["image", "tag", base, baseTag], { timeout: 5000, signal });
  const build = exec(cli, ["build", "--progress=plain", "-t", tag, "-"], {
    signal, timeout: 110_000, maxBuffer: 8 * 1024 * 1024,
  });
  build.child.stdin?.on("error", () => {});
  build.child.stdin?.end(dockerfile);
  await build;
  return installedImage(cli, tag, signal);
}

export interface DockerSandboxOptions {
  cli?: string;
  image?: string;
  /** Server setting. Only "bridge" (default) and "none" are accepted. */
  network?: string;
  /** Server-selected package indexes. Tasks cannot change the image build source. */
  packageMirror?: string;
}

export async function dockerPythonRunner({ cli = "docker", image = defaultSandboxImage, network = "bridge", packageMirror = "default" }: DockerSandboxOptions): Promise<SandboxRunner> {
  if (packageMirror !== "default" && packageMirror !== "cn") throw new Error("HYPERBOT_SANDBOX_PACKAGE_MIRROR must be default or cn");
  if (network !== "none" && network !== "bridge") throw new Error("HYPERBOT_SANDBOX_NETWORK must be none or bridge");
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._:/@-]{0,254}$/.test(image)) throw new Error("Specify an installed Python sandbox image");
  const launcher = await readFile(new URL("../runner/python.py", import.meta.url), "utf8");
  const prepareImage = packageImages(cli, packageMirror);
  const remove = async (name: string) => {
    await exec(cli, ["rm", "-f", name], { timeout: 10_000, maxBuffer: 4096 }).catch(() => undefined);
  };
  const workspaces = new Workspaces(remove);
  // One bounded pool, separate filesystems and resource limits for each language.
  const workspaceKey = (runId: string, language: "bash" | "python") => JSON.stringify([runId, language]);
  const runnerId = network === "bridge" ? "docker-python-bridge" : "docker-python";
  return {
    id: packageMirror === "cn" ? runnerId + "-cn" : runnerId,
    toolTimeoutMs: { bash: 120_000, packages: 235_000 },
    ephemeralWorkspace: true, supportsNetwork: network === "bridge",
    supportsBash: true,
    supportsDeveloperTools: image === defaultSandboxImage,
    pythonPathVariables: true,
    bashPathVariables: image === defaultSandboxImage,
    supportsZipWorkspace: image === defaultSandboxImage,
    supportsTaskWorkspace: image === defaultSandboxImage,
    supportsPythonWorkspace: image === defaultSandboxImage,
    closeWorkspaces: () => workspaces.close(),
    workspaceSelection: (runId, attempt, language = "bash") => workspaces.selection(workspaceKey(runId, language), attempt),
    supportsPackages: image === defaultSandboxImage,
    async run(request, signal) {
      const inspecting = performance.now();
      let imageId = await installedImage(cli, image, signal).catch(error => {
        signal.throwIfAborted();
        if (error instanceof DockerFailure) throw error;
        throw commandFailure("inspect", inspecting, error);
      });
      const { packages, taskWorkspace, ...task } = request;
      if (packages !== undefined) {
        const validated = parsePackages(packages);
        if (!validated || image !== defaultSandboxImage) throw new Error("Unsupported sandbox package request");
        if (validated.apt.length || validated.pip.length) {
          try { imageId = await prepareImage(imageId, validated, signal); }
          catch (error) {
            signal.throwIfAborted();
            const failure = error as { stderr?: string; killed?: boolean };
            const diagnostic = failure.stderr?.split("\n").filter(line =>
              /(?:ERROR:|E: |Could not |Unable to )/.test(line)).slice(0, 3).join("\n").slice(0, 2000);
            return { status: "package_install_failed", exitCode: null, stdout: "",
              stderr: failure.killed ? "Package installation timed out" : diagnostic || "Could not prepare the requested packages" };
          }
        }
      }
      const development = task.language === "bash" && image === defaultSandboxImage;
      const memory = development ? "1024m" : "160m";
      const args = ["-I", "-c", launcher, network, development ? "developer" : "standard", packageMirror];
      const create = async (name: string, keep: boolean) => {
        const started = performance.now();
        await exec(cli, [
          "create", ...(keep ? ["--rm"] : ["-i"]), "--name", name, "--pull=never", `--network=${network}`, "--read-only",
          "--tmpfs", "/tmp:rw,nosuid,nodev,noexec,size=16m,mode=1777",
          "--tmpfs", `/work:rw,nosuid,nodev,noexec,size=${development ? "512m" : "32m"},mode=1777,uid=10001,gid=10001`, `--memory=${memory}`,
          `--memory-swap=${memory}`, "--cpus=1", development ? "--pids-limit=64" : "--pids-limit=24", "--cap-drop=ALL",
          "--security-opt=no-new-privileges", "--user=10001:10001", "--workdir=/work",
          "--entrypoint=python3", imageId, ...(keep ? ["-I", "-c", "import time; time.sleep(3600)"] : args),
        // Cold VFS checkouts can spend over 20s copying the developer image.
        // Keep the outer tool deadline and caller cancellation authoritative.
        ], { timeout: development ? 60_000 : image === defaultSandboxImage ? 20_000 : 8000, maxBuffer: 2048, signal }).catch(error => {
          throw commandFailure("create", started, error);
        });
        signal.throwIfAborted();
      };
      if (taskWorkspace) {
        if (!taskWorkspace.runId || image !== defaultSandboxImage || (!development && task.workspaceZip !== undefined)) {
          throw new Error("Unsupported task workspace");
        }
        const scope = { ...taskWorkspace, runId: workspaceKey(taskWorkspace.runId, task.language ?? "python") };
        const fingerprint = createHash("sha256").update(JSON.stringify([
          imageId, taskWorkspace.attempt, taskWorkspace.artifactIds, task.inputs, task.workspaceZip,
        ])).digest("hex");
        return workspaces.execute(scope, fingerprint, signal, async (name, resume) => {
          if (!resume) {
            await create(name, true);
            await exec(cli, ["start", name], { timeout: 10_000, signal });
          }
          const result = await runContainer(cli, ["exec", "-i", name, "python3", ...args,
            resume ? "resumed" : "created"], task, signal, development ? 100_000 : 24_000);
          // Keep the filesystem only. Do not retain background processes.
          const check = "import os; print(sorted(int(p) for p in os.listdir('/proc') if p.isdigit() and int(p) != os.getpid()))";
          const { stdout } = await exec(cli, ["exec", name, "python3", "-I", "-c", check],
            { timeout: 5000, signal, maxBuffer: 1024 });
          if (stdout.trim() !== "[1]") delete result.workspace;
          return result;
        });
      }
      const name = `hyperbot-sandbox-${randomUUID()}`;
      try {
        await create(name, false);
        return await runContainer(cli, ["start", "-a", "-i", name], task, signal, development ? 100_000 : 24_000);
      } finally {
        await remove(name);
      }
    },
  };
}

function runContainer(cli: string, args: string[], input: SandboxRequest, signal: AbortSignal, timeout: number): Promise<SandboxResult> {
  // Base64 expansion plus JSON-escaped stdout and stderr. The decoded artifact is validated by the plugin.
  const limit = outputLimit(input.output);
  const maxReceipt = 4 * Math.ceil(limit / 3) + 6 * (16_000 + 6_000) + 2048;
  const started = performance.now();
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(timeout)]);
  return new Promise((resolve, reject) => {
    const child = spawn(cli, args, { signal: deadline, stdio: ["pipe", "pipe", "ignore"] });
    const output: Buffer[] = [];
    let bytes = 0;
    child.stdout.on("data", (chunk: Buffer) => {
      bytes += chunk.length;
      if (bytes > maxReceipt) child.kill("SIGKILL");
      else output.push(chunk);
    });
    child.stdin.on("error", () => {});
    child.once("error", error => reject(signal.aborted ? signal.reason : deadline.aborted
      ? new DockerFailure("start", "timeout", started) : commandFailure("start", started, error)));
    child.once("close", code => {
      if (bytes > maxReceipt) return reject(new DockerFailure("receipt", "size_limit", started));
      if (code !== 0) return reject(new DockerFailure("start", "command_failed", started));
      try {
        const reply: SandboxResult = JSON.parse(Buffer.concat(output).toString("utf8"));
        if (!["completed", "timed_out"].includes(reply.status) || typeof reply.stdout !== "string"
          || typeof reply.stderr !== "string" || (reply.exitCode !== null && !Number.isInteger(reply.exitCode))
          || (reply.file !== undefined && typeof reply.file !== "string")
          || (reply.outputSize !== undefined && (!Number.isSafeInteger(reply.outputSize) || reply.outputSize < 0))) {
          throw new Error("Invalid sandbox receipt");
        }
        resolve(reply);
      } catch { reject(new DockerFailure("receipt", "invalid_receipt", started)); }
    });
    child.stdin.end(JSON.stringify({ ...input, outputLimit: limit }));
  });
}
