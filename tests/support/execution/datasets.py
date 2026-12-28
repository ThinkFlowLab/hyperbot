"""Prepare checksum-pinned public inputs and separate grading data before loading credentials."""

from base64 import b64encode
from hashlib import sha256
from io import BytesIO
import json
from pathlib import Path
import subprocess
import sys
import tarfile

from openpyxl import load_workbook
import pyarrow.parquet as pq

CONTESTS = {"1575_D", "1575_K", "1582_F2", "1606_E", "1608_D", "1615_E", "1618_F", "1622_D", "1623_D", "1623_E"}
BIGCODE = {19, 765, 771, 800, 854, 906, 963, 971, 988, 990}
SHEETS = {34033, 38074, 38823, 39515, 39931, 44389, 45635, 50768, 50952, 53167}


def fetch(directory, name, url, digest):
    path = directory / name
    if not path.exists():
        subprocess.run(["curl", "-fsSL", "--retry", "3", "--max-time", "180", "-o", str(path),
                        url if url.startswith("https://codeload.github.com/") else "https://huggingface.co/datasets/" + url], check=True)
    if sha256(path.read_bytes()).hexdigest() != digest:
        raise ValueError(f"{name} checksum mismatch")
    return path


def sheets(source):
    root = "spreadsheetbench_verified_400/"
    with tarfile.open(source) as archive:
        for record in json.load(archive.extractfile(root + "dataset.json")):
            key = record["id"]
            if key not in SHEETS:
                continue
            prefix = f"{root}spreadsheet/{key}/1_{key}_"
            raw = archive.extractfile(prefix + "init.xlsx").read()
            golden = archive.extractfile(prefix + "golden.xlsx").read()
            book = load_workbook(BytesIO(golden), data_only=True, read_only=True, keep_links=False)
            try:
                address = record["answer_position"]
                values = [[cell.value for cell in row] for row in book.active[address]]
                yield dict(id=key, prompt=record["instruction"], address=address, sheet=book.active.title,
                           workbook=b64encode(raw).decode(), expected=values)
            finally:
                book.close()


def prepare(directory):
    directory.mkdir(parents=True, exist_ok=True)
    contest = fetch(directory, "contest.parquet",
                    "deepmind/code_contests/resolve/802411c3010cb00d1b05bad57ca77365a3c699d6/"
                    "data/test-00000-of-00001-9c49eeff30aacaa8.parquet",
                    "aa426cbdb202bf8703b658bcb31fd1878ca7cfd33ca07d3b703dc94ca6a2b651")
    bigcode = fetch(directory, "v0.1.4-00000-of-00001.parquet",
                    "bigcode/bigcodebench-hard/resolve/298d2cc7b96612e15e47313c3603ee124cee0c1f/"
                    "data/v0.1.4-00000-of-00001.parquet",
                    "73a4270b43feb81abefad7bb1b592937c768ea45c3263bedc1cabd30a9a6ce79")
    sheet = fetch(directory, "spreadsheetbench_verified_400.tar.gz",
                  "KAKA22/SpreadsheetBench/resolve/ab0b742b0fc95b946f212d80ac7771b5531272e4/"
                  "spreadsheetbench_verified_400.tar.gz",
                  "10ef893dd29cb13ab97143ea787e68cdc9574a13873ab9a54e50b31dc03fc949")
    contest_fields = ["name", "description", "public_tests", "private_tests"]
    hard_fields = ["task_id", "complete_prompt", "test"]
    data = {
        "contests": [r for r in pq.read_table(contest, columns=contest_fields).to_pylist()
                     if r["name"].split(".")[0] in CONTESTS],
        "hard": [r for r in pq.read_table(bigcode, columns=hard_fields).to_pylist()
                 if int(r["task_id"].split("/")[-1]) in BIGCODE],
        "sheets": list(sheets(sheet)),
    }
    if any(len(group) != 10 for group in data.values()):
        raise ValueError("Incomplete benchmark")
    (directory / "challenges.json").write_text(json.dumps(data), encoding="utf-8")
    # Keep reference programs separate from the paid process. Never execute them on the host.
    controls = {}
    for row in pq.read_table(contest, columns=["name", "solutions"]).to_pylist():
        key = row["name"].split(".")[0]
        if key in CONTESTS:
            solutions = row["solutions"]
            controls["codecontests-" + key] = solutions["solution"][solutions["language"].index(3)]
    for row in pq.read_table(bigcode, columns=["task_id", "complete_prompt", "canonical_solution"]).to_pylist():
        key = row["task_id"].split("/")[-1]
        if int(key) in BIGCODE:
            controls["bigcodebench-hard-" + key] = row["complete_prompt"] + row["canonical_solution"]
    (directory / "controls.json").write_text(json.dumps(controls), encoding="utf-8")


if __name__ == "__main__":
    prepare(Path(sys.argv[1]))
