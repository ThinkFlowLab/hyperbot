"""Render only public, commit-matched release evidence after the candidate gate."""

import json
import os
from pathlib import Path
import runpy
import subprocess
from tempfile import TemporaryDirectory


comparison = runpy.run_path(str(Path(__file__).with_name("compare-gaia.py")))
STATES = runpy.run_path(str(Path(__file__).with_name("gaia-official.py")))["STATES"]
BASELINE = Path(__file__).resolve().parents[2] / "docs/benchmarks/gaia-2023/baseline.json"
labels = {"reference_e2e": "Reference apps (fixture)", "advanced_e2e": "SDK and Chat (fixture)",
          "desktops": "Linux desktops", "model": "DeepSeek (live)", "connector": "Composio (live)",
          "live_group": "Group briefing (live)"}
errors = (ValueError, KeyError, TypeError, AttributeError, OverflowError, OSError, subprocess.SubprocessError, StopIteration)


def gh(*args):
    return subprocess.check_output(["gh", *args], stderr=subprocess.DEVNULL, timeout=45)


def download(identifier, artifact, *files):
    with TemporaryDirectory() as directory:
        gh("run", "download", str(identifier), "-n", artifact, "-D", directory)
        return [json.loads((Path(directory) / file).read_text()) for file in files]


def metrics(summary, source):
    states = summary["states"]
    score, verified = summary["correct"], summary["browser_verified"]
    if (type(score) is not int or type(verified) is not int or not 0 <= score <= verified <= 165
            or any(type(n) is not int or n < 0 for n in states.values()) or sum(states.values()) != 165
            or set(states) - STATES):
        raise ValueError("Invalid first-pass counts")
    failed = states.get("failed", 0)
    infra = 165 - verified - failed
    timing = summary.get("performance")
    latency = "p95 unavailable"
    if isinstance(timing, dict) and type(timing.get("timed")) is int and timing["timed"] == 165 - infra > 0:
        ms = timing.get("p95_ms")
        if type(ms) is int and ms >= 0:
            latency = f"p95 {ms // 1000}.{ms % 1000:03d} s"
    cost = "unit cost unavailable"
    verdict = "Pinned comparison unavailable."
    try:
        unit = comparison["measurement"](summary, source)
        cost = f"{float(unit):,.2f} weighted tokens per accepted answer"
        baseline = json.loads(BASELINE.read_text())
        lower, higher = comparison["regression_check"](baseline, summary, source)
        verdict = (f"Compared with `{baseline['commit'][:12]}`, quality {'lower' if lower else 'maintained'}, "
                   f"unit cost {'higher' if higher else 'within baseline'} ({score - baseline['correct']:+d} correct).")
    except errors:
        # Preserve verified delivery counts on older runs or unmatched profiles.
        pass
    return (f"Chromium verified {verified} replies ({verified - score} incorrect). "
            f"{failed} failed during execution and {infra} encountered infrastructure errors. "
            f"First pass · {latency} · {cost}. {verdict}")


def benchmark(repo, sha):
    stable = os.getenv("REQUIRE_STABLE") == "true"
    try:
        if (stable or os.getenv("CHANNEL") == "nightly") and not os.getenv("NIGHTLY_GAIA"):
            raise ValueError("Missing GAIA run")
        path = f"repos/{repo}/actions/workflows/gaia-nightly.yml/runs?head_sha={sha}&branch=main&per_page=100"
        runs = json.loads(gh("api", path))["workflow_runs"]
        run = next(r for r in runs if r["head_sha"] == sha and r["head_branch"] == "main"
                   and r["head_repository"]["full_name"] == repo and r["path"] == ".github/workflows/gaia-nightly.yml"
                   and r["event"] in ("schedule", "workflow_dispatch") and r["status"] == "completed"
                   and (not os.getenv("NIGHTLY_GAIA") or str(r["id"]) == os.environ["NIGHTLY_GAIA"])
                   and r["run_attempt"] == 1)
        identifier = int(run["id"])
        summary, source = download(identifier, "gaia-validation-aggregate", "summary.json", "provenance.json")
        if source["commit"] != sha or source["modified"] is not False or source["attempt"] != 1 or summary["attempt"] != 1:
            raise ValueError()
        comparison["check"](summary, 0)
        details = metrics(summary, source)
        if stable:
            baseline = json.loads(BASELINE.read_text())
            comparison["validated_settings"](summary, source)
            if (run["event"] != "schedule" or run["conclusion"] != "success"
                    or summary["infrastructure"]["tasks"] or not comparison["settings_match"](baseline, source)):
                raise ValueError("GAIA evidence is incomplete")
            if summary["correct"] < baseline["correct"]:
                raise SystemExit("Stable blocked by a GAIA first-pass quality regression")
        outcome = {"success": "passed", "failure": "failed", "cancelled": "cancelled"}.get(
            run.get("conclusion"), "outcome unknown")
        return (f"[GAIA first pass](https://github.com/{repo}/actions/runs/{identifier}) scored "
                f"{summary['correct']}/165 (workflow {outcome}). {details}")
    except errors:
        if stable:
            raise SystemExit("Stable requires complete, comparable first-pass evidence") from None
        return "GAIA first pass unavailable for this commit."


