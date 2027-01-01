"""Partition the canonical Node base list and reconcile the reports from this run."""

import argparse
from pathlib import Path
import shutil
import sys
from xml.etree import ElementTree as ET

SHARDS = (1, 2, 3)


def partition(files):
    if len(files) < len(SHARDS) or len(set(files)) != len(files):
        raise ValueError("Empty shard or duplicate file in base selection")
    # Interleave the sorted paths to spread the slow system tests across runners.
    return {i: files[i - 1::len(SHARDS)] for i in SHARDS}


def combine(files, parts, output):
    expected = partition(files)
    if {p.name for p in parts.iterdir()} != {f"l2-part-{i}" for i in SHARDS}:
        raise ValueError("Missing or unexpected L2 shard")
    merged = ET.Element("testsuites")
    with (output / "unit-sdk-coverage.txt").open("w") as log:
        for i, selected in expected.items():
            part = parts / f"l2-part-{i}"
            if (part / "selected.txt").read_text().splitlines() != selected:
                raise ValueError(f"Shard {i} selected the wrong files")
            report = ET.parse(part / "cases.part").getroot()
            seen = set()
            for case in report.iter("testcase"):
                name = case.get("name")
                path = Path(case.get("file", "")).relative_to(Path.cwd()).as_posix()
                if not name or name in (path, case.get("file")) or (path, name) in seen:
                    raise ValueError(f"Empty or duplicate test in shard {i}: {path} {name}")
                seen.add((path, name))
            mismatch = {path for path, _ in seen} ^ set(selected)
            if mismatch:
                raise ValueError(f"Shard {i} JUnit file mismatch: {sorted(mismatch)}")
            merged.extend(report)
            print(f"Shard {i}: {len(selected)} files, {len(seen)} JUnit cases")
            with (part / "output.txt").open() as source:
                shutil.copyfileobj(source, log)
    ET.ElementTree(merged).write(output / "base-results.xml", encoding="utf-8", xml_declaration=True)
    for name in ("package", "minimal"):
        shutil.copyfile(parts / "l2-part-1" / f"{name}.part", output / f"{name}-results.xml")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument("--select", type=int, choices=SHARDS)
    mode.add_argument("--merge", type=Path)
    args = parser.parse_args()
    files = sys.stdin.read().splitlines()
    if args.select:
        print(*partition(files)[args.select], sep="\n")
    else:
        combine(files, args.merge, Path.cwd())
