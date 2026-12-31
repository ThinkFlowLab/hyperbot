"""Repeat controlled recovery checks in fresh processes. Export only fixed labels and outcomes."""

import json
import os
from pathlib import Path
import re
import subprocess
import sys
from tempfile import TemporaryDirectory
from xml.etree import ElementTree


ROOT = Path(__file__).resolve().parents[2]
SUITE_DIRS = ("tests", "tests/unit", "tests/st", "tests/e2e/server")


def resolve_suite(suite: str, root: Path = ROOT) -> str:
    matches = [f"{directory}/{suite}.test.mjs" for directory in SUITE_DIRS if (root / directory / f"{suite}.test.mjs").is_file()]
    if len(matches) != 1:
        raise ValueError(f"Recovery matrix requires exactly one suite file for {suite!r} in {SUITE_DIRS} (found {matches})")
    return matches[0]


CASES = {
    "disconnect": [
        ("event-updates", "SDK wait resumes from the last delivered event after a transient disconnect"),
        ("event-updates", "SDK final replay retries an unfinished frame without advancing the cursor"),
    ],
    "worker_restart": [
        ("recovery", "a Worker crash preserves durable approvals and a missing checkpoint blocks side effects"),
    ],
    "approval_replay": [
        ("python-goal-approval", "a lost goal response and replayed approval produce one verified file"),
        ("tools", "uncertain writes are persisted once and never replayed"),
    ],
    "delivery_retry": [
        ("result-delivery", "local publication rolls back partial effects and replays the saved result after replacing the publisher"),
    ],
}


def observe(report):
    root = ElementTree.parse(report)
    by_name = {}
    for case in root.iter("testcase"):
        key = (Path(case.get("file", "")).name, case.get("name"))
        passed = all(case.find(tag) is None for tag in ("skipped", "failure", "error"))
        by_name.setdefault(key, []).append(passed)
    return {label: all(by_name.get((file + ".test.mjs", name)) == [True] for file, name in checks)
            for label, checks in CASES.items()}


def run_round():
    checks = [check for group in CASES.values() for check in group]
    names = "|".join(re.escape(name) for _, name in checks)
    files = sorted({resolve_suite(file) for file, _ in checks})
    with TemporaryDirectory() as folder:
        report = Path(folder) / "recovery.xml"
        result = subprocess.run([
            "node", "--test", f"--test-name-pattern=^(?:{names})$",
            "--test-reporter=junit", f"--test-reporter-destination={report}", *files,
        ], env={**os.environ, "HYPERBOT_TEST_PYTHON": sys.executable})
        try:
            observed = observe(report)
        except (OSError, ElementTree.ParseError):
            observed = dict.fromkeys(CASES, False)
        return {"runner_ok": result.returncode == 0, "cases": observed}


def check():
    rounds = [run_round() for _ in range(3)]
    expected = dict.fromkeys(CASES, True)
    passed = all(row["runner_ok"] and row["cases"] == expected for row in rounds)
    return {"passed": passed, "rounds": rounds}


if __name__ == "__main__":
    result = check()
    output = Path("test-results/recovery.json")
    output.parent.mkdir(exist_ok=True)
    output.write_text(json.dumps(result, indent=2) + "\n")
    rows = ["| Recovery fixture | Round 1 | Round 2 | Round 3 |", "| --- | --- | --- | --- |"]
    for name in [*CASES, "runner_ok"]:
        values = [row["runner_ok"] if name == "runner_ok" else row["cases"].get(name) for row in result["rounds"]]
        rows.append("| " + name + " | " + " | ".join("Pass" if value else "Fail" for value in values) + " |")
    print("\n".join(rows))
    if os.getenv("GITHUB_STEP_SUMMARY"):
        with open(os.environ["GITHUB_STEP_SUMMARY"], "a") as summary:
            print("\n".join(rows), file=summary)
    sys.exit(0 if result["passed"] else 1)