def cache_measurement(repo, sha, identifier, attempt):
    # Recompute the weighted rates from the four warmed turns. Never print
    # arbitrary strings from the uploaded report or reuse another attempt.
    try:
        report, = download(identifier, "deepseek-performance-baseline", "performance/history-prefix.json")
        if (report["repo"] != repo or report["sha"] != sha or report["run"] != str(identifier)
                or report["attempt"] != str(attempt) or report["calls"] != 12):
            raise ValueError()
        totals = [[0, 0], [0, 0]]
        for row, (pair, enabled) in zip(report["samples"], [(0, 0), (0, 1), (1, 1), (1, 0)], strict=True):
            count, cached = row["input"], row["cached"]
            if (any(type(n) is not int for n in (row["pair"], row["enabled"], count, cached))
                    or (row["pair"], row["enabled"]) != (pair, enabled)
                    or not 0 <= cached <= count or not 0 < count <= 2**53 - 1):
                raise ValueError()
            totals[enabled][0] += cached
            totals[enabled][1] += count
        control, current = (cached / count for cached, count in totals)
        return f"Warmed history cache hit rate (12 live calls, both orders) · default {current:.2%}, inline {control:.2%}."
    except errors:
        return "History cache measurement unavailable for this release attempt."


def notes(repo, sha, identifier, attempt):
    link = f"https://github.com/{repo}/actions/runs/{identifier}/attempts/{attempt}"
    rows = ["## Candidate evidence", "", f"[Release checks]({link}) passed for [`{sha[:12]}`]"
            f"(https://github.com/{repo}/commit/{sha}), including the headless install and previous SDK.",
            "", benchmark(repo, sha), ""]
    if os.getenv("CHANNEL") in ("nightly", "stable"):
        for key, title in [("INTEGRATION", "Trusted integration"), ("GAIA", "GAIA")]:
            run = os.getenv("NIGHTLY_" + key)
            label = f"[{title}](https://github.com/{repo}/actions/runs/{int(run)})" if run else title
            rows.append(f"- {label} — {os.environ[key + '_STATUS']}")
        return "\n".join(rows)
    rows.extend([cache_measurement(repo, sha, identifier, attempt), ""])
    try:
        report, = download(identifier, "ci-gates-reports", "daily.json")
        if (report["repo"] != repo or report["sha"] != sha or report["run"]["id"] != identifier
                or report["run"]["attempt"] != attempt or report["schema"] != "ci-gates/gate-report@1"):
            raise ValueError()
        for key, label in labels.items():
            matches = [r["status"] for r in report["results"] if r["id"] == key]
            status = {("pass",): "passed", ("fail",): "failed", ("not_run",): "not run"}.get(tuple(matches), "unknown")
            rows.append(f"- {label} — {status}")
    except errors:
        rows.append("Integration breakdown unavailable for this release attempt.")
    return "\n".join(rows)


if __name__ == "__main__":
    print(notes(os.environ["GITHUB_REPOSITORY"], os.environ.get("RELEASE_SHA") or os.environ["GITHUB_SHA"],
                int(os.environ["GITHUB_RUN_ID"]), int(os.environ["GITHUB_RUN_ATTEMPT"])))
