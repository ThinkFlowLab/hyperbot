"""Plan each release against published history and a single main revision."""

from datetime import date, datetime, timedelta, timezone
import json
import os
from pathlib import Path
import re
import subprocess
import sys
from tempfile import TemporaryDirectory


STABLE = r"v(\d+)\.(\d+)\.(\d+)"
NIGHTLY = STABLE + r"-nightly\.(\d{8})"
GENERATED = r"Hyperbot (daily|nightly|stable) (\d{4}-\d{2}-\d{2})"


def git(*args, **kwargs):
    return subprocess.check_output(["git", *args], text=True, **kwargs).strip()


def api(path):
    return json.loads(subprocess.check_output(["gh", "api", f"repos/{os.environ['GITHUB_REPOSITORY']}/{path}"]))


def release_history():
    path = f"repos/{os.environ['GITHUB_REPOSITORY']}/releases?per_page=100"
    fields = ".[] | {tag_name, target_commitish, draft, prerelease} | @json"
    rows = subprocess.check_output(["gh", "api", path, "--paginate", "--jq", fields], text=True)
    return [json.loads(row) for row in rows.splitlines()]


def local_day(run):
    return datetime.fromisoformat(run["created_at"]).astimezone(timezone(timedelta(hours=8))).date()


def evidence(repo, day, head, runs, channel):
    selected = {}
    for workflow in ("integration", "gaia-nightly"):
        selected[workflow] = next((r for r in runs[workflow] if r["event"] == "schedule"
                                   and r["head_branch"] == "main" and r["head_repository"]["full_name"] == repo
                                   and local_day(r) == day and r["path"] == f".github/workflows/{workflow}.yml"), None)
    # Pin to the nightly source even if the default branch has advanced since 02:00.
    sha = (selected["integration"] or selected["gaia-nightly"] or {}).get("head_sha", head)
    if channel == "manual" or not re.fullmatch("[0-9a-f]{40}", sha):
        sha = head
    result = {"sha": sha}
    for name, run in selected.items():
        key = name.split("-")[0]
        if not run:
            status = "missing"
        elif run["head_sha"] != sha:
            status = "different commit"
        else:
            result[key] = int(run["id"])
            status = run["conclusion"] if run["status"] == "completed" else "pending"
            if key == "gaia" and run["run_attempt"] != 1:
                status = "first pass unavailable"
        result[key + "_status"] = status
    return result


def published(releases, nightly=False):
    versions = {}
    for release in releases:
        match = re.fullmatch(NIGHTLY if nightly else STABLE, release["tag_name"])
        if match and not release["draft"] and release["prerelease"] == nightly:
            versions[tuple(map(int, match.groups()))] = release["tag_name"]
    return versions.get(max(versions)) if versions else None


def source_of(tag):
    subject = git("show", "-s", "--format=%s", f"refs/tags/{tag}^{{commit}}")
    generated = re.fullmatch(GENERATED, subject)
    rev = f"refs/tags/{tag}^{{commit}}" + ("^" if generated else "")
    return git("rev-parse", rev), date.fromisoformat(generated[2]) if generated else None


def plan(channel, day, sha, releases):
    stable = published(releases)
    if not stable:
        raise ValueError("A published stable SDK is required")
    base, _ = source_of(stable)
    git("merge-base", "--is-ancestor", base, sha)
    sdk = git("rev-parse", f"refs/tags/{stable}^{{commit}}")
    if channel == "manual":
        return {"sdk": sdk}
    nightly = channel == "nightly"
    last = published(releases, True) if nightly else stable
    previous, stamp = source_of(last or stable)
    git("merge-base", "--is-ancestor", previous, sha)
    if stamp and stamp >= day:
        return {"skip": f"Already published {last} for {stamp} or later"}
    paths = ["packages", "apps", "examples", "package.json", "pnpm-lock.yaml", "pnpm-workspace.yaml",
             "tsconfig*.json", "patches", "Dockerfile", "scripts",
             ":(exclude)**/test/**", ":(exclude)**/tests/**", ":(exclude)**/*.test.*"]
    if not git("diff", "--name-only", previous, sha, "--", *paths):
        return {"skip": f"No distribution changes since {last or stable}"}
    major, minor, patch = map(int, stable[1:].split("."))
    version = f"{major}.{minor}.{patch + 1}" + (f"-nightly.{day:%Y%m%d}" if nightly else "")
    return {"day": day.isoformat(), "sdk": sdk, "version": version, "previous": previous}


