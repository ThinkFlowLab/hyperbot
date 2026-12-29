import { existsSync, readlinkSync, realpathSync } from "node:fs";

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
  if (process.platform === "darwin" && argv[0] === "sandbox-exec" && argv[1] === "-p" && argv[3] === "--") {
    const workspace = "(subpath " + JSON.stringify(root) + ")";
    const profile = [
      "(version 1)(deny default)(allow process-exec process-fork sysctl-read)",
      '(allow file-read* (literal "/") (subpath "/bin") (subpath "/usr/bin")',
      '(subpath "/usr/lib") (subpath "/System") (literal "/dev/null")', workspace, ")",
      '(allow file-write* (literal "/dev/null")', writable ? workspace : "", ")",
    ];
    return ["/usr/bin/sandbox-exec", "-p", profile.join(" "), ...argv.slice(3)];
  }
  if (process.platform === "linux" && argv[0] === "bwrap" && argv.includes("--")) {
    const system = ["/bin", "/usr/bin", "/usr/lib", "/usr/lib64", "/lib", "/lib64"]
      .filter(path => existsSync(path)).flatMap(path => ["--ro-bind", path, path]);
    // Keep temporary projects outside the checkout so they cannot inherit
    // its configuration. Bind the checkout last, as it can live under /tmp.
    const scratch = writable ? ["--size", "268435456", "--tmpfs", "/tmp", "--setenv", "TMPDIR", "/tmp"] : [];
    return ["bwrap", "--unshare-all", "--die-with-parent", "--new-session", "--dev", "/dev",
      ...system, ...awkLink(), ...scratch, writable ? "--bind" : "--ro-bind", root, root, "--chdir", root,
      ...argv.slice(argv.indexOf("--"))];
  }
  throw new Error("Private local_bash requires macOS Seatbelt or Linux bubblewrap.");
}
