"""Check the weekly release tracker with local Git and simulated registries."""

from contextlib import chdir
import json
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch

import agent_core_release as tracker

RELEASE = dict(tag_name="v0.1.23", draft=False, prerelease=False)
WORKER = "openjiuwen==0.1.9\nmcp==1.30.0\n"
SDK = '[project.optional-dependencies]\ngoals = ["openjiuwen==0.1.9"]\n'


class ReleaseTests(unittest.TestCase):
    def test_require_newer_stable_release_and_matching_pins(self):
        def select(**change):
            return tracker.candidate(dict(RELEASE, **change), WORKER, SDK)

        self.assertEqual(select(), ("0.1.9", "0.1.23"))
        for change in [dict(draft=True), dict(prerelease=True), dict(tag_name="v0.1.23rc1"),
                       dict(tag_name="v0.1.9"), dict(tag_name="v0.1.8"), dict(tag_name="main")]:
            self.assertIsNone(select(**change))
        with self.assertRaises(ValueError):
            tracker.candidate(RELEASE, WORKER, SDK.replace("0.1.9", "0.1.8"))

    def test_deduplicate_check_wheel_and_resume_after_push(self):
        run = tracker.run
        prs = []
        wheel = dict(is_yanked=True, metadata=dict(version="0.1.23"))

        def simulate(*args):
            if args[0] == "git":
                return run(*args)
            if args[:2] == ("gh", "api"):
                return json.dumps(RELEASE if args[2].endswith("/latest") else prs)
            if "pip" in args:
                return json.dumps(dict(install=[wheel]))
            if args[1] == "auth":
                return ""
            self.assertEqual(args[:3], ("gh", "pr", "create"))
            self.assertIn("--draft", args)
            self.assertIn("deps/openjiuwen-0.1.23", args)
            return "created"

        with TemporaryDirectory() as folder, chdir(folder), patch.object(tracker, "run", simulate):
            run("git", "init", "-q")
            run("git", "init", "--bare", "-q", "local.git")
            run("git", "remote", "add", "origin", str(Path("local.git").resolve()))
            for path, text in [(tracker.WORKER, WORKER), (tracker.SDK, SDK)]:
                path.parent.mkdir(parents=True)
                path.write_text(text)
            prs.append({"html_url": "existing"})
            self.assertIn("existing", tracker.propose("org/repo"))
            prs.clear()
            with self.assertRaisesRegex(ValueError, "yanked"):
                tracker.propose("org/repo")
            wheel["is_yanked"] = False
            for _ in range(2):
                tracker.WORKER.write_text(WORKER)
                tracker.SDK.write_text(SDK)
                self.assertEqual(tracker.propose("org/repo"), "created")
                self.assertEqual(tracker.WORKER.read_text(), WORKER.replace("0.1.9", "0.1.23"))
                self.assertEqual(tracker.SDK.read_text(), SDK.replace("0.1.9", "0.1.23"))


if __name__ == "__main__":
    unittest.main()
