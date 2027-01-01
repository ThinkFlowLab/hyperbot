"""Publish a compact official GAIA aggregate and apply configured CI checks."""

import json
import os
from pathlib import Path
import runpy
import sys


def search_outage(summary):
    pages = (summary.get("web_read_outcomes") or {}).get("fetch_webpage") or {}
    if pages.get("unavailable") and not pages.get("ok"):
        return True
    data = summary.get("search_diagnostics") or {}
    failed = any(data.get(k + "_web_searches") for k in ("unavailable", "missing_credentials"))
    return failed and not any(data.get(k + "_web_searches") for k in ("distinct", "repeated", "partial", "empty"))


def check(summary, floor):
    if search_outage(summary):
        raise ValueError("Incomplete web search or page retrieval in this GAIA run")
    if summary.get("attempt", 1) != 1:
        raise ValueError("The GAIA gate requires the first pass")
    expected = 66 if os.getenv("BENCH_MODE") == "sample" else 165
    if summary["total"] != expected or summary["finished"] != expected:
        raise ValueError(f"GAIA did not finish all {expected} questions")
    if summary["with_model_calls"] != expected:
        raise ValueError(f"GAIA did not record model admissions for all {expected} questions")
    if summary["states"].get("harness_error", 0):
        raise ValueError("The GAIA browser harness recorded errors")
    if summary.get("browser_verified") != summary["states"].get("succeeded", 0):
        raise ValueError("Successful runs require matching final replies in Chromium")
    if not 0 <= floor <= expected:
        raise ValueError(f"Set HYPERBOT_GAIA_MIN_CORRECT to an integer from 0 to {expected}")
    if summary["correct"] < floor:
        raise ValueError(f'GAIA scored {summary["correct"]}/{expected} with a configured minimum of {floor}')


def candidate_report(source, result):
    try:
        provenance = json.loads(source.with_name("provenance.json").read_text())
        pin = runpy.run_path(str(Path(__file__).with_name("compare-gaia.py")))["pin"]
        candidate = pin(result, provenance)
    except (OSError, KeyError, TypeError, AttributeError, ValueError, OverflowError):
        return "No eligible candidate. Check first-pass coverage, usage and provenance.\n"
    return f"Baseline candidate for review\n\n```json\n{json.dumps(candidate)}\n```\n"


if __name__ == "__main__":
    result = json.loads(Path(sys.argv[1]).read_text())
    if search_outage(result):
        sys.exit("Incomplete web search or page retrieval in this GAIA run. Score withheld.")
    floor = int(os.environ.get("HYPERBOT_GAIA_MIN_CORRECT") or "0")
    label = (f'GAIA 2023 validation scored **{result["correct"]}/{result["total"]}** (minimum {floor}). '
             f'{result["browser_verified"]} replies were verified in Chromium. '
             f'{result["with_model_calls"]} cases had an admitted model call.\n')
    if failures := result["states"].get("failed", 0):
        timing = result.get("failure_timing", {})
        peak = timing.get("peak_60s")
        observed = "peak unavailable"
        if timing.get("timed") == failures and type(peak) is int and 1 <= peak <= failures:
            observed = f"peak of {peak} in a rolling minute"
        label += f"Failed runs observed by the browser harness: {failures} ({observed}).\n"
        last = result.get("failed_run_last_agent_call", {})
        counts = []
        if isinstance(last, dict):
            for key, name in (("model_http_524", "HTTP 524"), ("model_timeout", "timeout"),
                              ("model_transport", "transport"), ("empty_response", "empty response")):
                count = last.get(key)
                if type(count) is int and 0 < count <= failures:
                    counts.append(f"{name}: {count}")
        if counts:
            label += "Last model call on failed runs — " + ", ".join(counts) + ".\n"
    if windows := result.get("window_diagnostics"):
        peak = windows["peak_agent_input_tokens"]
        value = "unavailable" if peak is None else f"{peak:,} tokens"
        label += (f'Peak agent input was {value} ({windows["cases_with_peak"]} tasks with complete usage). '
                  f'Observed {windows["window_switches"]} window switches in {windows["cases_with_switches"]} tasks '
                  f'and {windows["repeated_tool_calls"]} exact repeat calls across {windows["cases_with_data"]} '
                  f'tasks with diagnostics.\n')
    if cost := result.get("efficiency"):
        ratio = cost["weighted_tokens_per_accepted"]
        value = "unavailable" if ratio is None else f"{ratio:,.2f}"
        label += (f'Weighted tokens per accepted task: {value} '
                  f'({cost["accepted"]} accepted, {cost["incomplete_usage"]} incomplete measurements). '
                  f'Infrastructure cases reported separately: {result["infrastructure"]["tasks"]}.\n')
    default = Path(__file__).resolve().parents[2] / "docs/benchmarks/gaia-2023/baseline.json"
    path = Path(sys.argv[2]) if len(sys.argv) > 2 else default
    failed = False
    try:
        sample = os.getenv("BENCH_MODE") == "sample"
        baseline = None if sample else json.loads(path.read_text())
        if sample:
            label += "Rotating sample. Compare cost to the pinned full baseline only on weekly passes.\n"
        elif baseline is None:
            label += "Quality and cost comparison not run. No measured baseline is pinned.\n"
            label += candidate_report(Path(sys.argv[1]), result)
        else:
            comparison = runpy.run_path(str(Path(__file__).with_name("compare-gaia.py")))
            provenance = json.loads(Path(sys.argv[1]).with_name("provenance.json").read_text())
            # A missing receipt must not hide a second, independent settings mismatch.
            if not comparison["settings_match"](baseline, provenance):
                label += "Settings do not match the pinned first pass. Do not compare costs across routes.\n"
                if result["correct"] >= floor:
                    label += candidate_report(Path(sys.argv[1]), result)
            try:
                quality_down, cost_up = comparison["regression_check"](baseline, result, provenance)
            except ValueError:
                # Unknown-usage tasks hide the exact cost. The measured tasks still
                # bound the cost from below, which can prove a cost regression.
                sparse = comparison["sparse_regression_check"](
                    baseline, result, provenance, Path(sys.argv[1]).with_name("scores.csv"))
                if sparse is None:
                    raise
                quality_down, cost_up = sparse
                bound = comparison["measured_lower_bound"](result, Path(sys.argv[1]).with_name("scores.csv"))
                gaps = result["efficiency"]["incomplete_usage"]
                noun, verb = ("tasks", "have") if gaps != 1 else ("task", "has")
                label += (f'{gaps} {noun} {verb} incomplete usage. '
                          f'Cost is compared by its measured lower bound of '
                          f'{bound[0] / 10 / bound[1]:,.2f} weighted tokens per accepted task.\n')
            failed = cost_up
            if provenance["agent_core_version"] == "0.1.23":
                label += "Agent Core 0.1.23. The gate accepts the 0.1.21 reference with the equivalent unlimited tool budget.\n"
            label += (f'Baseline `{baseline["commit"]}`. Fewer correct answers: {quality_down}. '
                      f'Higher weighted cost per accepted task: {cost_up}.\n')
    except (OSError, KeyError, TypeError, AttributeError, ValueError, OverflowError):
        failed = True
        label += "Comparison unavailable. Check baseline, first-pass coverage, usage and settings.\n"
    if destination := os.environ.get("GITHUB_STEP_SUMMARY"):
        with Path(destination).open("a") as summary_file:
            summary_file.write(label)
    print(label)
    check(result, floor)
    if failed:
        raise SystemExit("GAIA regression gate failed")
