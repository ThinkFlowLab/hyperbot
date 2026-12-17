"""Build the workspace and install Worker dependencies on the same CI runner."""

import argparse
from concurrent.futures import ThreadPoolExecutor
import subprocess
import sys
from time import monotonic


def run(command):
    started = monotonic()
    status = subprocess.run(command).returncode
    print(f"{' '.join(command)} exited {status} in {monotonic() - started:.1f}s", flush=True)
    return status


def prepare(office):
    install = [sys.executable, "-m", "pip", "install", "-r", "packages/agent-core/worker/requirements.txt"]
    if office:
        install.extend(["-r", "tests/support/nightly-office-requirements.txt"])
    with ThreadPoolExecutor(max_workers=2) as pool:
        statuses = list(pool.map(run, [install, ["pnpm", "build"]]))
    return statuses == [0, 0]


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--office", action="store_true", help="Include the desktop document fixtures")
    sys.exit(0 if prepare(parser.parse_args().office) else 1)
