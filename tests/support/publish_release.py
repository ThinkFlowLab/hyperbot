"""Publish only the tested distribution under the workflow's publication lock."""

import base64
from datetime import date
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile

from nightly_release import git, plan, published, release_history


def gh(*args):
    subprocess.run(["gh", "release", *args], check=True)


def publish(out, notes):
    env = os.environ
    channel, tag, sha = env["CHANNEL"], "v" + env["VERSION"], env["RELEASE_SHA"]
    tested = env["TESTED"] or sha
    if not re.fullmatch("[0-9a-f]{40}", tested) or git("rev-parse", "HEAD") != sha:
        raise ValueError("Invalid source revision")
    if channel != "manual" and (tested != env["REPRODUCED"] or git("rev-parse", tested + "^") != sha):
        raise ValueError("Candidate does not reproduce the tested commit")

    releases = release_history()
    existing = next((r for r in releases if r["tag_name"] == tag), None)
    tagged = git("tag", "--list", tag)
    if tagged:
        if git("rev-parse", f"refs/tags/{tag}^{{commit}}") != tested:
            raise ValueError("Tag belongs to a different commit")
    elif existing and (not existing["draft"] or channel != "manual"):
        raise ValueError("Missing tested tag")
    if existing:
        if not existing["draft"]:
            print("Already published", tag)
            return
        if existing["target_commitish"] != tested:
            raise ValueError("Draft belongs to a different commit")

    if channel == "manual":
        if tagged:
            raise ValueError("Manual release tag already exists")
        if tuple(map(int, tag[1:].split("."))) <= tuple(map(int, published(releases)[1:].split("."))):
            raise ValueError("Manual release must advance the stable version")
    else:
        current = plan(channel, date.fromisoformat(env["DAY"]), sha, releases)
        if current.get("version") != env["VERSION"] or current["previous"] != env["PREVIOUS"]:
            raise ValueError("Release history changed during validation")
        if not tagged:
            subprocess.run(["gh", "auth", "setup-git"], check=True)
            git("push", "origin", f"{tested}:refs/tags/{tag}")

    nightly = channel == "nightly"
    evidence = base64.b64decode(env["EVIDENCE"], validate=True).decode()
    generated = out / "notes.md"
    generated.write_text((evidence + "\n\n" + notes.read_text()) if nightly
                         else (notes.read_text() + "\n\n" + evidence))
    if not existing:
        gh("create", tag, "--target", tested, "--draft", "--title", "Hyperbot " + tag, "--notes-file", generated)
    files = [*out.glob("*.tgz"), *out.glob("*.tar.gz"), out / "SHA256SUMS"]
    gh("upload", tag, *files, "--clobber")
    with tempfile.TemporaryDirectory() as folder:
        gh("download", tag, "--dir", folder)
        if ({p.name for p in Path(folder).iterdir()} != {p.name for p in files}
                or Path(folder, "SHA256SUMS").read_bytes() != (out / "SHA256SUMS").read_bytes()):
            raise ValueError("Unexpected draft assets")
        subprocess.run(["sha256sum", "--check", "SHA256SUMS"], cwd=folder, check=True)
    gh("edit", tag, "--notes-file", generated, "--draft=false",
       "--prerelease=true" if nightly else "--prerelease=false", "--latest=false" if nightly else "--latest")


if __name__ == "__main__":
    publish(Path(sys.argv[1]), Path(sys.argv[2]))
