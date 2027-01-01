"""Split browser files and restore the reference workflow's shared evidence."""

import argparse
import json
from pathlib import Path
import shutil
from xml.etree import ElementTree as ET

SHARDS = (1, 2)


def partition(files):
    if len(files) != len(set(files)):
        raise ValueError("Duplicate Chat file")
    # The longest suite (Chat) takes about as long as GAIA and scenarios together.
    heavy = {"chat.test.mjs": 1, "gaia.test.mjs": 2, "scenarios.test.mjs": 2}
    groups = {i: [] for i in SHARDS}
    rest = []
    for path in sorted(files):
        shard = heavy.get(Path(path).name)
        if shard:
            groups[shard].append(path)
        else:
            rest.append(path)
    groups[1].extend(rest[1::2])
    groups[2].extend(rest[::2])
    if not all(groups.values()):
        raise ValueError("Empty Chat shard")
    return groups


def combine(files, parts, output):
    if {part.name for part in parts.iterdir()} != {f"chat-part-{i}" for i in SHARDS}:
        raise ValueError("Missing or unexpected Chat shard")
    merged = ET.Element("testsuites")
    durations = []
    for i, selected in partition(files).items():
        part = parts / f"chat-part-{i}"
        report = ET.parse(part / "chat.part").getroot()
        seen = set()
        for case in report.iter("testcase"):
            file = case.get("file", "")
            path = Path(file).relative_to(Path.cwd()).as_posix()
            name = case.get("name")
            if not name or name in (path, file) or (path, name) in seen:
                raise ValueError(f"Empty or duplicate Chat case: {path} {name}")
            seen.add((path, name))
        mismatch = set(selected) ^ {path for path, _ in seen}
        if mismatch:
            raise ValueError(f"Chat shard {i} file mismatch: {sorted(mismatch)}")
        durations.append(int((part / "duration.part").read_text()))
        merged.extend(report)
        print(f"Chat shard {i}: {len(selected)} files, {len(seen)} cases")
    ET.ElementTree(merged).write(output / "chat-results.xml", encoding="utf-8", xml_declaration=True)
    (output / "chat-e2e-timing.json").write_text(json.dumps({"duration_ms": max(durations)}) + "\n")
    task = parts / "chat-part-2"
    shutil.copyfile(task / "task.part", output / "task-results.xml")
    shutil.copyfile(task / "task-time.part", output / "task-e2e-timing.json")
    for case in merged.iter("testcase"):
        if any(case.find(tag) is not None for tag in ("failure", "error", "skipped")):
            raise ValueError(f"Chat case did not pass: {case.get('name')}")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument("--select", type=int, choices=SHARDS)
    mode.add_argument("--merge", type=Path)
    parser.add_argument("files", nargs="+")
    args = parser.parse_args()
    if args.select:
        print(*partition(args.files)[args.select], sep="\n")
    else:
        combine(args.files, args.merge, Path.cwd())
