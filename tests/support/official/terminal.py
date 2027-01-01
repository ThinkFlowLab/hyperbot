"""Portable Python subset. Isolate each workspace, install tests only after the final answer."""
import json
import os
import subprocess as sp
import sys
import uuid
from pathlib import Path

root = Path(os.environ["OFFICIAL_ROOT"])
ids = ["cancel-async-tasks", "log-summary-date-ranges", "regex-log", "regex-chess"]
if sys.argv[-1] == "list":
    print(json.dumps(ids))
    sys.exit()


def docker(*args, check=True, capture=False):
    return sp.run(["docker", *args], check=check, timeout=100, stdin=sp.DEVNULL,
                  stdout=sp.PIPE if capture else sp.DEVNULL, stderr=sp.STDOUT)


name = None
try:
    for line in sys.stdin:
        message = json.loads(line)
        if "start" in message:
            task = message["start"]
            assert task in ids
            folder = root / "terminal-bench-2" / task
            name = "tb-" + uuid.uuid4().hex
            docker("run", "-d", "--rm", "--name", name, "--network=none", "--cap-drop=ALL",
                   "--security-opt=no-new-privileges", "--pids-limit=128", "--memory=1g", "--cpus=1",
                   "--tmpfs", "/app:mode=1777", "-w", "/app", "-e", "PYTHONPATH=/deps",
                   "-v", f"{root}/verifier:/deps:ro", "--user", f"{os.getuid()}:{os.getgid()}",
                   "python:3.12-slim", "sleep", "900")
            if task == "regex-chess":
                # docker cp can target the layer beneath a running tmpfs.
                docker("exec", name, "python", "-c",
                       "import pathlib,sys; pathlib.Path('check.py').write_text(sys.argv[1])",
                       (folder / "environment/check.py").read_text())
                docker("exec", name, "test", "-s", "/app/check.py")
            if task == "log-summary-date-ranges":
                docker("exec", name, "python", "-c", (folder / "environment/log_generator_deterministic.py").read_text())
            result = dict(prompt=(folder / "instruction.md").read_text(),
                          help="Run bash commands in /app. Files persist. Network is disabled. Verify the deliverables before replying.")
        elif "grade" in message:
            docker("cp", "-a", str(folder / "tests"), name + ":/tests")
            if task == "cancel-async-tasks":
                docker("exec", name, "cp", "/tests/test.py", "/app/test.py")
            code = docker("exec", name, "timeout", "80", "python", "-m", "pytest",
                          "-p", "no:cacheprovider", "/tests/test_outputs.py", check=False).returncode
            if code not in (0, 1):
                raise RuntimeError("Verifier unavailable")
            result = {"passed": code == 0}
            docker("stop", "-t", "1", name)
            name = None
        else:
            proc = docker("exec", name, "timeout", "-k", "2", "40", "bash", "-c",
                          'ulimit -f 65536; (bash -c "$1") 2>&1 | head -c 9800; exit "${PIPESTATUS[0]}"',
                          "task", message["command"], check=False, capture=True)
            result = f"Exit {proc.returncode}\n" + proc.stdout.decode(errors="replace")
        print(json.dumps(result), flush=True)
finally:
    if name:
        docker("stop", "-t", "1", name, check=False)
