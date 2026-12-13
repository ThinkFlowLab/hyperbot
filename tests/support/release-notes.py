"""Render only public, commit-matched release evidence after the candidate gate."""

import json
import os
from pathlib import Path
import runpy
import subprocess
from tempfile import TemporaryDirectory


check = runpy.run_path(str(Path(__file__).with_name("check-gaia-gate.py")))["check"]
labels = {"reference_e2e": "Reference apps (fixture)", "advanced_e2e": "SDK and Chat (fixture)",
          "desktops": "Linux desktops", "model": "DeepSeek (live)", "connector": "Composio (live)",
          "live_group": "Group briefing (live)"}
errors = (ValueError, KeyError, TypeError, AttributeError, OSError, subprocess.SubprocessError, StopIteration)


def gh(*args):
    return subprocess.check_output(["gh", *args], stderr=subprocess.DEVNULL, timeout=45)


def download(identifier, artifact, *files):
    with TemporaryDirectory() as directory:
        gh("run", "download", str(identifier), "-n", artifact, "-D", directory)
        return [json.loads((Path(directory) / file).read_text()) for file in files]


def benchmark(repo, sha):
    try:
        path = f"repos/{repo}/actions/workflows/gaia-nightly.yml/runs?head_sha={sha}&branch=main&per_page=100"
        runs = json.loads(gh("api", path))["workflow_runs"]
        run = next(r for r in runs if r["head_sha"] == sha and r["head_branch"] == "main"
                   and r["head_repository"]["full_name"] == repo and r["path"] == ".github/workflows/gaia-nightly.yml"
                   and r["event"] in ("schedule", "workflow_dispatch") and r["status"] == "completed"
                   and r["run_attempt"] == 1)
        identifier = int(run["id"])
        summary, source = download(identifier, "gaia-validation-aggregate", "summary.json", "provenance.json")
        if source["commit"] != sha or source["modified"] is not False or source["attempt"] != 1 or summary["attempt"] != 1:
            raise ValueError()
        check(summary, 0)
        score = summary["correct"]
        if type(score) is not int or not 0 <= score <= summary["browser_verified"] <= 165:
            raise ValueError()
        return f"[GAIA first pass](https://github.com/{repo}/actions/runs/{identifier}) scored {score}/165."
    except errors:
        return "GAIA first pass unavailable for this commit."


def notes(repo, sha, identifier, attempt):
    link = f"https://github.com/{repo}/actions/runs/{identifier}/attempts/{attempt}"
    rows = ["## Candidate evidence", "", f"[Release checks]({link}) passed for [`{sha[:12]}`]"
            f"(https://github.com/{repo}/commit/{sha}), including the headless install and previous SDK.",
            "", benchmark(repo, sha), ""]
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
    print(notes(os.environ["GITHUB_REPOSITORY"], os.environ["GITHUB_SHA"],
                int(os.environ["GITHUB_RUN_ID"]), int(os.environ["GITHUB_RUN_ATTEMPT"])))
