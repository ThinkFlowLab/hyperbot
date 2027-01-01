"""Run the fast L1 contracts on loopback and require one pass per named case."""

from pathlib import Path
import re
import subprocess

from junit_evidence import read_junit

ROOT = Path(__file__).resolve().parents[2]
SUITE_DIRS = ("tests/unit", "tests/st", "tests/e2e/server")


CASES = {
    "access": [
        "a Bot share isolates app-private conversations and shared recall, and revocation stops parked tasks",
        "workspace invitations bind one human credential to a registered app and offboarding revokes live access",
        "sharing a workspace artifact grants only that file to one subject in one application",
        "a credential revoked before an HTTP upload finishes cannot submit a command",
    ],
    "runs": ["workbench lists authorized runs and attaches a task only to its Bot's authorized conversation"],
    "owner-memory": ["owner memory is explicit, revocable and restricted to private Bots"],
    "tools": [
        "uncertain writes are persisted once and never replayed",
        "tool and app revocation close approvals and preserve in-flight writes as unknown outcomes",
    ],
    "event-updates": [
        "SDK wait resumes from the last delivered event after a transient disconnect",
        "SDK run observers reject foreign receipts and snapshots before reporting success",
        "event wakeups publish each changed topic after commit and discard a rolled-back transaction",
    ],
    "sqlite-baseline": ["unsupported SQLite versions fail before migration"],
}


def resolve_suite(suite: str, root: Path = ROOT) -> Path:
    matches = [Path(directory) / f"{suite}.test.mjs" for directory in SUITE_DIRS if (root / directory / f"{suite}.test.mjs").is_file()]
    if len(matches) != 1:
        raise ValueError(f"L1 requires exactly one suite file for {suite!r} in {SUITE_DIRS} (found {[m.as_posix() for m in matches]})")
    return matches[0]


def verify(report, root: Path = ROOT):
    results, error = read_junit(report)
    if error:
        raise ValueError(error)
    for suite, names in CASES.items():
        suite_path = resolve_suite(suite, root).as_posix()
        for name in names:
            matches = results.get(name, [])
            if len(matches) != 1 or matches[0][1] != "passed" or not Path(matches[0][0]).match(suite_path):
                raise ValueError(f"L1 requires exactly one pass in {suite}: {name} (found {matches})")


if __name__ == "__main__":
    pattern = "|".join(re.escape(name) for names in CASES.values() for name in names)
    report = Path("test-results/redlines.xml")
    report.parent.mkdir(exist_ok=True)
    subprocess.run([
        "node", "--test", f"--test-name-pattern=^(?:{pattern})$",
        "--test-reporter=spec", "--test-reporter-destination=stdout",
        "--test-reporter=junit", f"--test-reporter-destination={report}",
        *(resolve_suite(suite).as_posix() for suite in CASES),
    ], check=True)
    verify(report)
