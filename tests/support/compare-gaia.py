"""Compare two complete GAIA first-pass aggregates without reading task traces."""

import argparse
import csv
from fractions import Fraction
from hashlib import sha256
import json
from math import isclose, isfinite
from pathlib import Path
import re
import runpy


check = runpy.run_path(str(Path(__file__).with_name("check-gaia-gate.py")))["check"]
SETTINGS = ("dataset_revision", "questions_sha256", "scorer_revision", "scorer_sha256",
            "model", "model_url", "profile", "profile_sha256", "enabled_tools", "desktop_image",
            "concurrency", "run_timeout_ms", "agent_core_version")


def validated_settings(summary, provenance):
    if summary.get("attempt") != 1 or provenance.get("attempt") != 1:
        raise ValueError("Explicit first-pass records required")
    check(summary, 1)
    if provenance.get("modified") is not False or not re.fullmatch("[0-9a-f]{40}", provenance["commit"]):
        raise ValueError("A clean commit is required")
    for key in SETTINGS:
        if key not in provenance:
            raise ValueError(f"Missing setting: {key}")
        value = provenance[key]
        if key == "run_timeout_ms" and value is None:
            continue
        if key in ("concurrency", "run_timeout_ms"):
            valid = type(value) is int and value > 0
        elif key == "enabled_tools":
            valid = isinstance(value, list) and value and all(isinstance(v, str) and v for v in value)
        else:
            valid = isinstance(value, str) and (key == "desktop_image" or value.strip())
        if not valid:
            raise ValueError(f"Invalid setting: {key}")
    return {key: provenance[key] for key in SETTINGS}


def measurement(summary, provenance):
    validated_settings(summary, provenance)
    states = summary["states"]
    if (summary["infrastructure"]["tasks"] != 0 or sum(states.values()) != 165
            or any(type(count) is not int or count < 0 for count in states.values())
            or any(count for key, count in states.items() if key not in ("succeeded", "failed"))):
        raise ValueError("Infrastructure gaps prevent comparison")
    cost = summary["efficiency"]
    accepted = cost["accepted"]
    if (cost["tasks"] != 165 or cost["incomplete_usage"] != 0 or type(accepted) is not int
            or not 0 < accepted == summary["correct"] <= summary["browser_verified"] <= 165):
        raise ValueError("Complete usage and verified acceptances required")
    total, ratio = cost["weighted_tokens"], cost["weighted_tokens_per_accepted"]
    if not all(type(n) in (int, float) and isfinite(n) and n > 0 for n in (total, ratio)):
        raise ValueError("Positive measured costs required")
    # Fixed weights are multiples of 0.1. Compare exact ratios at the target boundary.
    units = round(total * 10)
    if not units or not isclose(total, units / 10, rel_tol=0, abs_tol=1e-4) or not isclose(ratio, total / accepted):
        raise ValueError("Inconsistent measured costs")
    return Fraction(units, 10 * accepted)


def compare(baseline, candidate):
    before, after = (measurement(*pair) for pair in (baseline, candidate))
    for key in SETTINGS:
        if baseline[1][key] != candidate[1][key]:
            raise ValueError(f"Unmatched setting: {key}")
    reduction = 1 - after / before
    maintained = candidate[0]["correct"] >= baseline[0]["correct"]

    def report(pair, cost):
        return {"commit": pair[1]["commit"], "correct": pair[0]["correct"],
                "weighted_tokens_per_accepted": float(cost)}

    return {"baseline": report(baseline, before), "candidate": report(candidate, after),
            "cost_reduction_percent": float(100 * reduction), "quality_maintained": maintained,
            "savings_verified": maintained and reduction > 0,
            "cost_target_met": maintained and reduction >= Fraction(3, 10),
            "accuracy_target_met": candidate[0]["correct"] >= 149}


def settings_digest(provenance):
    settings = {key: provenance[key] for key in SETTINGS}
    encoded = json.dumps(settings, sort_keys=True, separators=(",", ":")).encode()
    return sha256(encoded).hexdigest()


def pin(summary, provenance):
    rate = measurement(summary, provenance)
    return {"commit": provenance["commit"], "settings_sha256": settings_digest(provenance),
            "correct": summary["correct"], "weighted_tenths": int(rate * 10 * summary["correct"])}


# Nightly only. 0546cce6 (#607) moved the same deepseek-flash model behind the LLMBots gateway.
GATEWAY_ROUTES = {"https://api-4-agent-ci-infra.llmbots.co/v1": "https://api.deepseek.com/"}


def settings_match(baseline, provenance):
    if baseline["settings_sha256"] != settings_digest(provenance):
        # Nightly only. b6dac42 made the existing unlimited tool budget explicit.
        reference = dict(provenance, agent_core_version="0.1.21")
        if reference["profile_sha256"] == "90dfcdadc3dc461c5b09e1f17c5099c027c2b41194e833984d6aafc3c2c2b31b":
            reference["profile_sha256"] = "1249bead038f309add945061a5c9fc1b57f8bb9b1cac8a35ad62154385a91360"
        if (provenance["agent_core_version"] == "0.1.23"
                and settings_digest(reference) == baseline["settings_sha256"]):
            return True
        if provenance.get("model_url") in GATEWAY_ROUTES:
            reference["model_url"] = GATEWAY_ROUTES[provenance["model_url"]]
            return (provenance["agent_core_version"] == "0.1.23"
                    and settings_digest(reference) == baseline["settings_sha256"])
        return False
    return True


