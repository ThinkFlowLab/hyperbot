"""Prepare repository snapshots with existing tests. Keep evaluation patches out of the uploads."""
import json
from pathlib import Path
import sys
import tarfile
from zipfile import ZipFile, ZIP_DEFLATED

from advanced import verified
from datasets import fetch

ARCHIVES = {
    "django-10880": "5e5946fa3668295ba33cd891ac45a7a7e13ce88ac82d00d15fbcce5059fede70",
    "django-11066": "2d6536e9cd0af6c48e1b166b63f8f40ca3a4cc4f9eca6cec20ad55162f2d60ef",
    "django-11087": "f790fb16e5166a3f9e9b3a7058989aabd819bc86224edf68e8c61ea0889ba210",
    "django-11119": "2687236bd38c6c9bbaff5780ee779751d2525f8bd97ea09ec4471bdbfb54cf7e",
    "django-11179": "f0a2f799f9ee4f62a51aca4715916be3023b816f8753cc459b4cfb3d85f8e80b",
    "django-11265": "aa01fa9dee0375b594dcea1080ed856c6967b725d326a15d68aa671b5d2b68c5",
    "django-11490": "edab92910fde5e1f64f6184cf4604fd19068138b1cc0223dae2d65f3267436db",
    "django-11820": "d69a8ae75a8d7d817bbd453dafb535853845761fff81c852a385ab350ea858c5",
    "django-11885": "e962b5b8d476891ed903b1976d28adf6d9ee4830f5822d59ba30f66fa85c9a5e",
    "django-11951": "4fc1a39936f5d6fcf3c489bd43472f690bd068bec42c9aa0cba5ac5b06496f28",
    "django-12039": "46dc84fc96b539b0c86f1cec010c23f05db1811079210d5c07807673aeb8aacc",
    "django-12050": "317e3de4e4ebeccbdbe5c0fa1919331158a104ab8d77d2c5e98291ef0d7dd3d6",
    "django-12273": "baf01e4c0edd055641d32ccecc833c9bad2a1cc1005eda837f8e32696755f2cf",
    "django-12965": "75258773906eb9dcd42ef4b23920162927da3e7348049be4e720bfa4d67f9b84",
    "django-13012": "e4d13871472577c66a6dd9234e0b137386c074b9debf5f0a89f51e4aa4ee83e8",
    "django-13112": "fb49bb6ae96bd9f1fb3f39be5749f5994cda0c45b0c53319e74389fd20b8b5d6",
    "django-13158": "9199dd1e88b8c080ce0c4c5fbda1abaafad884f4c18884eca87cde75776665e7",
    "django-13363": "76e4fe8902aecc46022292d1ef251783766514b2106188a66a4d86b319fd0af7",
    "django-13670": "e8706e1de0fc32394a6516716b8b2c3f812862a1dc4a6c0753a2932b16077feb",
    "django-13786": "d70d1536cb0dd9461a3476684482835b8838d3d5d6ec06083fbe2ee73ad16fc8",
    "django-13810": "731b856c07e06d12550444e39d4f7239b276417a79bb3bcf002ae939c5f412a8",
    "django-13925": "f3d7a03efaa358db602d3ff78fe55649354d90bbc9815e4aad0a6c4253ff13df",
    "django-13933": "c335ab49b6c68af33bb87de116533f379fc593e51b305e93bc1ad1445ff8db5a",
    "django-14089": "377f9d456358c4198f84b8548805e4c7d071aa864815fbf40ab688088e8c643e",
    "django-14373": "f6f8a7f8233d17fdb48182b9706a0aa8bbf674ee1b256ace285390a9d1b8aa02",
    "django-14559": "f1399f4576900faadccb5a9aa81bf8b70034d1f22cd16f56a45755dea195fa45",
    "django-15127": "6fc9d06542e6d46871b2fb9da8f988433455c35c29b689d6e3c897b715785ce4",
    "django-15368": "893bc8135e8e67b2f5788f47b2d4cd92018533c33f4508d4aa5ace5e63602be1",
    "django-15851": "a47e651196a0158e24d28cc458f2f206d6be3a54a66b79bbb5546270895f4f02",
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
                if name.endswith((".py", ".html", ".txt", ".js", ".rst", ".jinja")) or "/locale/en/" in name:
                    snapshot.writestr(name, tar.extractfile(item).read())
        # Exact upstream test identifiers stay on the grading side.
        expectations = {k: json.loads(row[k]) for k in ("FAIL_TO_PASS", "PASS_TO_PASS")}
        if not all(expectations.values()):
            raise ValueError("Missing Verified test labels")
        (root / (key + ".expected")).write_text(json.dumps(expectations))
        (root / (key + ".tests")).write_text(row["test_patch"], encoding="utf-8")
        (root / (key + ".reference")).write_text(row["patch"], encoding="utf-8")
        records.append(dict(key=key, issue=row["problem_statement"], difficulty=row["difficulty"]))
    if {r["key"] for r in records} != ARCHIVES.keys() or len(records) != len(ARCHIVES):
        raise ValueError("Incomplete repository selection")
    (root / "repositories.json").write_text(json.dumps(records))


if __name__ == "__main__":
    prepare(Path(sys.argv[1]))
