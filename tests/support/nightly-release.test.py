"""Exercise the daily release decision without provider or GitHub credentials."""

from contextlib import chdir
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest

from nightly_release import git, match, prepare, version_for


class DailyRelease(unittest.TestCase):
    def test_only_the_same_successful_night_and_commit_can_publish(self):
        run = dict(id=1, event="schedule", head_branch="main", head_repository={"full_name": "org/repo"},
                   created_at="2026-12-20T18:01:00Z", head_sha="abc", status="completed", conclusion="success",
                   path=".github/workflows/integration.yml")
        gaia = dict(run, id=2, path=".github/workflows/gaia-nightly.yml", created_at="2026-12-20T18:08:00Z")

        def select(**change):
            return match("org/repo", run, {"integration": [run], "gaia-nightly": [dict(gaia, **change)]})

        self.assertEqual(select(), {"day": "2026-12-21", "integration": 1, "gaia-nightly": 2})
        for change in [dict(event="pull_request"), dict(head_branch="dev"), dict(head_repository={"full_name": "fork"}),
                       dict(created_at="2026-12-19T18:01:00Z"), dict(path="other"), dict(status="in_progress"),
                       dict(conclusion="failure"), dict(conclusion="cancelled")]:
            self.assertFalse(select(**change))
        with self.assertRaisesRegex(ValueError, "different commits"):
            select(head_sha="other")

    def test_prepare_reproduces_the_same_commit_without_moving_the_branch(self):
        with TemporaryDirectory() as folder, chdir(folder):
            git("init", "-q")
            Path("docs/releases").mkdir(parents=True)
            Path("docs/releases/v0.1.9.md").write_text("## Installing the release\nInstall v0.1.9")
            Path("README.md").write_text("See v0.1.9")
            for name in ("package.json", "packages/sdk/package.json", "apps/server/package.json",
                         "examples/task-app/package.json"):
                Path(name).parent.mkdir(exist_ok=True, parents=True)
                Path(name).write_text('{"version":"0.1.9"}')
            git("add", ".")
            git("-c", "user.name=Test", "-c", "user.email=test@example.test", "commit", "-qm", "source")
            git("tag", "v0.1.9")
            source = git("rev-parse", "HEAD")
            candidate = prepare("2026-12-21")
            self.assertEqual(source, git("rev-parse", "HEAD"))
            self.assertEqual(candidate["version"], "0.1.10")
            self.assertIn("0.1.10", git("show", candidate["commit"] + ":packages/sdk/package.json"))
            self.assertIn(source, git("show", candidate["commit"] + ":docs/releases/v0.1.10.md"))
            with self.assertRaisesRegex(ValueError, "clean"):
                prepare("2026-12-21")
            git("restore", "--source=HEAD", "--staged", "--worktree", ".")
            self.assertEqual(candidate, prepare("2026-12-21"))

    def test_increment_only_the_latest_stable_patch_and_reuse_retries(self):
        tags = ["v0.0.99 older", "v0.1.9 stable", "v0.1.10-rc.1 preview", "dev"]
        self.assertEqual(version_for("2026-12-21", tags), "0.1.10")
        tags.append("v0.1.10 Hyperbot daily 2026-12-21")
        self.assertEqual(version_for("2026-12-21", tags), "0.1.10")
        self.assertEqual(version_for("2026-12-22", tags), "0.1.11")
        with self.assertRaisesRegex(ValueError, "older"):
            version_for("2026-12-20", tags)


if __name__ == "__main__":
    unittest.main()
