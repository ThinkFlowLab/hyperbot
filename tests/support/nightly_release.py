"""Match the two L4 reports and prepare a reproducible release tree off main."""

from datetime import date, datetime, timedelta, timezone
import json
import os
from pathlib import Path
import re
import subprocess
import sys


def local_day(run):
    return datetime.fromisoformat(run["created_at"]).astimezone(timezone(timedelta(hours=8))).date()


def match(repo, trigger, runs):
    day = local_day(trigger)
    selected = {}
    for workflow in ("integration", "gaia-nightly"):
        run = next((r for r in runs[workflow] if r["event"] == "schedule" and r["head_branch"] == "main"
                    and r["head_repository"]["full_name"] == repo and local_day(r) == day
                    and r["path"] == f".github/workflows/{workflow}.yml"), None)
        if not run or run["status"] != "completed" or run["conclusion"] != "success":
            return {}
        if run["head_sha"] != trigger["head_sha"]:
            raise ValueError("L4 runs tested different commits")
        selected[workflow] = int(run["id"])
    if trigger["id"] not in selected.values():
        return {}
    return {"day": day.isoformat(), **selected}


def version_for(day, tags):
    versions = {}
    for line in tags:
        tag, _, title = line.partition(" ")
        if re.fullmatch(r"v\d+\.\d+\.\d+", tag):
            versions[tuple(map(int, tag[1:].split(".")))] = title
    major, minor, patch = latest = max(versions)
    stamp = re.fullmatch(r"Hyperbot daily (\d{4}-\d{2}-\d{2})", versions[latest])
    if stamp and stamp[1] > day:
        raise ValueError("Cannot publish an older daily build")
    if not stamp or stamp[1] != day:
        patch += 1
    return f"{major}.{minor}.{patch}"


def git(*args, **kwargs):
    return subprocess.check_output(["git", *args], text=True, **kwargs).strip()


def prepare(day):
    if git("status", "--porcelain"):
        raise ValueError("Prepare a daily release only in a clean checkout")
    day = date.fromisoformat(day).isoformat()
    tags = git("for-each-ref", "--format=%(refname:strip=2) %(subject)", "refs/tags").splitlines()
    version = version_for(day, tags)
    source = git("rev-parse", "HEAD")
    old = json.loads(Path("package.json").read_text())["version"]
    if version.split(".")[:2] != old.split(".")[:2]:
        raise ValueError("Publish a new major or minor line manually")
    for path in [Path("package.json"), *Path("apps").glob("*/package.json"),
                 *Path("packages").glob("*/package.json"), Path("examples/task-app/package.json")]:
        text = path.read_text()
        if json.loads(text)["version"] != old:
            raise ValueError(f"Inconsistent source version in {path}")
        updated = re.sub(r'("version"\s*:\s*)"' + re.escape(old) + '"', rf'\1"{version}"', text, count=1)
        if json.loads(updated)["version"] != version:
            raise ValueError(f"Unable to update {path}")
        path.write_text(updated)
    for path in [Path("README.md"), *Path("docs").glob("*.md"), *Path("examples").glob("*/README.md")]:
        path.write_text(path.read_text().replace(old, version))
    guide = Path(f"docs/releases/v{old}.md").read_text()
    install = guide.split("## Installing the release\n", 1)[1].split("## Verification results", 1)[0]
    target = Path(f"docs/releases/v{version}.md")
    target.write_text(f"# Hyperbot v{version}\n\nDaily release for {day} from main commit `{source}`. "
                      "Back up the database and storage before upgrading.\n\n## Installing the release\n"
                      + install.replace(old, version))
    git("add", "-u")
    git("add", str(target))
    identity = {f"GIT_{role}_{field}": value for role in ["AUTHOR", "COMMITTER"]
                for field, value in [("NAME", "github-actions[bot]"), ("EMAIL", "41898282+github-actions[bot]@users.noreply.github.com"),
                                     ("DATE", f"{day}T02:00:00+08:00")]}
    commit = git("commit-tree", git("write-tree"), "-p", source, "-m", f"Hyperbot daily {day}",
                 env={**os.environ, **identity})
    return {"version": version, "commit": commit}


if __name__ == "__main__":
    if sys.argv[1] == "match":
        repo = os.environ["GITHUB_REPOSITORY"]
        trigger = json.loads(Path(os.environ["GITHUB_EVENT_PATH"]).read_text())["workflow_run"]
        runs = {}
        for workflow in ("integration", "gaia-nightly"):
            url = f"repos/{repo}/actions/workflows/{workflow}.yml/runs?branch=main&event=schedule&per_page=10"
            runs[workflow] = json.loads(subprocess.check_output(["gh", "api", url]))["workflow_runs"]
        outputs = match(repo, trigger, runs)
    elif sys.argv[1] == "prepare":
        outputs = prepare(sys.argv[2])
    else:
        raise SystemExit("Expected match or prepare")
    with open(os.environ["GITHUB_OUTPUT"], "a") as out:
        for key, value in outputs.items():
            print(f"{key}={value}", file=out)
