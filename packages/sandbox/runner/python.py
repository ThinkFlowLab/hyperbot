"""Runs inside the isolated container. The host never imports user code."""

import base64
import json
import os
from pathlib import Path
import re
import stat
import subprocess
import sys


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


def main():
    request = json.load(sys.stdin)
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
    bash = request.get("language") == "bash"
    script = ROOT / ("task.sh" if bash else "task.py")
    script.write_text(request["code"], encoding="utf-8")
    command = ["/bin/bash", "--noprofile", "--norc"] if bash else [sys.executable, "-I"]
    env = {"PATH": os.pathsep.join((str(Path(sys.executable).parent), os.defpath)), "LANG": "C.UTF-8"}
    development = bash and sys.argv[2:3] == ["developer"]
    if development:
        home = ROOT / ".home"
        home.mkdir(mode=0o700)
        env.update(paths, HB_OUTPUT_DIR=str(OUTPUT), HOME=str(home), TMPDIR=str(ROOT), GIT_TERMINAL_PROMPT="0", PNPM_MAX_WORKERS="1",
                   npm_config_audit="false", npm_config_fund="false", PIP_DISABLE_PIP_VERSION_CHECK="1")
        if sys.argv[3:] == ["cn"]:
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
            process = subprocess.run(
                [*command, str(script)], cwd=ROOT, timeout=90 if development else 14, stdin=subprocess.DEVNULL,
                stdout=stdout, stderr=stderr, env=env,
            )
        except subprocess.TimeoutExpired:
            result = {"status": "timed_out", "exitCode": None}
        else:
            result = {"status": "completed", "exitCode": process.returncode}
        result.update(stdout=preview(stdout, 16_000), stderr=preview(stderr, 6_000))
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
