"""Measure the exact SWE-bench Verified Django test lists in the isolated grader."""
import json
from pathlib import Path
import runpy
import sys
import unittest


def test_id(label):
    method, _, case = label.partition(" (")
    if not method.isidentifier() or not case.endswith(")") or not all(
            part.isidentifier() for part in case[:-1].split(".")):
        raise ValueError("Unsupported test label")
    return case[:-1] + "." + method


expected = json.loads(Path("inputs/expected.json").read_text())
fail = {test_id(name) for name in expected["FAIL_TO_PASS"]}
keep = {test_id(name) for name in expected["PASS_TO_PASS"]}
if not fail or not keep or fail & keep:
    raise ValueError("Invalid test sets")
passed, broken = set(), set()


def record(method, bucket):
    def observed(self, test, *args):
        bucket.add(test.id())
        return method(self, test, *args)
    return observed


# Capture test IDs directly. Do not infer success from counts or stdout.
subtest = unittest.TextTestResult.addSubTest


def record_subtest(self, test, child, error):
    if error is not None:
        broken.add(test.id())
    return subtest(self, test, child, error)


result = unittest.TextTestResult
result.addSubTest = record_subtest
result.addSuccess = record(result.addSuccess, passed)
result.addFailure = record(result.addFailure, broken)
result.addError = record(result.addError, broken)
sys.argv = ["tests/runtests.py", "--parallel", "1", "-v", "0", *sorted(fail | keep)]
try:
    runpy.run_path(sys.argv[0], run_name="__main__")
except SystemExit as error:
    code = error.code
else:
    code = 0
if not (fail | keep) <= (passed | broken):
    sys.exit(44)
if not code and not broken and (fail | keep) <= passed:
    sys.exit(0)
if not Path("inputs/fix.patch").stat().st_size and not (fail <= broken and keep <= passed):
    sys.exit(44)
sys.exit(43)
