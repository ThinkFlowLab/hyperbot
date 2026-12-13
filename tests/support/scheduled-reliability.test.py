from pathlib import Path
import runpy
import subprocess
import unittest


window = runpy.run_path(str(Path(__file__).with_name("scheduled-reliability.py")))["window"]


def run(i, result="success", **changes):
    return {"id": i, "created_at": "2026-12-01T00:00:00Z", "head_sha": str(i), "head_branch": "main",
            "event": "schedule", "status": "completed", "conclusion": result, "run_attempt": 1, **changes}


class Reliability(unittest.TestCase):
    def report(self, rows, first=None, workflow="integration"):
        def get(path):
            if path.startswith("workflows/"):
                self.assertIn("event=schedule&branch=main&per_page=30", path)
                return {"workflow_runs": rows}
            self.assertEqual(path, "runs/30/attempts/1")
            if first is None:
                raise subprocess.CalledProcessError(1, "gh")
            return first
        return window(workflow, get)

    def test_window_and_threshold(self):
        rows = [run(i) for i in range(30)]
        rows += [run(30, "cancelled"), run(31, event="workflow_dispatch"), run(32, head_branch="topic")]
        report = self.report(rows)
        self.assertTrue(report["integration_target_met"])
        self.assertEqual(report["first_attempts"], {"success": 29, "cancelled": 1})
        self.assertEqual([r["id"] for r in report["runs"]], list(range(30, 0, -1)))
        self.assertFalse(self.report(rows + [run(33, "skipped")])["integration_target_met"])
        self.assertIsNone(self.report(rows, workflow="gaia-nightly")["integration_target_met"])

    def test_missing_or_in_progress(self):
        self.assertIsNone(self.report([])["success_percent"])
        rows = [run(i) for i in range(29)]
        self.assertIsNone(self.report(rows + [run(1)])["integration_target_met"])
        report = self.report(rows + [run(30, status="in_progress")])
        self.assertIsNone(report["integration_target_met"])
        self.assertEqual(report["first_attempts"]["pending"], 1)

    def test_first_attempt_only(self):
        rows = [run(i) for i in range(28)] + [run(29, "failure"), run(30, run_attempt=2)]
        report = self.report(rows, run(30, "failure"))
        self.assertEqual(report["rerun_ids"], [30])
        self.assertFalse(report["integration_target_met"])
        for missing in [None, run(30, head_sha="changed"), run(30, run_attempt=2)]:
            self.assertIsNone(self.report(rows, missing)["integration_target_met"])


if __name__ == "__main__":
    unittest.main()
