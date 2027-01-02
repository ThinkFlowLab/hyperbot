"""Run AppWorld's local simulator offline, without mounting the host project."""
import json
import os
import sys
from pathlib import Path

root = Path(os.environ["OFFICIAL_ROOT"])
if sys.argv[-1] == "list":
    print(json.dumps((root / "data/datasets/test_normal.txt").read_text().split()))
    sys.exit()

wrapper = """
import contextlib, json, sys
with contextlib.redirect_stdout(sys.stderr):
    from appworld import AppWorld
# The pinned local simulator renders failures as text. Use IPython's outcome,
# including syntax/safety rejections that return before a cell runs.
class ReportingWorld(AppWorld):
    def _shell_run_cell(self, code):
        result = super()._shell_run_cell(code)
        self.step_ok = result is not None and result.success
        return result

    def step(self, code):
        if self.task_completed():
            return json.dumps(dict(status="denied", message="Simulation ended. Give the final reply."))
        self.step_ok = False
        text = self.execute(code)
        return text if self.step_ok else json.dumps(dict(status="error", message=text))

for line in sys.stdin:
    with contextlib.redirect_stdout(sys.stderr):
        message = json.loads(line)
        if "start" in message:
            world = ReportingWorld(task_id=message["start"])
            result = dict(prompt=world.task.instruction,
                help=(
                    "Execute Python in the persistent AppWorld simulation. Use only its apis. Print results. "
                    "Start with print(apis.api_docs.show_app_descriptions()) and print(apis.supervisor.show_profile()). "
                    "Discover APIs via apis.api_docs.show_api_descriptions(app_name=...) and apis.api_docs.show_api_doc(app_name=..., api_name=...). "
                    "For authenticated APIs, signing in does not establish a session. "
                    "Save each app’s login result in a Python variable and pass its access_token explicitly on every call that requires it. "
                    "Reuse variables across steps. Do not print passwords or tokens. "
                    "Resolve relative dates using the simulation clock (import datetime; print(datetime.datetime.now())). "
                    "Verify the final state. For an action call apis.supervisor.complete_task() without an answer. "
                    "Only for a question supply answer= with just the requested value. For a numeric answer pass a Python number without display formatting. "
                    "Then reply."))
        elif "grade" in message:
            result = dict(passed=world.evaluate().success)
            world.close()
        else:
            result = world.step(message["command"])
    print(json.dumps(result), flush=True)
"""
packages = "/usr/local/lib/python3.12/site-packages"
os.execvp("docker", ["docker", "run", "--rm", "-i", "--network=none", "--cap-drop=ALL",
          "--security-opt=no-new-privileges", "--pids-limit=128", "--memory=2g", "--cpus=1",
          "--user", f"{os.getuid()}:{os.getgid()}", "--tmpfs", "/work/experiments:mode=1777",
          "-v", f"{root}/envapp/lib/python3.12/site-packages:{packages}:ro",
          "-v", f"{root}/data:/work/data:ro", "-w", "/work", "-e", "APPWORLD_ROOT=/work",
          "-e", "HOME=/tmp", "-e", "OPENBLAS_NUM_THREADS=1", "python:3.12-slim", "python", "-u", "-c", wrapper])
