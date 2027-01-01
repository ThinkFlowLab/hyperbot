"""Simulate scheduled decisions, release commits and draft retries without publishing."""

from contextlib import chdir
from datetime import date
import json
import os
from pathlib import Path
import shutil
import subprocess
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch

import yaml

from nightly_release import evidence, failure_reason, git, plan, prepare
from publish_release import publish

DAY = date(2026, 12, 21)
ROOT = Path(__file__).resolve().parents[2]
WORKFLOW = yaml.safe_load((ROOT / ".github/workflows/release.yml").read_text())
JOBS = WORKFLOW["jobs"]


def run_step(job, marker, **env):
    script, = (s["run"] for s in JOBS[job]["steps"] if marker in s.get("run", ""))
    return subprocess.run(["bash", "-e", "-c", script], env=dict(env, GITHUB_STEP_SUMMARY=os.devnull)).returncode


class ChannelGates(unittest.TestCase):
    def test_schedule_and_publication_lock(self):
        triggers = WORKFLOW[True]
        self.assertEqual([s["cron"] for s in triggers["schedule"]], ["17 0 * * *", "17 2 * * 0"])
        self.assertNotIn("workflow_run", triggers)
        self.assertIn("workflow_dispatch", triggers)
        self.assertIn("github.event.schedule == '17 2 * * 0' && 'stable'", WORKFLOW["env"]["CHANNEL"])
        self.assertIn("needs.release-gate.result == 'success'", JOBS["publish"]["if"])
        self.assertEqual(JOBS["publish"]["concurrency"], "hyperbot-release-publication")
        self.assertIn("github.sha == needs.ci-source.outputs.sha", JOBS["fresh-ci"]["if"])

    def test_only_stable_requires_matching_successful_schedules(self):
        run = dict(id=1, event="schedule", head_branch="main", head_repository={"full_name": "org/repo"},
                   created_at="2026-12-20T18:01:00Z", head_sha="a" * 40, status="completed", conclusion="success",
                   path=".github/workflows/integration.yml", run_attempt=1)
        gaia = dict(run, id=2, path=".github/workflows/gaia-nightly.yml")

        def select(**change):
            runs = {"integration": [run], "gaia-nightly": [dict(gaia, **change)]}
            return evidence("org/repo", DAY, "b" * 40, runs, "stable")

        def gate(result):
            return run_step("ci-source", 'test "$INTEGRATION"', INTEGRATION=result["integration_status"],
                            GAIA=result["gaia_status"])

        self.assertEqual(select()["sha"], run["head_sha"])
        self.assertEqual(gate(select()), 0)
        for change in [dict(event="pull_request"), dict(head_branch="dev"), dict(head_repository={"full_name": "fork"}),
                       dict(created_at="2026-12-19T18:01:00Z"), dict(path="other"), dict(status="in_progress"),
                       dict(conclusion="failure"), dict(conclusion="cancelled"), dict(run_attempt=2), dict(head_sha="b"*40)]:
            self.assertNotEqual(gate(select(**change)), 0, change)
        missing = evidence("org/repo", DAY, "b" * 40, {"integration": [], "gaia-nightly": []}, "nightly")
        self.assertEqual(missing["sha"], "b" * 40)
        self.assertEqual(missing["gaia_status"], "missing")
        self.assertNotEqual(gate(missing), 0)

    def test_packaging_and_ci_block_both_channels(self):
        for channel in ("stable", "nightly"):
            def gate(ci="success", headless="success", live="success"):
                return run_step("release-gate", 'test "$HEADLESS_RESULT"', CHANNEL=channel, CI_RESULT=ci,
                                HEADLESS_RESULT=headless, INTEGRATION_RESULT=live, RELEASE_SHA="a"*40)
            self.assertEqual(gate(), 0)
            for status in ("failure", "skipped", "cancelled", ""):
                self.assertNotEqual(gate(ci=status), 0)
                self.assertNotEqual(gate(headless=status), 0)
                self.assertEqual(gate(live=status) == 0, channel == "nightly")

    def test_fixed_labels_never_include_provider_text(self):
        data = dict(judgeFailures={"http_429": 2, "private": 1}, runFailures={}, previous="private", **{"pass": False})

        def download(cmd, **kwargs):
            Path(cmd[-1], "long-memory.json").write_text(json.dumps(data))

        with patch("nightly_release.subprocess.run", side_effect=download):
            self.assertEqual(failure_reason("integration", 1), "provider rate limit (HTTP 429)")
            data["judgeFailures"].clear()
            self.assertEqual(failure_reason("integration", 1), "LongMemEval quality gate")
            self.assertEqual(failure_reason("gaia", 2), "diagnostics unavailable")


