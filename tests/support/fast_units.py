"""Run worker-free Node suites on every PR, with per-file execution evidence."""

from pathlib import Path
import subprocess

from junit_evidence import read_junit

ROOT = Path(__file__).resolve().parents[2]
# These suites use nativeProduct(), which starts the Python Worker. L2 runs
# the whole directory (including these files) with dependencies and coverage.
WORKER_SUITES = {
    "compacted-history.test.mjs",
    "conversation-ledger.test.mjs",
    "memory-consolidation.test.mjs",
}


def suites(root=ROOT):
    return sorted(p.relative_to(root).as_posix() for p in (root / "tests/unit").glob("*.test.mjs")
                  if p.is_file() and p.name not in WORKER_SUITES)


def verify(report, selected, root=ROOT):
    results, error = read_junit(report)
    if error or not selected:
        raise ValueError(error or "empty L1 unit selection")
    seen = set()
    executed = set()
    for name, cases in results.items():
        for filename, state in cases:
            path = (root / filename).relative_to(root).as_posix()
            # Node reports a successful synthetic file case for an empty module.
            if not name or name in (path, filename) or state != "passed":
                raise ValueError(f"Expected a passing named unit test in {path}, got {name!r} ({state})")
            if (path, name) in executed:
                raise ValueError(f"Duplicate L1 unit case in {path}: {name}")
            seen.add(path)
            executed.add((path, name))
    if seen != set(selected):
        raise ValueError(f"L1 unit report mismatch: {sorted(seen ^ set(selected))}")
    print(f"L1 units: {len(executed)} passed across {len(seen)} files")


if __name__ == "__main__":
    files = suites()
    if not files:
        raise SystemExit("No L1 unit suites found")
    report = ROOT / "test-results/fast-units.xml"
    report.parent.mkdir(exist_ok=True)
    subprocess.run([
        "node", "--test", "--test-reporter=spec", "--test-reporter-destination=stdout",
        "--test-reporter=junit", f"--test-reporter-destination={report}", *files,
    ], cwd=ROOT, check=True)
    verify(report, files)
