"""The recovery gate must detect missing cases and failed repetitions."""

import io
import json
from pathlib import Path
import runpy
import unittest
from unittest.mock import patch
from xml.etree import ElementTree

import yaml

matrix = runpy.run_path(str(Path(__file__).with_name("recovery-matrix.py")))


class RecoveryTests(unittest.TestCase):
    def test_demand_one_success_per_check(self):
        root = ElementTree.Element("testsuites")
        cases = matrix["CASES"]
        self.assertEqual(len(cases), 4)
        for group in cases.values():
            for file, name in group:
                ElementTree.SubElement(root, "testcase", file=f"/tests/{file}.test.mjs", name=name)

        def result():
            return matrix["observe"](io.BytesIO(ElementTree.tostring(root)))

        self.assertTrue(all(result().values()))
        case = root[0]
        for tag in ("skipped", "failure", "error"):
            detail = ElementTree.SubElement(case, tag)
            detail.text = "private failure details"
            observed = result()
            self.assertFalse(observed["disconnect"])
            self.assertNotIn("private", json.dumps(observed))
            case.remove(detail)
        root.append(case)
        self.assertFalse(result()["disconnect"])
        root.remove(case)
        root.remove(case)
        self.assertFalse(result()["disconnect"])

    def test_later_success_cannot_erase_a_failure(self):
        passed = dict(runner_ok=True, cases=dict.fromkeys(matrix["CASES"], True))
        for failed in [dict(passed, runner_ok=False), dict(passed, cases={}),
                       dict(passed, cases=dict(passed["cases"], approval_replay=False))]:
            check = matrix["check"]
            with patch.dict(check.__globals__, run_round=iter([passed, failed, passed]).__next__):
                result = check()
            self.assertFalse(result["passed"])
            self.assertEqual(result["rounds"], [passed, failed, passed])

    def test_recovery_runs_in_the_required_offline_job(self):
        jobs = yaml.safe_load(Path(".github/workflows/ci.yml").read_text())["jobs"]
        step, = [step for step in jobs["sandbox"]["steps"] if "recovery-matrix.py" in step.get("run", "")]
        self.assertEqual(step["if"], "${{ !cancelled() && steps.build.outcome == 'success' }}")
        self.assertFalse(step.get("continue-on-error"))
        self.assertIn("sandbox", jobs["required-checks"]["needs"])


if __name__ == "__main__":
    unittest.main()
