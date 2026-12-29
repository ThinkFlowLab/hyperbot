import { existsSync, readlinkSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { join, sep } from "node:path";

// Only the dedicated, operator-installed distribution can extend the system
// path. Never expose the Worker venv, a Homebrew prefix or the host PATH.
function shellPython(workspace: string): string | undefined {
  try {
    const home = realpathSync(homedir());
    const prefix = join(home, ".local", "share", "hyperbot", "shell-python");
    if (prefix.includes(":") || prefix === workspace || prefix.startsWith(workspace + sep)
      || workspace.startsWith(prefix + sep) || realpathSync(prefix) !== prefix) return;
    if (realpathSync(join(prefix, "commands", "python3")) !== join(prefix, "bin", "python3.12")) return;
    return prefix;
  } catch {
    return undefined;
  }
}

// Debian's awk link crosses /etc, which is deliberately outside the sandbox.
// Recreate only that link to a binary already visible under /usr/bin.
function awkLink(): string[] {
  try {
    const link = readlinkSync("/usr/bin/awk");
    const target = realpathSync("/usr/bin/awk");
    if (link === "/etc/alternatives/awk" && target.startsWith("/usr/bin/")) return ["--symlink", target, link];
  } catch { /* awk may be a regular file or absent. */ }
  return [];
}

// DSH selects and probes the OS runner. Its standard write fence intentionally
// permits host reads. Model commands also need private reads and no network.
export function privateShell(argv: string[], root: string, writable: boolean): string[] {
  const python = shellPython(root);
  if (process.platform === "darwin" && argv[0] === "sandbox-exec" && argv[1] === "-p" && argv[3] === "--") {
    const workspace = "(subpath " + JSON.stringify(root) + ")";
    const profile = [
      "(version 1)(deny default)(allow process-exec process-fork sysctl-read)",
      '(allow file-read* (literal "/") (subpath "/bin") (subpath "/usr/bin")',
      '(subpath "/usr/lib") (subpath "/System") (literal "/dev/null")', workspace,
      ...(python ? ["(subpath " + JSON.stringify(python) + ")"] : []), ")",
      '(allow file-write* (literal "/dev/null")', writable ? workspace : "", ")",
    ];
    const env = python ? ["/usr/bin/env", "PATH=" + python + "/commands:/usr/bin:/bin"] : [];
    return ["/usr/bin/sandbox-exec", "-p", profile.join(" "), "--", ...env, ...argv.slice(4)];
  }
  if (process.platform === "linux" && argv[0] === "bwrap" && argv.includes("--")) {
    const system = ["/bin", "/usr/bin", "/usr/lib", "/usr/lib64", "/lib", "/lib64"]
      .filter(path => existsSync(path)).flatMap(path => ["--ro-bind", path, path]);
    const runtime = python ? ["--ro-bind", python, "/opt/hyperbot-python",
      "--setenv", "PATH", "/opt/hyperbot-python/commands:/usr/bin:/bin"] : [];
    // Keep temporary projects outside the checkout so they cannot inherit
    // its configuration. Bind the checkout last, as it can live under /tmp.
    const scratch = writable ? ["--size", "268435456", "--tmpfs", "/tmp", "--setenv", "TMPDIR", "/tmp"] : [];
    return ["bwrap", "--unshare-all", "--die-with-parent", "--new-session", "--dev", "/dev",
      ...system, ...awkLink(), ...runtime, ...scratch, writable ? "--bind" : "--ro-bind", root, root, "--chdir", root,
      ...argv.slice(argv.indexOf("--"))];
  }
  throw new Error("Private local_bash requires macOS Seatbelt or Linux bubblewrap.");
}
