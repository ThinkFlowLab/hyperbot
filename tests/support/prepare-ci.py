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


def prepare(office, desktop_image=False):
    install = [sys.executable, "-m", "pip", "install", "-r", "packages/agent-core/worker/requirements.txt"]
    if office:
        install.extend(["-r", "tests/support/nightly-office-requirements.txt"])
    commands = [install, ["pnpm", "build"]]
    if desktop_image:
        commands.append(["docker", "build", "-t", "hyperbot-desktop:test", "apps/computer-image"])
    with ThreadPoolExecutor(max_workers=len(commands)) as pool:
        statuses = list(pool.map(run, commands))
    return all(status == 0 for status in statuses)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--office", action="store_true", help="Include the desktop document fixtures")
    parser.add_argument("--desktop-image", action="store_true", help="Build the Linux desktop image in parallel")
    args = parser.parse_args()
    sys.exit(0 if prepare(args.office, args.desktop_image) else 1)
