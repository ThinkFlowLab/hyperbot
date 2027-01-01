"""Run the Python unittest suites under tests/support through one explicit entry point.

Replaces the shell loop that ran every tests/support/*.test.py except the suites
listed in EXCLUDED_SUITES. Each suite still runs as `python <suite>` in its own
process, so hyphenated file names, sys.path[0] and sys.argv match direct execution.
"""

from __future__ import annotations

import argparse
import json
import os
from pathlib import Path
import runpy
import subprocess
import sys
import tempfile
import unittest
from xml.etree import ElementTree

ROOT = Path(__file__).resolve().parents[2]
SUITE_DIR = Path("tests/support")
SUITE_GLOB = "*.test.py"
RECORD_ENV = "HYPERBOT_PYTHON_TEST_RECORD"

# Suites that run in another lane and must not run in the sandbox boundary step.
EXCLUDED_SUITES = {
    "gaia-bench.test.py": "Dashboard runs it against its patched upstream collector.",
    "worker-readers.test.py": "The headless Node GAIA capability suite runs it and records it in JUnit.",
    "release-docs.test.py": "L0 static checks and the release candidate run it separately.",
}


def discover(root: Path) -> tuple[list[Path], list[Path]]:
    """Return (included, excluded) suite paths, sorted by file name."""
    included, excluded = [], []
    for path in sorted((root / SUITE_DIR).glob(SUITE_GLOB)):
        (excluded if path.name in EXCLUDED_SUITES else included).append(path)
    return included, excluded


def missing_exclusions(root: Path) -> list[str]:
    return sorted(name for name in EXCLUDED_SUITES if not (root / SUITE_DIR / name).is_file())


def run_one(suite: Path, record: Path) -> int:
    """Child mode: execute one suite as __main__ and record every test ID and status."""
    records: list[dict[str, str]] = []
    state: dict[str, object] = {"called": False, "result": None}

    class RecordingResult(unittest.TextTestResult):
        def addSuccess(self, test):
            super().addSuccess(test)
            records.append({"id": test.id(), "status": "passed"})

        def addFailure(self, test, err):
            super().addFailure(test, err)
            records.append({"id": test.id(), "status": "failed"})

        def addError(self, test, err):
            super().addError(test, err)
            records.append({"id": test.id(), "status": "error"})

        def addSkip(self, test, reason):
            super().addSkip(test, reason)
            records.append({"id": test.id(), "status": "skipped"})

        def addExpectedFailure(self, test, err):
            super().addExpectedFailure(test, err)
            records.append({"id": test.id(), "status": "expected-failure"})

        def addUnexpectedSuccess(self, test):
            super().addUnexpectedSuccess(test)
            records.append({"id": test.id(), "status": "unexpected-success"})

        def addSubTest(self, test, subtest, err):
            super().addSubTest(test, subtest, err)
            if err is None:
                status = "passed"
            else:
                status = "failed" if issubclass(err[0], test.failureException) else "error"
            records.append({"id": subtest.id(), "status": status, "subtest": "true"})

    original_main = unittest.main

    def recording_main(*args, **kwargs):
        kwargs["exit"] = False
        kwargs.setdefault("testRunner", unittest.TextTestRunner(resultclass=RecordingResult))
        program = original_main(*args, **kwargs)
        state["called"] = True
        state["result"] = program.result
        return program

    unittest.main = recording_main
    sys.argv = [str(suite)]
    code = 0
    try:
        runpy.run_path(str(suite), run_name="__main__")
    except SystemExit as exc:
        code = exc.code if isinstance(exc.code, int) else (0 if exc.code is None else 1)
    except BaseException:
        import traceback
        traceback.print_exc()
        code = 1
    result = state["result"]
    # unittest.main(exit=False) returns instead of exiting 1, so restore the failure status.
    if code == 0 and result is not None and not result.wasSuccessful():
        code = 1
    payload = {
        "suite": suite.name,
        "unittestMainCalled": state["called"],
        "testsRun": getattr(result, "testsRun", 0) if result is not None else 0,
        "records": records,
    }
    record.write_text(json.dumps(payload), encoding="utf-8")
    return code


def run_suite(root: Path, suite: Path) -> dict:
    with tempfile.TemporaryDirectory() as tmp:
        record = Path(tmp) / "record.json"
        env = dict(os.environ, **{RECORD_ENV: str(record)})
        proc = subprocess.run(
            [sys.executable, str(Path(__file__).resolve()), "--run-one", str(suite)],
            cwd=root, env=env,
        )
        data = json.loads(record.read_text(encoding="utf-8")) if record.is_file() else {
            "suite": suite.name, "unittestMainCalled": False, "testsRun": 0, "records": [],
        }
    data["exitCode"] = proc.returncode
    return data


