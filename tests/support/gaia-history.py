"""Print comparable first-pass measurements in the supplied run order."""

import argparse
import json
from pathlib import Path
import runpy


comparison = runpy.run_path(str(Path(__file__).with_name("compare-gaia.py")))


def history(directories):
    rows = []
    for path in directories:
        summary, provenance = comparison["load"](path)
        record = comparison["pin"](summary, provenance)
        if rows and record["settings_sha256"] != rows[0]["settings_sha256"]:
            raise ValueError("Different settings")
        perf = summary["performance"]
        median, high = perf["p50_ms"], perf["p95_ms"]
        cached, inputs = perf["cached_input"], perf["input_tokens"]
        if (perf["timed"] != 165 or not all(type(n) is int for n in (median, high, cached, inputs))
                or not 0 <= median <= high or not 0 <= cached <= inputs or inputs == 0):
            raise ValueError("Incomplete telemetry")
        rows.append({"commit": record["commit"], "settings_sha256": record["settings_sha256"],
                     "correct": record["correct"], "p50_ms": median, "p95_ms": high,
                     "cached_input_share": cached / inputs,
                     "weighted_tokens_per_accepted": record["weighted_tenths"] / (10 * record["correct"])})
    return rows


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("runs", type=Path, nargs="+")
    try:
        report = history(parser.parse_args().runs)
    except (OSError, KeyError, TypeError, AttributeError, ValueError, OverflowError):
        parser.exit(1, "History unavailable. Check first-pass coverage, telemetry and settings.\n")
    print(json.dumps(report, indent=2))
