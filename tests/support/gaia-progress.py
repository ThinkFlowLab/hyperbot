"""Report aggregate progress while the private GAIA browser command runs."""

from pathlib import Path
import os
import re
import shutil
import subprocess
import sys


def progress(root):
    try:
        files = (root / "outcomes").glob("*.json")
        count = sum(1 for f in files if re.fullmatch(r"[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}", f.stem)
                    and not f.is_symlink() and f.is_file())
        disk = shutil.disk_usage(root).free // (1024 ** 2)
    except OSError:
        return "GAIA progress unavailable"
    try:
        available = re.search(r"^MemAvailable:\s+(\d+) kB", Path("/proc/meminfo").read_text(), re.M)
        memory = int(available[1]) // 1024 if available else "unknown"
    except OSError:
        memory = "unknown"
    expected = 99 if os.getenv("BENCH_MODE") == "sample" else 165
    return f"GAIA receipts: {count}/{expected}, disk free MiB: {disk}, available RAM MiB: {memory}"


def run(root, command, interval=300):
    with (root / "browser.log").open("wb") as log:
        with subprocess.Popen(command, stdout=log, stderr=subprocess.STDOUT) as browser:
            while True:
                print(progress(root), flush=True)
                try:
                    status = browser.wait(timeout=interval)
                except subprocess.TimeoutExpired:
                    continue
                print(progress(root), flush=True)
                return status


if __name__ == "__main__":
    sys.exit(run(Path(sys.argv[1]), sys.argv[2:]))
