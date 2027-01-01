"""Require a matching Docker pass for each skipped headless case."""

from collections import defaultdict
from pathlib import Path

from junit_evidence import read_junit


def cases(report):
    results, error = read_junit(report)
    if error:
        raise ValueError(f"{report}: {error}")
    for name, entries in results.items():
        for source, state in entries:
            if not name or not source:
                raise ValueError(f"{report}: missing test name or source")
            yield (source, name), state


def verify(base, docker):
    observed = defaultdict(list)
    for report in docker:
        for key, state in cases(report):
            observed[key].append(state)
    skipped = [key for key, state in cases(base) if state == "skipped"]
    unmatched = [key for key in skipped if observed[key] != ["passed"]]
    if unmatched:
        raise ValueError(f"L2 skips without a unique L3 pass: {unmatched}")
    print(f"All {len(skipped)} L2 skips passed in L3")


if __name__ == "__main__":
    verify(Path("evidence/base-test-results/base-results.xml"), [
        Path("evidence/sandbox-system-test-results/sandbox-results.xml"),
        Path("evidence/gaia-sandbox-capability-evidence/sandbox-sdk-results.xml"),
    ])
