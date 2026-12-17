"""Check that balancing CI keeps the two independent suites mandatory and offline."""

from pathlib import Path
import unittest

import yaml


class WorkflowTests(unittest.TestCase):
    def test_python_and_history_checks_run_once_outside_headless_coverage(self):
        jobs = yaml.safe_load(Path(".github/workflows/ci.yml").read_text())["jobs"]

        def owner(command):
            matches = [(key, step) for key, job in jobs.items() for step in job.get("steps", [])
                       if command in step.get("run", "")]
            self.assertEqual(len(matches), 1, command)
            key, step = matches[0]
            self.assertFalse(step.get("continue-on-error"))
            self.assertFalse(jobs[key].get("continue-on-error"))
            return key, step

        base, _ = owner("--experimental-test-coverage")
        checks, boundary = owner("tests/support/*.test.py")
        history, layout = owner("tests/live/history-prefix.test.mjs")
        self.assertNotEqual(base, checks)
        self.assertEqual(history, checks)
        gate = jobs["required-checks"]
        for job, other in [(base, checks), (checks, base)]:
            self.assertNotIn(other, jobs[job].get("needs", []))
            self.assertIn(job, gate["needs"])
            self.assertTrue(any(f"needs.{job}.result" in value
                                for step in gate["steps"] for value in step.get("env", {}).values()))
        for step in (boundary, layout):
            self.assertEqual(step.get("if"), "${{ !cancelled() && steps.build.outcome == 'success' }}")
        self.assertIn("pip install ./packages/python-sdk", boundary["run"])
        self.assertEqual(layout["env"]["HYPERBOT_LIVE_HISTORY_PREFIX"], "0")


if __name__ == "__main__":
    unittest.main()
