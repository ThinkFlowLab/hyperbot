import { runLocalBash } from "./local.js";

// Probe the same private mount namespace as the model. Never inspect the host
// PATH, run a project executable, or copy paths and version strings into prompts.
const programs = [
  "ls", "find", "grep", "rg", "git", "patch", "diff", "sed", "awk", "mawk", "jq", "unzip",
  "python", "python3", "pip", "pip3", "pytest", "node", "npm", "pnpm", "make", "gcc", "cargo",
];
const probe = `for tool in ${programs.join(" ")}; do
  if type -P "$tool" >/dev/null; then echo "$tool"; fi
done`;

export async function inspectLocalEnvironment(workspaceRoot: string, signal: AbortSignal) {
  const result = await runLocalBash({
    workspaceRoot, signal, command: probe, mode: "read-only", privateWorkspace: true, timeoutMs: 3000,
  });
  if (result.status !== "completed" || result.exitCode !== 0) return undefined;
  const found = new Set(result.stdout.split("\n"));
  return {
    available: programs.filter(name => found.has(name)),
    missing: programs.filter(name => !found.has(name)),
  };
}
