"""Portable offline subset. Isolate each workspace, install tests only after the final answer."""
import io
import json
import os
import subprocess as sp
import sys
import tarfile
import uuid
from pathlib import Path

root = Path(os.environ["OFFICIAL_ROOT"])
ids = ["cancel-async-tasks", "log-summary-date-ranges", "regex-log", "regex-chess",
       "sqlite-db-truncate", "gcode-to-text", "raman-fitting", "schemelike-metacircular-eval",
       "llm-inference-batching-scheduler", "sparql-university", "largest-eigenval", "polyglot-c-py",
       "circuit-fibsqrt", "write-compressor", "large-scale-text-editing", "merge-diff-arc-agi-task",
       "path-tracing", "distribution-search", "chess-best-move", "multi-source-data-merger"]
if sys.argv[-1] == "list":
    print(json.dumps(ids))
    sys.exit()


# Drain after the preview so SIGPIPE cannot terminate the command or skip later writes.
COMMAND = 'ulimit -f 65536; (bash -c "$1") 2>&1 | { head -c 9801; cat >/dev/null; }; exit "${PIPESTATUS[0]}"'


def command_args(command, seconds=40):
    # TERM can end the pipeline leader before timeout sends its delayed KILL.
    # Stop the whole foreground process group at the command deadline.
    return ("timeout", "--signal=KILL", str(seconds), "bash", "-c", COMMAND, "task", command)


def output(proc):
    notice = "\n[Output truncated at 9800 bytes. Redirect to a file to inspect more.]" if len(proc.stdout) > 9800 else ""
    return f"Exit {proc.returncode}\n" + proc.stdout[:9800].decode(errors="replace") + notice


def docker(*args, check=True, capture=False):
    return sp.run(["docker", *args], check=check, timeout=100, stdin=sp.DEVNULL,
                  stdout=sp.PIPE if capture else sp.DEVNULL, stderr=sp.STDOUT)


# Only inputs copied by the upstream task belong in the working directory.
# Some environment trees also contain held-out tests and solutions.
inputs = {
    "regex-chess": ["check.py"],
    "sqlite-db-truncate": ["trunc.db"],
    "gcode-to-text": ["text.gcode.gz"],
    "raman-fitting": ["task-deps/graphene.dat"],
    "schemelike-metacircular-eval": ["tests/interp.py", "tests/test"],
    "llm-inference-batching-scheduler": ["task_file"],
    "sparql-university": ["university_graph.ttl"],
    "largest-eigenval": ["src/eigen.py", "src/eval.py"],
    "circuit-fibsqrt": ["tests/sim.c", "gates.txt"],
    "write-compressor": ["decomp.c", "data.txt"],
    "merge-diff-arc-agi-task": ["task-deps/bundle1.bundle", "task-deps/bundle2.bundle", "task-deps/examples.json"],
}


def prepare(task, env):
    # docker cp can target the layer beneath a running tmpfs.
    if task in inputs:
        buf = io.BytesIO()
        with tarfile.open(fileobj=buf, mode="w") as archive:
            for src in inputs[task]:
                archive.add(env / src, arcname=Path(src).name)
        sp.run(["docker", "exec", "-i", name, "tar", "-xf", "-"], input=buf.getvalue(),
               check=True, timeout=60, stdout=sp.DEVNULL, stderr=sp.DEVNULL)
    if task == "chess-best-move":
        docker("exec", name, "python", "-c", (env / "make.py").read_text())
        docker("exec", name, "test", "-s", "chess_board.png")
    elif task == "gcode-to-text":
        docker("exec", name, "gzip", "-d", "text.gcode.gz")
    elif task == "log-summary-date-ranges":
        docker("exec", name, "python", "-c", (env / "log_generator_deterministic.py").read_text())
    elif task == "large-scale-text-editing":
        docker("exec", name, "python", "-c", (env / "gen_large_csv.py").read_text(), "both")
    elif task == "write-compressor":
        docker("exec", name, "gcc", "-O3", "decomp.c", "-o", "decomp")
    elif task == "path-tracing":
        sp.run(["docker", "exec", "-i", name, "gcc", "-x", "c", "-o", "orig", "-", "-lm"],
               input=(env / "orig.c").read_bytes(), timeout=60, check=True, stdout=sp.DEVNULL, stderr=sp.DEVNULL)
        docker("exec", name, "./orig")


name = None
try:
    for line in sys.stdin:
        message = json.loads(line)
        if "start" in message:
            task = message["start"]
            if task not in ids or name:
                raise ValueError("Invalid task")
            folder = root / "terminal-bench-2" / task
            mounts = []
            if task == "chess-best-move":
                mounts = ["-v", f"{root}/noto.ttf:/fonts/noto.ttf:ro"]
            elif task == "multi-source-data-merger":
                mounts = ["-v", f"{folder}/environment/data:/data:ro"]
            name = "tb-" + uuid.uuid4().hex
            # The keepalive cannot reap children orphaned by a command timeout.
            docker("run", "-d", "--rm", "--init", "--name", name, "--network=none", "--cap-drop=ALL",
                   "--security-opt=no-new-privileges", "--pids-limit=128", "--memory=1g", "--cpus=1",
                   "--tmpfs", "/app:exec,nodev,nosuid,mode=1777,size=384m", "-w", "/app", "-e", "PYTHONPATH=/deps:/science",
                   "-e", "OPENBLAS_NUM_THREADS=1", "-e", "HOME=/tmp", "-e", "PYTEST_DISABLE_PLUGIN_AUTOLOAD=1",
                   *mounts, "-v", f"{root}/science:/science:ro", "-v", f"{root}/verifier:/deps:ro", "--user", f"{os.getuid()}:{os.getgid()}",
                   "hb-terminal:py312", "sleep", "1200")
            prepare(task, folder / "environment")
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
            proc = docker("exec", name, *command_args(message["command"]), check=False, capture=True)
            result = output(proc)
        print(json.dumps(result), flush=True)
finally:
    if name:
        docker("stop", "-t", "1", name, check=False)
