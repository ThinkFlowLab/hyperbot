"""Compare answer stability across complete first passes, including pre-cache exports."""

import argparse
from collections import Counter
import csv
import json
from pathlib import Path
import runpy


compare = runpy.run_path(str(Path(__file__).with_name("compare-gaia.py")))
official = runpy.run_path(str(Path(__file__).with_name("gaia-official.py")))
latency = official["latency"]


def memberships(rows):
    if "level" not in rows[0] and "attachment" not in rows[0]:
        return {}  # Older exports can still be compared as a whole.
    levels = {str(level): count for level, count in official["LEVEL_COUNTS"].items()}
    if Counter(row["level"] for row in rows) != levels:
        raise ValueError("Unexpected level distribution")
    if any(row["attachment"] not in ("True", "False") for row in rows):
        raise ValueError("Invalid attachment flag")
    return {field: {row["task_id"]: row[field] for row in rows} for field in ("level", "attachment")}


def outcomes(ids, correct, failed, previous):
    totals = dict(correct=len(ids & correct), failed=len(ids & failed))
    if previous is not None:
        lost = (previous - correct) & ids
        totals.update(gained=len((correct - previous) & ids), lost=len(lost), lost_failed=len(lost & failed))
    return totals


def stability(directories):
    runs = []
    previous = None
    for directory in directories:
        summary, source = compare["load"](directory)
        settings = compare["validated_settings"](summary, source)
        with (directory / "scores.csv").open(newline="") as stream:
            rows = list(csv.DictReader(stream))
        ids = {row["task_id"] for row in rows}
        if len(rows) != 165 or len(ids) != 165 or any(not key.strip() for key in ids):
            raise ValueError("Incomplete or duplicate tasks")
        states = Counter(row["state"] for row in rows)
        if (states != summary["states"] or set(states) - {"succeeded", "failed"}
                or states["succeeded"] != summary["browser_verified"]):
            raise ValueError("Inconsistent run states")
        correct = set()
        calls = 0
        for row in rows:
            success = row["state"] == "succeeded"
            if row["browser_verified"] != str(success) or row["correct"] not in ("True", "False"):
                raise ValueError("Invalid browser evidence")
            if row["correct"] == "True":
                if not success:
                    raise ValueError("Unverified score")
                correct.add(row["task_id"])
            count = int(row["model_calls"])
            if count < 1:
                raise ValueError("Missing provider calls")
            calls += count
        if len(correct) != summary["correct"]:
            raise ValueError("Score mismatch")
        timing = latency([dict(elapsed_ms=int(row["elapsed_ms"])) for row in rows])
        if timing["timed"] != 165:
            raise ValueError("Missing timings")
        groups = memberships(rows)
        if previous is None:
            first_ids, first_settings, first_groups = ids, settings, groups
        elif ids != first_ids or settings != first_settings or groups != first_groups:
            raise ValueError("Unmatched tasks, groups or settings")
        failed = {row["task_id"] for row in rows if row["state"] == "failed"}
        result = dict(commit=source["commit"], model_calls=calls, p50_ms=timing["p50_ms"],
                      p95_ms=timing["p95_ms"], **outcomes(ids, correct, failed, previous))
        for field, labels in groups.items():
            buckets = {}
            for label in sorted(set(labels.values())):
                members = {key for key, value in labels.items() if value == label}
                buckets[label] = dict(total=len(members), **outcomes(members, correct, failed, previous))
            result["by_" + field] = buckets
        runs.append(result)
        previous = correct
    return runs


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("runs", type=Path, nargs="+")
    try:
        result = stability(parser.parse_args().runs)
    except (OSError, KeyError, TypeError, AttributeError, ValueError, OverflowError, csv.Error):
        parser.exit(1, "Stability unavailable. Check coverage, receipts and first-pass settings.\n")
    print(json.dumps(result, indent=2))