def regression_check(baseline, summary, provenance):
    current = pin(summary, provenance)
    correct, units = baseline["correct"], baseline["weighted_tenths"]
    if (baseline.keys() != current.keys() or not re.fullmatch("[0-9a-f]{40}", baseline["commit"])
            or type(correct) is not int or not 1 <= correct <= 165 or type(units) is not int or units <= 0):
        raise ValueError("Invalid baseline")
    if not settings_match(baseline, provenance):
        raise ValueError("Unmatched settings")
    # Compare exact ratios, including ties with different acceptance counts.
    return (current["correct"] < correct,
            current["weighted_tenths"] * correct > units * current["correct"])


def load(directory):
    return tuple(json.loads((directory / name).read_text()) for name in ("summary.json", "provenance.json"))



# Scored tasks with unknown usage, as left by retried transient provider errors.
# The December 24 and 25 Nightly runs had 8 and 2 such tasks. Beyond this share of
# the 165 scored tasks the measured lower bound is too loose to judge cost.
SPARSE_USAGE_GAPS = 16
INFRASTRUCTURE_STATES = {"harness_error", "interrupted", "cancelled", "timed_out"}


def measured_lower_bound(summary, scores):
    """Sum the measured per-task costs in scores.csv when some scored tasks lack usage.

    Unknown usage never records negative tokens, so the sum is a lower bound of the run's
    weighted cost. Returns the bound in tenths, or None when there is no gap or too many gaps.
    """
    cost = summary["efficiency"]
    gaps = cost["incomplete_usage"]
    if type(gaps) is not int or not 0 < gaps <= SPARSE_USAGE_GAPS or cost["weighted_tokens"] is not None:
        return None
    accepted = cost["accepted"]
    if (cost["tasks"] != 165 or type(accepted) is not int
            or not 0 < accepted == summary["correct"] <= summary["browser_verified"] <= 165):
        raise ValueError("Verified acceptances required")
    with Path(scores).open(newline="") as stream:
        rows = list(csv.DictReader(stream))
    if len(rows) != summary["finished"] or len({row["task_id"] for row in rows}) != len(rows):
        raise ValueError("scores.csv does not cover the first pass")
    scored = [row for row in rows if row["state"] not in INFRASTRUCTURE_STATES]
    if len(scored) != 165 or sum(row["correct"] == "True" and row["browser_verified"] == "True"
                                 for row in scored) != accepted:
        raise ValueError("scores.csv does not match the summary")
    missing = [row for row in scored if row["weighted_tokens"] == ""]
    if len(missing) != gaps or any(not row.get("usage_gap") for row in missing):
        raise ValueError("scores.csv does not match the usage gaps")
    units = 0
    for row in scored:
        if row["weighted_tokens"] == "":
            continue
        value = Fraction(row["weighted_tokens"])
        if value < 0 or (value * 10).denominator != 1:
            raise ValueError("Invalid measured cost")
        units += int(value * 10)
    if units <= 0:
        raise ValueError("Positive measured costs required")
    return units, accepted


def sparse_regression_check(baseline, summary, provenance, scores):
    """Compare quality exactly and cost by its measured lower bound. None means not applicable."""
    bound = measured_lower_bound(summary, scores)
    if bound is None:
        return None
    correct, units = baseline["correct"], baseline["weighted_tenths"]
    if (set(baseline) != {"commit", "settings_sha256", "correct", "weighted_tenths"}
            or not re.fullmatch("[0-9a-f]{40}", baseline["commit"])
            or type(correct) is not int or not 1 <= correct <= 165 or type(units) is not int or units <= 0):
        raise ValueError("Invalid baseline")
    validated_settings(summary, provenance)
    states = summary["states"]
    if (summary["infrastructure"]["tasks"] != 0 or sum(states.values()) != 165
            or any(type(count) is not int or count < 0 for count in states.values())
            or any(count for key, count in states.items() if key not in ("succeeded", "failed"))):
        raise ValueError("Infrastructure gaps prevent comparison")
    if not settings_match(baseline, provenance):
        raise ValueError("Unmatched settings")
    measured, accepted = bound
    return summary["correct"] < correct, measured * correct > units * accepted



if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("baseline", type=Path)
    parser.add_argument("candidate", type=Path, nargs="?")
    parser.add_argument("--pin", action="store_true", help="Print a redacted baseline for the Nightly gate")
    args = parser.parse_args()
    if args.pin != (args.candidate is None):
        parser.error("Supply two directories for comparison or one directory with --pin")
    try:
        first = load(args.baseline)
        result = pin(*first) if args.pin else compare(first, load(args.candidate))
    except (OSError, KeyError, TypeError, AttributeError, ValueError, OverflowError):
        parser.exit(1, "GAIA comparison unavailable. Check first-pass coverage, usage and matching settings.\n")
    print(json.dumps(result, indent=2))
