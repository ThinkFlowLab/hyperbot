"""Runs inside the isolated container. The host never imports user code."""

import base64
import json
import os
from pathlib import Path
import re
import shutil
import stat
import subprocess
import sys
import time
import zipfile
import zlib


ROOT = Path("/work")
INPUTS = ROOT / "inputs"
OUTPUT = ROOT / "output"
filename = re.compile(r"[A-Za-z0-9][A-Za-z0-9 _.()-]{0,119}\Z")


def valid_name(value):
    return isinstance(value, str) and filename.fullmatch(value)


def preview(fd, budget):
    """Keep the command context and final diagnostic without loading the entire log."""
    size = fd.seek(0, os.SEEK_END)
    fd.seek(0)
    if size <= budget:
        return fd.read(budget).decode("utf-8", errors="replace")
    half = budget // 2
    head = fd.read(half).decode("utf-8", errors="replace")
    fd.seek(size - half)
    tail = fd.read(half).decode("utf-8", errors="replace")
    return f"{head}\n[... {size - budget} bytes omitted ...]\n{tail}"


def prepare_workspace(archive, env, deadline):
    project = ROOT / "project"
    try:
        project.mkdir()
        with zipfile.ZipFile(archive) as source:
            entries = source.infolist()
            if len(entries) > 20000 or sum(item.file_size for item in entries) > 128 * 1024 * 1024:
                raise ValueError("ZIP exceeds 20,000 entries or 128 MiB expanded.")
            for item in entries:
                # Never restore links, device nodes, ownership or repository metadata.
                parts = item.filename.removesuffix("/").split("/")
                kind = stat.S_IFMT(item.external_attr >> 16)
                if (item.orig_filename != item.filename or "\\" in item.filename or len(parts) > 64
                        or any(name in ("", ".", "..") or name.lower() == ".git" for name in parts)
                        or kind not in (0, stat.S_IFDIR if item.is_dir() else stat.S_IFREG)
                        or item.flag_bits & 1 or item.compress_type not in (zipfile.ZIP_STORED, zipfile.ZIP_DEFLATED)):
                    raise ValueError("ZIP must contain plain files and directories without Git metadata.")
                target = project.joinpath(*parts)
                if item.is_dir():
                    target.mkdir(parents=True, exist_ok=True)
                    continue
                target.parent.mkdir(parents=True, exist_ok=True)
                with source.open(item) as src, target.open("xb") as dest:
                    shutil.copyfileobj(src, dest, length=65536)
                if item.create_system == 3 and item.external_attr >> 16 & 0o111:
                    target.chmod(0o755)
    except (OSError, EOFError, RuntimeError, zipfile.BadZipFile, zlib.error, UnicodeError) as error:
        raise ValueError("Cannot expand ZIP. Check encoding, compression and duplicate paths.") from error

    if not shutil.which("git", path=env["PATH"]):
        raise ValueError("Git unavailable. Rebuild the default Docker sandbox image.")
    # Use an empty template and no hooks, including for archives from untrusted sources.
    for args in (["init", "--quiet", "--template="], ["add", "-f", "-A"],
                 ["-c", "user.name=Sandbox", "-c", "user.email=sandbox@example.invalid",
                  "commit", "--quiet", "--allow-empty", "-m", "Original files"]):
        git = subprocess.run(["git", "-c", "core.hooksPath=/dev/null", *args],
                             env=env, cwd=project, timeout=deadline - time.monotonic(),
                             stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        if git.returncode:
            raise ValueError("Cannot create Git baseline. Check the ZIP or stage the files manually.")
    return project


def main():
    request = json.load(sys.stdin)
    mode = sys.argv[4] if len(sys.argv) > 4 else None
    bash = request.get("language") == "bash"
    script = ROOT / ("task.sh" if bash else "task.py")
    if mode == "resumed":
        # Rebuild staging paths from authorized bytes. Never follow a link
        # or return a previous call's output as a new artifact.
        for path in (INPUTS, OUTPUT, script, ROOT / "stdout", ROOT / "stderr"):
            if path.is_symlink() or not path.is_dir():
                path.unlink(missing_ok=True)
            else:
                shutil.rmtree(path)
    INPUTS.mkdir()
    OUTPUT.mkdir()
    paths = {}
    for index, member in enumerate(request.pop("inputs"), start=1):
        name = member["name"]
        if not valid_name(name):
            raise ValueError("Invalid input name")
        path = INPUTS / name
        path.write_bytes(base64.b64decode(member["data"], validate=True))
        paths[f"HB_INPUT_{index}"] = str(path)
    script.write_text(request["code"], encoding="utf-8")
    command = ["/bin/bash", "--noprofile", "--norc"] if bash else [sys.executable, "-I"]
    env = {"PATH": os.pathsep.join((str(Path(sys.executable).parent), os.defpath)), "LANG": "C.UTF-8"}
    # Only paths staged from this call's authorized inputs. Rebuild even on
    # task workspace reuse so changed order and cleared inputs take effect.
    if not bash:
        env.update(paths)
    # Same-second, same-length edits can otherwise reuse timestamp-based bytecode.
    if mode:
        if bash:
            env["PYTHONDONTWRITEBYTECODE"] = "1"
        else:
            command.append("-B")
    development = bash and sys.argv[2:3] == ["developer"]
    if development:
        home = ROOT / ".home"
        if home.is_symlink():
            raise ValueError("Invalid task home")
        home.mkdir(mode=0o700, exist_ok=mode == "resumed")
        if mode:
            env["HB_WORKSPACE"] = mode
        env.update(paths, HB_OUTPUT_DIR=str(OUTPUT), HOME=str(home), TMPDIR=str(ROOT), GIT_TERMINAL_PROMPT="0", PNPM_MAX_WORKERS="1",
                   npm_config_audit="false", npm_config_fund="false", PIP_DISABLE_PIP_VERSION_CHECK="1")
        if sys.argv[3:4] == ["cn"]:
            env.update(npm_config_registry="https://registry.npmmirror.com/",
                       pnpm_config_registry="https://registry.npmmirror.com/",
                       PIP_INDEX_URL="https://pypi.tuna.tsinghua.edu.cn/simple")
    if sys.argv[1:2] == ["bridge"]:
        # Honor Docker client proxy configuration without inheriting the image environment.
        for key in ("http_proxy", "https_proxy", "no_proxy"):
            for name in (key, key.upper()):
                if name in os.environ:
                    env[name] = os.environ[name]
    with (ROOT / "stdout").open("w+b") as stdout, (ROOT / "stderr").open("w+b") as stderr:
        try:
            cwd = ROOT
            deadline = time.monotonic() + (90 if development else 14)
            if "workspaceZip" in request:
                index = request["workspaceZip"]
                if not development or type(index) is not int or not 1 <= index <= len(paths):
                    return {"status": "completed", "exitCode": 2, "stdout": "", "stderr": "Invalid ZIP input index."}
                try:
                    if mode == "resumed":
                        cwd = ROOT / "project"
                        if cwd.is_symlink() or not cwd.is_dir():
                            raise ValueError("The project directory was removed or replaced.")
                    else:
                        cwd = prepare_workspace(paths[f"HB_INPUT_{index}"], env, deadline)
                except ValueError as error:
                    return {"status": "completed", "exitCode": 2, "stdout": "", "stderr": str(error)}
            process = subprocess.run(
                [*command, str(script)], cwd=cwd, timeout=deadline - time.monotonic(), stdin=subprocess.DEVNULL,
                stdout=stdout, stderr=stderr, env=env,
            )
        except subprocess.TimeoutExpired:
            result = {"status": "timed_out", "exitCode": None}
        else:
            result = {"status": "completed", "exitCode": process.returncode}
        result.update(stdout=preview(stdout, 16_000), stderr=preview(stderr, 6_000))
    if mode:
        result["workspace"] = mode
    name = request.get("output")
    if result["exitCode"] == 0 and valid_name(name):
        try:
            directory = os.open(OUTPUT, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
            try:
                options = os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK
                with os.fdopen(os.open(name, options, dir_fd=directory), "rb") as file:
                    details = os.fstat(file.fileno())
                    if stat.S_ISREG(details.st_mode) and details.st_nlink == 1:
                        limit = request["outputLimit"]
                        result["outputSize"] = details.st_size
                        if details.st_size <= limit:
                            data = file.read(limit + 1)
                            result["outputSize"] = len(data)
                            if len(data) <= limit:
                                result["file"] = base64.b64encode(data).decode("ascii")
            finally:
                os.close(directory)
        except OSError:
            pass
    return result


if __name__ == "__main__":
    print(json.dumps(main()))
