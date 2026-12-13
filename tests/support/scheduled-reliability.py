"""Summarize scheduled first attempts from read-only GitHub Actions metadata."""

from collections import Counter
import json
import subprocess


def api(path):
    response = subprocess.check_output(["gh", "api", "repos/ThinkFlowLab/hyperbot/actions/" + path])
    return json.loads(response)


def window(workflow, get=api):
    runs = get(f"workflows/{workflow}.yml/runs?event=schedule&branch=main&per_page=30")["workflow_runs"]
    selected = {r["id"]: r for r in runs if r["event"] == "schedule" and r["head_branch"] == "main"}
    rows = []
    for run in sorted(selected.values(), key=lambda r: (r["created_at"], r["id"]), reverse=True)[:30]:
        identifier = run["id"]
        first = run
        if run["run_attempt"] > 1:
            try:
                first = get(f"runs/{identifier}/attempts/1")
            except subprocess.CalledProcessError:
                first = {}
        if (first.get("id") != identifier or first.get("run_attempt") != 1
                or first.get("head_sha") != run["head_sha"]):
            result = "unknown"
        elif first.get("status") in ("queued", "in_progress", "waiting", "pending", "requested"):
            result = "pending"
        elif first.get("status") == "completed":
            result = first.get("conclusion") or "unknown"
        else:
            result = "unknown"
        rows.append({"id": identifier, "created": run["created_at"], "commit": run["head_sha"],
                     "attempts": run["run_attempt"], "first": result})
    counts = Counter(row["first"] for row in rows)
    complete = len(rows) == 30 and not counts["pending"] and not counts["unknown"]
    return {"workflow": workflow, "available": len(rows), "first_attempts": dict(counts),
            "rerun_ids": [row["id"] for row in rows if row["attempts"] > 1],
            "success_percent": 100 * counts["success"] / len(rows) if rows else None,
            "integration_target_met": counts["success"] >= 29 if complete and workflow == "integration" else None,
            "runs": rows}


if __name__ == "__main__":
    print(json.dumps([window("integration"), window("gaia-nightly")], indent=2))
