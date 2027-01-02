"""Run the inline workflow with synthetic GitHub responses and no network."""
from pathlib import Path
from tempfile import TemporaryDirectory
from textwrap import dedent
from unittest.mock import patch
import json
import unittest

SOURCE = Path(__file__).resolve().parents[2] / ".github/workflows/scheduled-failure.yml"
SCRIPT = dedent(SOURCE.read_text().split("        run: |\n", 1)[1])


class ScheduledFailure(unittest.TestCase):
    def test_scheduled_coverage(self):
        workflows = SOURCE.read_text().split("workflows: [", 1)[1].split("]", 1)[0].split(", ")
        for file in ("dashboard", "gaia-nightly", "integration", "execution-nightly"):
            name = (SOURCE.parent / (file + ".yml")).read_text().splitlines()[0].removeprefix("name: ")
            self.assertIn(name, workflows)

    def replay(self, issues):
        run = {"workflow_id": 12, "id": 34, "name": "Hyperbot Dashboard"}
        with TemporaryDirectory() as temporary:
            event = Path(temporary) / "event.json"
            event.write_text(json.dumps({"workflow_run": run}))
            with patch.dict("os.environ", GITHUB_EVENT_PATH=str(event), GITHUB_REPOSITORY="example/test"), \
                    patch("subprocess.check_output", side_effect=[json.dumps([[], issues]), "{}"]) as gh:
                exec(SCRIPT, {})
                return [args[0][0] for args in gh.call_args_list[1:]]

    def test_first_failure_opens_an_issue_and_ignores_untrusted_markers(self):
        spoof = {"user": {"login": "unrelated"}, "body": "<!-- scheduled-failure-12 -->"}
        self.assertEqual(self.replay([spoof])[0][:3], ["gh", "api", "repos/example/test/issues"])

    def test_repeat_updates_the_same_issue_and_preserves_maintainer_notes(self):
        original = "<!-- scheduled-failure-12 -->\nOwner investigating."
        issue = {"number": 56, "user": {"login": "github-actions[bot]"}, "body": original}
        update, = self.replay([issue])
        self.assertEqual(update[2:5], ["repos/example/test/issues/56", "-X", "PATCH"])
        self.assertIn(original, update[-1])
        self.assertIn("https://github.com/example/test/actions/runs/34", update[-1])
        self.assertEqual(self.replay([{**issue, "body": update[-1][5:]}]), [])


if __name__ == "__main__":
    unittest.main()
