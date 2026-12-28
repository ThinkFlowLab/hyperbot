"""Stage pinned Django source separately from the hidden SWE-bench regression suites."""
import json
from pathlib import Path
import sys
import tarfile
from zipfile import ZipFile, ZIP_DEFLATED

import pyarrow.parquet as pq
from datasets import fetch

PROJECTS = {
    "15128": ("queries", 425, "66c46356a53314a740dd83ca18afbba38be04c3b8b07c96b34fd674b3ce9f9a1"),
    "15503": ("model_fields.test_jsonfield", 88, "f61a38e870b0ade6727e42c8c004bb710d802f777e410f27cb905a65ae143af7"),
    "15957": ("prefetch_related", 113, "a5d557f112c6f29e3f6d9448f681db4ff8cd33a80c080119eb9c26450eacb1c5"),
    "16263": ("aggregation", 120, "a67c7ef44d1b488e60512485c99cabe3a937cb2983395a685fe2aa6393c82fd6"),
}


def verified(root):
    data = fetch(root, "test-00000-of-00001.parquet",
                 "princeton-nlp/SWE-bench_Verified/resolve/c104f840cc67f8b6eec6f759ebc8b2693d585d4a/data/test-00000-of-00001.parquet",
                 "a45b1fe4e2f0c8390b2b2938ac83e92ed5979000856808f3679c07812e9e6dcd")
    return pq.read_table(data).to_pylist()


def prepare(root):
    folder = root / "swe"
    folder.mkdir(exist_ok=True)
    projects = []
    for row in verified(root):
        key = row["instance_id"].removeprefix("django__django-")
        if key not in PROJECTS:
            continue
        suite, count, digest = PROJECTS[key]
        archive = fetch(folder, key + ".tgz", "https://codeload.github.com/django/django/tar.gz/" + row["base_commit"], digest)
        with tarfile.open(archive) as tar, ZipFile(folder / f"{key}.zip", "w", ZIP_DEFLATED) as src, \
                ZipFile(folder / f"{key}-tests.zip", "w", ZIP_DEFLATED) as tests:
            for item in tar:
                name = item.name.partition("/")[2]
                if not item.isfile() or not (name.endswith(".py") or "/locale/en/" in name):
                    continue
                if name.startswith(("django/", "tests/")):
                    target = src if name.startswith("django/") else tests
                    target.writestr(name, tar.extractfile(item).read())
            for path in (root / "deps").rglob("*.py"):
                tests.write(path, str(path.relative_to(root / "deps")))
            tests.writestr("tests.diff", row["test_patch"])
        (folder / f"{key}.diff").write_text(row["patch"])
        projects.append(dict(key=key, suite=suite, count=count, prompt=row["problem_statement"]))
    contests = pq.read_table(root / "contest.parquet", columns=["name", "description", "public_tests", "private_tests"])
    elite = [t for t in contests.to_pylist() if t["name"].split(".")[0] in {"1580_D", "1608_E", "1586_G", "1608_F"}]
    if len(elite) != 4 or len(projects) != 4:
        raise ValueError("Incomplete advanced selection")
    (root / "advanced.json").write_text(json.dumps(dict(projects=projects, elite=elite)))


if __name__ == "__main__":
    prepare(Path(sys.argv[1]))
