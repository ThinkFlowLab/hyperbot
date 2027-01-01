"""Check the unified Python unittest runner discovers, excludes and fails correctly."""

import json
from pathlib import Path
import runpy
import subprocess
import sys
from tempfile import TemporaryDirectory
import unittest
from xml.etree import ElementTree

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]
RUNNER = HERE / "run-python-tests.py"
RUNNER_MOD = runpy.run_path(str(RUNNER))

PASSING = "import unittest\n\nclass T(unittest.TestCase):\n    def test_ok(self):\n        pass\n\nif __name__ == '__main__':\n    unittest.main()\n"
FAILING = "import unittest\n\nclass T(unittest.TestCase):\n    def test_bad(self):\n        self.fail('boom')\n\nif __name__ == '__main__':\n    unittest.main()\n"
EMPTY = "import unittest\n\nif __name__ == '__main__':\n    unittest.main()\n"
BROKEN = "raise RuntimeError('import failed')\n"


class RunnerTests(unittest.TestCase):
    def setUp(self):
        self.tmp = TemporaryDirectory()
        self.root = Path(self.tmp.name)
        self.support = self.root / "tests/support"
        self.support.mkdir(parents=True)
        for name in RUNNER_MOD["EXCLUDED_SUITES"]:
            (self.support / name).write_text(FAILING, encoding="utf-8")

    def tearDown(self):
        self.tmp.cleanup()

    def suite(self, name, body):
        (self.support / name).write_text(body, encoding="utf-8")

    def run_runner(self, *args):
        return subprocess.run([sys.executable, str(RUNNER), "--root", str(self.root), *args],
                              capture_output=True, text=True, timeout=120)

    def listed(self, output):
        include = [l.split()[1] for l in output.splitlines() if l.startswith("include ")]
        exclude = [l.split()[1].rstrip(":") for l in output.splitlines() if l.startswith("exclude ")]
        return include, exclude

    def test_discovery_excludes_separately_run_suites(self):
        self.suite("alpha-one.test.py", PASSING)
        self.suite("beta.test.py", PASSING)
        self.suite("not-a-suite.py", FAILING)
        result = self.run_runner("--list")
        self.assertEqual(result.returncode, 0, result.stderr)
        include, exclude = self.listed(result.stdout)
        self.assertEqual(include, ["tests/support/alpha-one.test.py", "tests/support/beta.test.py"])
        self.assertEqual(sorted(Path(p).name for p in exclude), sorted(RUNNER_MOD["EXCLUDED_SUITES"]))
        # The excluded fixtures fail if executed, so a passing run proves they were skipped.
        run = self.run_runner()
        self.assertEqual(run.returncode, 0, run.stdout + run.stderr)
        self.assertIn("2 run, 3 skipped, 2 tests", run.stdout)

    def test_failing_suite_exits_non_zero_and_others_still_run(self):
        self.suite("a-fails.test.py", FAILING)
        self.suite("b-broken.test.py", BROKEN)
        self.suite("c-passes.test.py", PASSING)
        result = self.run_runner()
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("tests/support/a-fails.test.py: 1 tests, exit 1, FAILED", result.stdout)
        self.assertIn("tests/support/b-broken.test.py", result.stdout)
        self.assertIn("tests/support/c-passes.test.py: 1 tests, exit 0, ok", result.stdout)

    def test_zero_test_suite_exits_non_zero(self):
        self.suite("empty.test.py", EMPTY)
        result = self.run_runner()
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("NO TESTS RAN", result.stdout)

    def test_missing_excluded_suite_exits_non_zero(self):
        self.suite("ok.test.py", PASSING)
        (self.support / "release-docs.test.py").unlink()
        self.assertNotEqual(self.run_runner("--list").returncode, 0)
        self.assertNotEqual(self.run_runner().returncode, 0)

    def test_junit_and_ids_record_each_test(self):
        self.suite("alpha-one.test.py", PASSING)
        self.suite("beta.test.py", FAILING)
        junit, ids = self.root / "out/results.xml", self.root / "ids.json"
        self.run_runner("--junit", str(junit), "--ids", str(ids))
        cases = [(c.get("classname"), c.get("name"), c.find("failure") is not None)
                 for c in ElementTree.parse(junit).iter("testcase")]
        self.assertEqual(cases, [("alpha-one.test.py", "__main__.T.test_ok", False), ("beta.test.py", "__main__.T.test_bad", True)])
        recorded = {d["suite"]: [r["id"] for r in d["records"]] for d in json.loads(ids.read_text())}
        self.assertEqual(recorded, {"alpha-one.test.py": ["__main__.T.test_ok"], "beta.test.py": ["__main__.T.test_bad"]})

    def test_junit_surfaces_failed_subtests_and_early_exits(self):
        self.suite("sub.test.py", PASSING.replace("        pass", """        for i in range(2):
            with self.subTest(i=i):
                self.assertEqual(i, 0)"""))
        self.suite("broken.test.py", BROKEN)
        self.suite("empty.test.py", EMPTY)
        self.suite("expected.test.py", FAILING.replace("    def test_bad", "    @unittest.expectedFailure\n    def test_bad"))
        junit, ids = self.root / "report.xml", self.root / "out/ids.json"
        result = self.run_runner("--junit", str(junit), "--ids", str(ids))
        self.assertNotEqual(result.returncode, 0)
        cases = {s.get("name"): s for s in ElementTree.parse(junit).iter("testsuite")}
        self.assertEqual(cases["sub.test.py"].get("failures"), "1")
        self.assertIn("i=1", cases["sub.test.py"].find("testcase").get("name"))
        for name in ("broken.test.py", "empty.test.py"):
            self.assertIsNotNone(cases[name].find("./testcase/error"))
        self.assertEqual(cases["expected.test.py"].get("skipped"), "1")
        self.assertIsNotNone(cases["expected.test.py"].find("./testcase/skipped"))
        self.assertEqual(len(json.loads(ids.read_text())), 4)

    def test_list_matches_repository_discovery_and_exclusions(self):
        result = subprocess.run([sys.executable, str(RUNNER), "--list"], cwd=ROOT,
                                capture_output=True, text=True, timeout=60)
        self.assertEqual(result.returncode, 0, result.stderr)
        include, exclude = self.listed(result.stdout)
        discovered = sorted(p.relative_to(ROOT).as_posix() for p in (ROOT / "tests/support").glob("*.test.py"))
        self.assertEqual(sorted(include + exclude), discovered)
        self.assertEqual(sorted(Path(p).name for p in exclude),
                         ["gaia-bench.test.py", "release-docs.test.py", "worker-readers.test.py"])
        self.assertFalse(set(include) & set(exclude))
        ci = (ROOT / ".github/workflows/ci.yml").read_text(encoding="utf-8")
        self.assertIn("python tests/support/run-python-tests.py", ci)
        self.assertNotIn("for suite in tests/support/*.test.py", ci)


if __name__ == "__main__":
    unittest.main()
