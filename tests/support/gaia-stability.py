"""Compare answer stability across complete first passes, including pre-cache exports."""

import argparse
from collections import Counter
import csv
import json
from pathlib import Path
import runpy


compare = runpy.run_path(str(Path(__file__).with_name("compare-gaia.py")))
latency = runpy.run_path(str(Path(__file__).with_name("gaia-official.py")))["latency"]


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
        result = dict(commit=source["commit"], correct=len(correct), failed=states["failed"],
                      model_calls=calls, p50_ms=timing["p50_ms"], p95_ms=timing["p95_ms"])
        if previous is None:
            first_ids, first_settings = ids, settings
        else:
            if ids != first_ids or settings != first_settings:
                raise ValueError("Unmatched tasks or settings")
            result.update(gained=len(correct - previous), lost=len(previous - correct))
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
