"""Plan and verify first-pass group chat shards without publishing case data."""
import json
import os
from pathlib import Path
import sys

DOMAINS = {"Finance": 214, "Healthcare": 130, "Manufacturing": 158, "Technology": 213}
SHARDS = {"ambient": 24, "groupmem": 4}


def plan(mode):
    jobs = []
    for track, count in SHARDS.items():
        shards = count if mode == "weekly" else 1
        jobs.extend(dict(track=track, shard=i, shards=shards, mode=mode) for i in range(shards))
    return jobs


def merge(track, mode, root):
    weekly = mode == "weekly"
    total = {"ambient": 1212 if weekly else 20, "groupmem": 715 if weekly else 24}[track]
    report = dict(version=1, benchmark=track, model="deepseek-flash", mode=mode, total=total,
                  passed=0, turns=0, calls=0, usageGaps=0)
    seen = set()
    for job in plan(mode):
        if job["track"] != track:
            continue
        i = job["shard"]
        part = json.loads((root / f"{track}-{i}.json").read_text())
        if any(part[k] != report[k] for k in ("version", "benchmark", "mode", "model")) or part["shard"] != i:
            raise ValueError("Unexpected group shard")
        ids = part["ids"]
        if len(ids) != part["total"] or len(set(ids)) != len(ids) or seen.intersection(ids):
            raise ValueError("Duplicate or missing group cases")
        seen.update(ids)
        for key in ("passed", "turns", "calls", "usageGaps"):
            if type(part[key]) is not int or part[key] < 0:
                raise ValueError("Invalid count")
            report[key] += part[key]
        if part["passed"] > len(ids):
            raise ValueError("Invalid pass count")
        if track == "ambient":
            counts = report.setdefault("counts", dict(tp=0, tn=0, fp=0, fn=0))
            if len(ids) != len(range(i, total, job["shards"])) or sum(part["counts"].values()) != part["turns"]:
                raise ValueError("Incomplete Ambient shard")
            for key in counts:
                counts[key] += part["counts"][key]
        else:
            domains = report.setdefault("domains", {})
            if (domains.keys() & part["domains"].keys() or part["turns"] != 2 * len(ids)
                    or sum(d["passed"] for d in part["domains"].values()) != part["passed"]):
                raise ValueError("Invalid GroupMemBench shard")
            domains.update(part["domains"])
    if len(seen) != total:
        raise ValueError("Incomplete group benchmark")
    if track == "ambient" and weekly and report["turns"] != 16222:
        raise ValueError("Incomplete Ambient turns")
    if track == "groupmem" and {k: v["total"] for k, v in report["domains"].items()} != {
            k: n if weekly else 6 for k, n in DOMAINS.items()}:
        raise ValueError("Incomplete domain")
    return report


if __name__ == "__main__":
    mode = "weekly" if os.environ["FULL"] == "true" else "sample"
    if sys.argv[1] == "plan":
        print(json.dumps(plan(mode)))
    else:
        track = sys.argv[2]
        report = merge(track, mode, Path("parts"))
        Path(f"{track}-results.json").write_text(json.dumps(report))
        with open(os.environ["GITHUB_STEP_SUMMARY"], "a") as summary:
            print(f"{track} ({mode}) · {report['passed']}/{report['total']} · {report['calls']} calls", file=summary)
