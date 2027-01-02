"""One plan per run. Shard the selected IDs, retaining first-attempt coverage."""
from datetime import datetime, timezone
import json
import os
from pathlib import Path
import sys

# Pinned eligible size, daily sample, maximum shard, fixed daily controls.
BANKS = {"tau2": (40, 26, 20, 2), "appworld": (168, 72, 24, 3), "terminal": (20, 20, 5, 1),
         "atlas": (20, 20, 5, 1), "locomo": (1986, 145, 73, 8), "assistantbench": (33, 20, 20, 1)}


def plan(full, day):
    tasks = []
    for track, (size, count, chunk, fixed) in BANKS.items():
        indices = list(range(size))
        if not full:
            width = count - fixed
            indices = indices[:fixed] + [fixed + (day * width + i) % (size - fixed) for i in range(width)]
        for start in range(0, len(indices), chunk):
            shard = indices[start:start + chunk]
            tasks.append(dict(track=track, pool=size, offset=start, count=len(shard), indices=shard))
    return dict(mode="weekly" if full else "sample", include=tasks)


def merge(spec, root):
    incomplete = False
    for track, (size, sample, _, fixed) in BANKS.items():
        results = []
        total = size if spec["mode"] == "weekly" else sample
        for job in spec["include"]:
            if job["track"] != track:
                continue
            path = root / f"{track}-{job['offset']}.json"
            if not path.is_file():
                continue
            doc = json.loads(path.read_text())
            allowed = set(job["indices"])
            if (doc["track"] != track or doc["pool"] != size or doc["selected"] != job["count"]
                    or doc["model"] != "deepseek-flash" or doc["version"] != 1):
                raise ValueError("Unexpected shard")
            for case in doc["cases"]:
                allowed.remove(case["index"])
                results.append(case)
        if len({case["index"] for case in results}) != len(results):
            raise ValueError("Duplicate case across shards")
        if len(results) != total:
            incomplete = True
        report = dict(version=1, track=track, pool=size, mode=spec["mode"], selected=total,
                      model="deepseek-flash", fixed=fixed, cases=results)
        (root / f"{track}-results.json").write_text(json.dumps(report))
        print(f"{track} · {len(results)} of {total} recorded · pool {size}")
    return int(incomplete)


if __name__ == "__main__":
    if sys.argv[1] == "merge":
        sys.exit(merge(json.loads(os.environ["PLAN"]), Path("parts")))
    day = int(datetime.now(timezone.utc).timestamp() // 86400)
    # Skip Saturday UTC in the rotation. Sunday morning in China is the weekly run.
    print(json.dumps(plan(os.getenv("FULL") == "true", day - (day + 4) // 7)))
