"""Propose the latest stable Agent Core release without running upstream code."""

import json
import os
from pathlib import Path
import re
import subprocess
import sys
import tomllib

UPSTREAM = "openJiuwen-ai/agent-core"
WORKER = Path("packages/agent-core/worker/requirements.txt")
SDK = Path("packages/python-sdk/pyproject.toml")
VERSION = r"[0-9]+\.[0-9]+\.[0-9]+"


def run(*args):
    return subprocess.check_output(args, text=True).strip()


def candidate(release, requirements, project):
    tag = release["tag_name"]
    if release["draft"] or release["prerelease"] or not re.fullmatch("v" + VERSION, tag):
        return None
    pin, = re.findall(r"^openjiuwen==(" + VERSION + r")$", requirements, re.M)
    goals = tomllib.loads(project)["project"]["optional-dependencies"]["goals"]
    if f"openjiuwen=={pin}" not in goals or project.count(f'"openjiuwen=={pin}"') != 1:
        raise ValueError("Check Worker and Python SDK goals pins")
    latest = tag[1:]
    if tuple(map(int, latest.split("."))) > tuple(map(int, pin.split("."))):
        return pin, latest


def check_wheel(version):
    report = run(sys.executable, "-m", "pip", "install", "--dry-run", "--ignore-installed",
                 "--only-binary=:all:", "--no-deps", "--disable-pip-version-check", "--quiet",
                 "--index-url", "https://pypi.org/simple", "--report", "-", f"openjiuwen=={version}")
    wheel, = json.loads(report)["install"]
    if wheel["is_yanked"] or wheel["metadata"]["version"] != version:
        raise ValueError("Expected the matching non-yanked PyPI wheel")


def propose(repo):
    release = json.loads(run("gh", "api", f"repos/{UPSTREAM}/releases/latest"))
    requirements, project = WORKER.read_text(), SDK.read_text()
    update = candidate(release, requirements, project)
    if not update:
        return "No newer stable Agent Core release."
    old, new = update
    branch = f"deps/openjiuwen-{new}"
    head = f"{repo.split('/')[0]}:{branch}"
    prs = json.loads(run("gh", "api", f"repos/{repo}/pulls?state=all&base=main&head={head}"))
    if prs:
        return f"Already proposed openjiuwen {new} in {prs[0]['html_url']}"
    check_wheel(new)
    title = f"Update openjiuwen from {old} to {new}"
    before, after = f"openjiuwen=={old}", f"openjiuwen=={new}"
    WORKER.write_text(re.sub(r"^" + re.escape(before) + r"$", after, requirements, flags=re.M))
    SDK.write_text(project.replace(f'"{before}"', f'"{after}"'))
    run("git", "add", "--", str(WORKER), str(SDK))
    run("gh", "auth", "setup-git")
    ref = f"refs/heads/{branch}"
    if run("git", "ls-remote", "--heads", "origin", ref):
        # A previous run may have pushed successfully before PR creation failed.
        run("git", "fetch", "origin", ref)
        run("git", "diff", "--cached", "--exit-code", "--quiet", "FETCH_HEAD")
    else:
        run("git", "-c", "user.name=github-actions[bot]", "-c",
            "user.email=41898282+github-actions[bot]@users.noreply.github.com", "commit", "-m", title)
        run("git", "push", "origin", f"HEAD:{ref}")
    body = (f"Refs #310\n\n[Agent Core v{new}](https://github.com/{UPSTREAM}/releases/tag/v{new}) "
            f"has a matching Python 3.12 wheel. Both the Worker and SDK goals move from {old} to {new}.\n\n"
            "Review fixture-only L1–L3 results and version-specific Worker behavior. "
            "The GAIA settings fingerprint includes Agent Core. Resolve baseline compatibility "
            "before merge to avoid blocking nightly publication.")
    return run("gh", "pr", "create", "--repo", repo, "--base", "main", "--head", branch,
               "--draft", "--title", title, "--body", body)


if __name__ == "__main__":
    result = propose(os.environ["GITHUB_REPOSITORY"])
    print(result)
    with open(os.environ["GITHUB_STEP_SUMMARY"], "a") as summary:
        print(result, file=summary)
