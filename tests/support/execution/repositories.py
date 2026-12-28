"""Prepare repository snapshots with existing tests. Keep evaluation patches out of the uploads."""
import json
from pathlib import Path
import sys
import tarfile
from zipfile import ZipFile, ZIP_DEFLATED

from advanced import verified
from datasets import fetch

ARCHIVES = {
    "django-13344": "e5abee1b7fa0160dfe6e77566184bcc8cb540056300acf93398c8d9d927a904d",
    "django-16560": "eaf42aec956e5244d8bc82dad062af6415fe536ab16b70a25f380fadf31c3269",
    "xarray-6992": "0f084f82da20e914b179eb79fce7959f85a541315e682e14dc6829f0be859232",
    "django-13449": "3217f278642373a53e7d3916e1c72fa0025b3e9e5c15c9daa2ea08235dea87c9",
    "django-14631": "0d0069541cf1f8810305ee830a5170afd34584da050b9ef9e38a310f5fefc282",
    "sphinx-7590": "6396e7853ca44fbeda6dd5faffcda82ee327f86f6f4e7ad33acb5e7cf7920d7e",
    "django-15629": "aa7d56b65837c1fb1ca0e733241cb611d1c2c28baf508d1a5f3d135d0e6faac6",
    "sympy-13878": "7eff2c58e95b5580c6ae8c4c1fbd0f6dd59cc65888b205a1e0e8f77d970d71b2",
}


def prepare(root):
    root.mkdir(exist_ok=True, parents=True)
    records = []
    for row in verified(root):
        key = row["instance_id"].split("__")[1]
        if key not in ARCHIVES:
            continue
        package = key.split("-")[0]
        url = "https://codeload.github.com/" + row["repo"] + "/tar.gz/" + row["base_commit"]
        archive = fetch(root, key + ".tgz", url, ARCHIVES[key])
        with tarfile.open(archive) as tar, ZipFile(root / (key + ".zip"), "w", ZIP_DEFLATED) as snapshot:
            for item in tar:
                name = item.name.partition("/")[2]
                if not item.isfile() or not (name.startswith((package + "/", "tests/")) or name == "conftest.py"):
                    continue
                if package == "sphinx" or name.endswith((".py", ".html", ".txt", ".js", ".rst", ".jinja")) or "/locale/en/" in name:
                    snapshot.writestr(name, tar.extractfile(item).read())
            if package == "sympy":
                # This 2017 checkout imports ABCs from collections on Python < 3.10.
                snapshot.writestr("sitecustomize.py", "import collections, collections.abc\n"
                                  "for name in ('Mapping', 'MutableMapping', 'Callable', 'MutableSet', 'Iterable', 'Hashable'):\n"
                                  "    setattr(collections, name, getattr(collections.abc, name))\n")
        (root / (key + ".tests")).write_text(row["test_patch"], encoding="utf-8")
        (root / (key + ".reference")).write_text(row["patch"], encoding="utf-8")
        records.append(dict(key=key, issue=row["problem_statement"], difficulty=row["difficulty"]))
    if {r["key"] for r in records} != ARCHIVES.keys() or len(records) != 8:
        raise ValueError("Incomplete repository selection")
    (root / "repositories.json").write_text(json.dumps(records))


if __name__ == "__main__":
    prepare(Path(sys.argv[1]))
