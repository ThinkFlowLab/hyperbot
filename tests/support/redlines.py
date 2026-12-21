"""Run the fast L2 contracts on loopback and require one pass per named case."""

from pathlib import Path
import re
import subprocess

from junit_evidence import read_junit


CASES = {
    "access": [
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


def verify(report):
    results, error = read_junit(report)
    if error:
        raise ValueError(error)
    for suite, names in CASES.items():
        for name in names:
            matches = results.get(name, [])
            if len(matches) != 1 or matches[0][1] != "passed" or not Path(matches[0][0]).match(f"tests/{suite}.test.mjs"):
                raise ValueError(f"L2 requires exactly one pass in {suite}: {name} (found {matches})")


if __name__ == "__main__":
    pattern = "|".join(re.escape(name) for names in CASES.values() for name in names)
    report = Path("test-results/redlines.xml")
    report.parent.mkdir(exist_ok=True)
    subprocess.run([
        "node", "--test", f"--test-name-pattern=^(?:{pattern})$",
        "--test-reporter=spec", "--test-reporter-destination=stdout",
        "--test-reporter=junit", f"--test-reporter-destination={report}",
        *(f"tests/{suite}.test.mjs" for suite in CASES),
    ], check=True)
    verify(report)
