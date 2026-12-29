// Operator-only setup. Never install packages in response to a model request.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, renameSync, rmSync, symlinkSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

process.umask(0o077);
const parent = join(realpathSync(homedir()), ".local", "share", "hyperbot");
const target = join(parent, "shell-python");
mkdirSync(parent, { recursive: true });
if (parent.includes(":") || realpathSync(parent) !== parent) {
  throw new Error("The shell Python installation path cannot include symlinks or a colon.");
}

function verify(root) {
  if (realpathSync(root) !== root || realpathSync(join(root, "commands", "python3")) !== join(root, "bin", "python3.12")) {
    throw new Error("Invalid dedicated Python installation.");
  }
  execFileSync(join(root, "commands", "python3"), ["-I", "-B", "-c",
    "import numpy as np; assert np.arange(4).sum() == 6; print('Python ready with NumPy', np.__version__)"],
  { stdio: "inherit" });
}

if (existsSync(target)) {
  verify(target);
} else {
  const stage = mkdtempSync(join(parent, "python-setup-"));
  try {
    execFileSync("uv", ["python", "install", "--no-bin", "--install-dir", stage, "3.12"], { stdio: "inherit" });
    const [install] = readdirSync(stage, { withFileTypes: true })
      .filter(entry => entry.isDirectory() && entry.name.startsWith("cpython-3.12."));
    if (!install) throw new Error("uv did not install a standalone CPython 3.12 runtime.");
    const root = join(stage, install.name);
    execFileSync("uv", ["pip", "install", "--python", join(root, "bin", "python3"),
      "--target", join(root, "lib", "python3.12", "site-packages"),
      "--only-binary", ":all:", "--no-deps", "numpy==2.3.5"], { stdio: "inherit" });
    mkdirSync(join(root, "commands"));
    for (const name of ["python", "python3"]) symlinkSync("../bin/python3.12", join(root, "commands", name));
    verify(root);
    renameSync(root, target);
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
}