def failure_reason(key, run):
    # Only emit fixed labels. Never include a provider response or individual task.
    artifact, file = ("long-memory", "long-memory.json") if key == "integration" else (
        "gaia-validation-aggregate", "summary.json")
    try:
        with TemporaryDirectory() as folder:
            subprocess.run(["gh", "run", "download", str(run), "-n", artifact, "-D", folder],
                           check=True, timeout=45, stderr=subprocess.DEVNULL)
            data = json.loads(Path(folder, file).read_text())
        if key == "integration":
            if data["judgeFailures"].get("http_429") or data["runFailures"].get("model_http_429"):
                return "provider rate limit (HTTP 429)"
            if data["judgeFailures"] or data["runFailures"]:
                return "evaluation errors"
            if data["pass"] is False:
                return "LongMemEval quality gate"
        elif data["infrastructure"]["tasks"]:
            return "GAIA infrastructure errors"
    except (OSError, ValueError, TypeError, KeyError, AttributeError, subprocess.SubprocessError):
        return "diagnostics unavailable"
    return "inspect failed gate"


def decide():
    env = os.environ
    channel = env["CHANNEL"]
    day = local_day(api("actions/runs/" + env["GITHUB_RUN_ID"]))
    runs = {}
    for name in ("integration", "gaia-nightly"):
        path = f"actions/workflows/{name}.yml/runs?branch=main&event=schedule&per_page=10"
        runs[name] = api(path)["workflow_runs"]
    result = evidence(env["GITHUB_REPOSITORY"], day, env["GITHUB_SHA"], runs, channel)
    for key in ("integration", "gaia"):
        if result[key + "_status"] == "failure":
            result[key + "_status"] += " — " + failure_reason(key, result[key])
    git("merge-base", "--is-ancestor", result["sha"], "HEAD")
    result.update(plan(channel, day, result["sha"], release_history()))
    with open(env["GITHUB_STEP_SUMMARY"], "a") as summary:
        print(f"**{channel}** · `{result['sha']}` · {day}\n\n"
              f"Integration {result['integration_status']}, GAIA {result['gaia_status']}.\n\n"
              + result.get("skip", ""), file=summary)
    return result


def changes(previous, source):
    log = git("log", "--first-parent", "--format=%s%x00%b%x00", f"{previous}..{source}").split("\0")
    rows = []
    for subject, body in zip(log[::2], log[1::2]):
        pr = re.match(r"Merge pull request #(\d+) ", subject.strip())
        if pr and body.strip():
            title = body.strip().splitlines()[0][:160].replace("`", "'")
            rows.append(f"- `{title}` (#{pr[1]})")
    return "\n".join(rows[:30]) or "See the full comparison below."


def prepare(day, channel, version, previous):
    if git("status", "--porcelain"):
        raise ValueError("Prepare a release only in a clean checkout")
    day = date.fromisoformat(day).isoformat()
    if not re.fullmatch(NIGHTLY if channel == "nightly" else STABLE, "v" + version):
        raise ValueError("Invalid channel version")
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
    repo = os.environ["GITHUB_REPOSITORY"]
    pin, = re.findall(r"^openjiuwen==([\d.]+)$", Path("packages/agent-core/worker/requirements.txt").read_text(), re.M)
    target.write_text(f"# Hyperbot v{version}\n\n{channel.title()} release for {day} from main commit `{source}`. "
                      f"Agent Core `{pin}`. Back up the database and storage before upgrading.\n\n"
                      f"## What changed\n\n{changes(previous, source)}\n\n"
                      f"[Full comparison](https://github.com/{repo}/compare/{previous}...{source})\n\n"
                      "## Installing the release\n" + install.replace(old, version))
    git("add", "-u")
    git("add", str(target))
    identity = {f"GIT_{role}_{field}": value for role in ["AUTHOR", "COMMITTER"]
                for field, value in [("NAME", "github-actions[bot]"), ("EMAIL", "41898282+github-actions[bot]@users.noreply.github.com"),
                                     ("DATE", f"{day}T02:00:00+08:00")]}
    commit = git("commit-tree", git("write-tree"), "-p", source, "-m", f"Hyperbot {channel} {day}",
                 env={**os.environ, **identity})
    return {"version": version, "commit": commit}


if __name__ == "__main__":
    if sys.argv[1] == "plan":
        outputs = decide()
    elif sys.argv[1] == "prepare":
        outputs = prepare(*sys.argv[2:])
    else:
        raise SystemExit("Expected plan or prepare")
    with Path(os.environ["GITHUB_OUTPUT"]).open("a") as out:
        for key, value in outputs.items():
            print(f"{key}={value}", file=out)