class ReleaseHistory(unittest.TestCase):
    def setUp(self):
        self.enterContext(chdir(self.enterContext(TemporaryDirectory())))
        self.enterContext(patch.dict(os.environ, GITHUB_REPOSITORY="org/repo"))
        git("init", "-q")
        git("config", "user.name", "Test")
        git("config", "user.email", "test@example.test")
        for name in ("package.json", "packages/sdk/package.json", "apps/server/package.json",
                     "examples/task-app/package.json"):
            Path(name).parent.mkdir(exist_ok=True, parents=True)
            Path(name).write_text('{"version":"0.1.9"}')
        Path("packages/agent-core/worker").mkdir(parents=True)
        Path("packages/agent-core/worker/requirements.txt").write_text("openjiuwen==0.1.23\n")
        Path("docs/releases").mkdir(parents=True)
        Path("docs/releases/v0.1.9.md").write_text("## Installing the release\nInstall v0.1.9")
        Path("README.md").write_text("See v0.1.9")
        git("add", ".")
        git("commit", "-qm", "source")
        git("tag", "v0.1.9")
        self.history = [dict(tag_name="v0.1.9", draft=False, prerelease=False)]
        self.source = self.change()

    def change(self):
        with Path("packages/sdk/index.ts").open("a") as out:
            print("// update", file=out)
        git("add", ".")
        git("commit", "-qm", "Merge pull request #42 from example", "-m", "New SDK feature")
        return git("rev-parse", "HEAD")

    def build(self, channel):
        job = plan(channel, DAY, self.source, self.history)
        candidate = prepare(job["day"], channel, job["version"], job["previous"])
        commit = candidate["commit"]
        self.assertEqual(git("rev-parse", "HEAD"), self.source)
        guide = git("show", f"{commit}:docs/releases/v{job['version']}.md")
        for term in (self.source, "0.1.23", "New SDK feature", "#42"):
            self.assertIn(term, guide)
        self.assertIn(job["version"], git("show", commit + ":packages/sdk/package.json"))
        with self.assertRaisesRegex(ValueError, "clean"):
            prepare(job["day"], channel, job["version"], job["previous"])
        git("restore", "--source=HEAD", "--staged", "--worktree", ".")
        git("tag", "v"+job["version"], commit)
        return job, commit

    def test_channel_history_uses_source_parent_and_stable_sdk(self):
        nightly, _ = self.build("nightly")
        self.assertEqual(nightly["version"], "0.1.10-nightly.20261221")
        self.history.append(dict(tag_name="v"+nightly["version"], draft=False, prerelease=True))
        stable, s = self.build("stable")
        self.assertEqual(stable["version"], "0.1.10")
        self.history.append(dict(tag_name="v0.1.10", draft=False, prerelease=False))
        Path("docs/releases/note.md").write_text("metadata")
        git("add", ".")
        git("commit", "-qm", "docs")
        tomorrow = date(2026, 12, 22)
        for channel in ("nightly", "stable"):
            self.assertIn("skip", plan(channel, tomorrow, "HEAD", self.history))
        source = self.change()
        self.assertIn("skip", plan("nightly", DAY, source, self.history))
        for channel in ("nightly", "stable"):
            job = plan(channel, tomorrow, source, self.history)
            self.assertEqual(job["sdk"], s)
            self.assertTrue(job["version"].startswith("0.1.11"))

    def test_retry_reproduces_commit_and_verifies_download_before_promotion(self):
        for channel in ("nightly", "stable"):
            job, tested = self.build(channel)
            draft = dict(tag_name="v"+job["version"], target_commitish=tested, prerelease=False, draft=True)
            self.history.append(draft)
            self.assertEqual(prepare(job["day"], channel, job["version"], job["previous"])["commit"], tested)
            git("restore", "--source=HEAD", "--staged", "--worktree", ".")
            env = dict(CHANNEL=channel, VERSION=job["version"], TESTED=tested, REPRODUCED=tested,
                       RELEASE_SHA=self.source, DAY=job["day"], PREVIOUS=job["previous"], EVIDENCE="b2s=")
            with TemporaryDirectory() as folder, patch.dict(os.environ, env), patch(
                    "publish_release.release_history", return_value=self.history), patch("publish_release.gh") as gh:
                out = Path(folder)
                (out / "sdk.tgz").write_text("verified")
                (out / "SHA256SUMS").write_bytes(subprocess.check_output(["sha256sum", "sdk.tgz"], cwd=out))

                def simulate(command, *args):
                    if command == "download":
                        for name in ("sdk.tgz", "SHA256SUMS"):
                            shutil.copy(out / name, args[-1])
                        if corrupt:
                            Path(args[-1], "sdk.tgz").write_text("corrupt")

                gh.side_effect = simulate
                corrupt = True
                with self.assertRaises(subprocess.CalledProcessError):
                    publish(out, Path("README.md"))
                self.assertEqual(gh.call_args.args[0], "download")
                corrupt = False
                publish(out, Path("README.md"))
                self.assertEqual(gh.call_args.args[0], "edit")
                self.assertIn("--latest=false" if channel == "nightly" else "--latest", gh.call_args.args)
                self.assertIn("--prerelease=" + str(channel == "nightly").lower(), gh.call_args.args)
                gh.reset_mock()
                draft["target_commitish"] = "0"*40
                with self.assertRaisesRegex(ValueError, "Draft"):
                    publish(out, Path("README.md"))
                draft["draft"] = False
                publish(out, Path("README.md"))
                gh.assert_not_called()


if __name__ == "__main__":
    unittest.main()