def write_junit(path: Path, results: list[dict]) -> None:
    suites = ElementTree.Element("testsuites")
    for data in results:
        # Successful subtests already have a parent result. A failed subtest
        # can be the only failure record for its parent.
        top = [r for r in data["records"] if not r.get("subtest") or r["status"] != "passed"]
        if not top or (data["exitCode"] and not any(
                r["status"] in ("failed", "error", "unexpected-success") for r in top)):
            top.append({"id": "suite execution", "status": "error"})
        suite = ElementTree.SubElement(suites, "testsuite", name=data["suite"], tests=str(len(top)),
                                       failures=str(sum(r["status"] in ("failed", "unexpected-success") for r in top)),
                                       errors=str(sum(r["status"] == "error" for r in top)),
                                       skipped=str(sum(r["status"] in ("skipped", "expected-failure") for r in top)))
        for r in top:
            case = ElementTree.SubElement(suite, "testcase", classname=data["suite"], name=r["id"])
            if r["status"] in ("failed", "unexpected-success"):
                ElementTree.SubElement(case, "failure", message=r["status"])
            elif r["status"] == "error":
                ElementTree.SubElement(case, "error")
            elif r["status"] in ("skipped", "expected-failure"):
                ElementTree.SubElement(case, "skipped", message=r["status"])
    path.parent.mkdir(parents=True, exist_ok=True)
    ElementTree.ElementTree(suites).write(path, encoding="utf-8", xml_declaration=True)


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--list", action="store_true", help="print included and excluded suites without running")
    parser.add_argument("--junit", type=Path, help="write a combined JUnit XML report")
    parser.add_argument("--ids", type=Path, help="write every recorded test ID and status as JSON")
    parser.add_argument("--root", type=Path, default=ROOT, help=argparse.SUPPRESS)
    parser.add_argument("--run-one", type=Path, help=argparse.SUPPRESS)
    args = parser.parse_args(argv)

    if args.run_one is not None:
        record = os.environ.get(RECORD_ENV)
        if not record:
            print(f"--run-one requires {RECORD_ENV}", file=sys.stderr)
            return 2
        return run_one(args.run_one, Path(record))

    root = args.root.resolve()
    included, excluded = discover(root)
    missing = missing_exclusions(root)
    if args.list:
        for path in included:
            print(f"include {path.relative_to(root).as_posix()}")
        for path in excluded:
            print(f"exclude {path.relative_to(root).as_posix()}: {EXCLUDED_SUITES[path.name]}")
        for name in missing:
            print(f"missing excluded suite {SUITE_DIR.as_posix()}/{name}")
        return 1 if missing else 0

    failed = bool(missing)
    for name in missing:
        print(f"ERROR: excluded suite {SUITE_DIR.as_posix()}/{name} does not exist", file=sys.stderr)
    if not included:
        print("ERROR: no Python test suites discovered", file=sys.stderr)
        failed = True
    for path in excluded:
        print(f"Skipping {path.relative_to(root).as_posix()}: {EXCLUDED_SUITES[path.name]}")

    results = []
    for suite in included:
        rel = suite.relative_to(root).as_posix()
        print(f"Running {rel}", flush=True)
        data = run_suite(root, suite)
        results.append(data)
        bad = [r for r in data["records"] if r["status"] in ("failed", "error", "unexpected-success")]
        status = "ok"
        if data["exitCode"] != 0 or bad:
            status, failed = "FAILED", True
        elif data["testsRun"] == 0:
            status, failed = "NO TESTS RAN", True
        print(f"{rel}: {data['testsRun']} tests, exit {data['exitCode']}, {status}", flush=True)

    total = sum(d["testsRun"] for d in results)
    ids = sum(len(d["records"]) for d in results)
    print(f"Python suites: {len(results)} run, {len(excluded)} skipped, {total} tests, {ids} recorded IDs, "
          f"{'FAILED' if failed else 'OK'}")
    if args.junit:
        write_junit(args.junit, results)
    if args.ids:
        args.ids.parent.mkdir(parents=True, exist_ok=True)
        args.ids.write_text(json.dumps(results, indent=1), encoding="utf-8")
    return 1 if failed else 0


if __name__ == "__main__":
    raise SystemExit(main())
