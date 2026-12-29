import { runLocalBash } from "./local.js";

// Probe the same private mount namespace as the model. Never inspect the host
// PATH, run a project executable, or copy paths and version strings into prompts.
const programs = [
  "ls", "find", "grep", "rg", "git", "patch", "diff", "sed", "awk", "mawk", "jq", "unzip",
  "python", "python3", "pip", "pip3", "pytest", "node", "npm", "pnpm", "make", "gcc", "cargo",
];
// A launcher on PATH (notably /usr/bin/python3 on macOS) can fail at startup.
// Isolated mode excludes workspace modules and user site packages.
const probe = `SHELL_PYTHON=
for tool in ${programs.join(" ")}; do
  type -P "$tool" >/dev/null || continue
  case "$tool" in
    python|python3)
      if ! marker=$("$tool" -I -B -c 'print("python-ready")' 2>/dev/null) || [ "$marker" != python-ready ]; then
        echo "$tool:unusable"
        continue
      fi
      SHELL_PYTHON=$tool
      ;;
  esac
  echo "$tool"
done
if [ -n "$SHELL_PYTHON" ] &&
   marker=$(OPENBLAS_NUM_THREADS=1 "$SHELL_PYTHON" -I -B -c 'import numpy; print("numpy-ready")' 2>/dev/null) &&
   [ "$marker" = numpy-ready ]; then
  echo numpy-ready
fi`;

export async function inspectLocalEnvironment(workspaceRoot: string, signal: AbortSignal) {
  const result = await runLocalBash({
    workspaceRoot, signal, command: probe, mode: "read-only", privateWorkspace: true, timeoutMs: 3000,
  });
  if (result.status !== "completed" || result.exitCode !== 0) return undefined;
  const found = new Set(result.stdout.split("\n"));
  const python = found.has("python3") ? "python3" : found.has("python") ? "python" : undefined;
  const numpy = found.has("numpy-ready");
  return {
    available: programs.filter(name => found.has(name)),
    missing: programs.filter(name => !found.has(name) && !found.has(name + ":unusable")),
    unusable: programs.filter(name => found.has(name + ":unusable")),
    python: {
      command: python ?? null,
      ...(python && { numpy }),
      ...(!numpy && { next: "If needed, use sandbox_python or sandbox_bash when offered. "
        + "The operator can run pnpm setup:local-python and restart Hyperbot for offline Python with NumPy." }),
    },
  };
}
