"""One plan per run. Shard only the weekly pass, retaining first-attempt coverage."""
from datetime import datetime, timezone
import json
import os
from pathlib import Path
import sys

# Pinned eligible size, daily sample, maximum weekly shard, fixed daily controls.
BANKS = {"tau2": (40, 6, 20, 2), "appworld": (168, 12, 24, 3), "terminal": (4, 2, 4, 1),
         "atlas": (7, 3, 7, 1), "locomo": (1986, 32, 72, 8), "assistantbench": (33, 4, 17, 1)}


def plan(full, day):
    tasks = []
    for track, (size, count, chunk, fixed) in BANKS.items():
        for start in range(0, size if full else 1, chunk):
            rotating = count - fixed
            tasks.append(dict(track=track, pool=size, offset=start if full else day * rotating % (size - fixed),
                              fixed=0 if full else fixed, count=min(chunk, size - start) if full else count))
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
            anchor = job["fixed"]
            allowed = set(range(anchor)) | {anchor + (job["offset"] + i) % (size - anchor)
                                           for i in range(job["count"] - anchor)}
            if (doc["track"] != track or doc["pool"] != size or doc["selected"] != job["count"]
                    or doc["model"] != "deepseek-flash" or doc["version"] != 1):
                raise ValueError("Unexpected shard")
            for case in doc["cases"]:
                allowed.remove(case["index"])
                results.append(case)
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
