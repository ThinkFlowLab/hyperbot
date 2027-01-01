"""Unit tests for tests/support/check-test-catalog.py including negative cases and taxonomy layout enforcement."""

import copy
import importlib.util
import json
from pathlib import Path
import shutil
import subprocess
import tempfile
import unittest

import fast_units

ROOT = Path(__file__).resolve().parents[2]
SPEC = importlib.util.spec_from_file_location("check_test_catalog", ROOT / "tests/support/check-test-catalog.py")
MOD = importlib.util.module_from_spec(SPEC)
assert SPEC.loader is not None
SPEC.loader.exec_module(MOD)


class TestCatalogValidation(unittest.TestCase):
    def setUp(self):
        self.catalog = json.loads((ROOT / "tests/support/test-catalog.json").read_text(encoding="utf-8"))

    def test_repository_catalog_passes(self):
        self.assertEqual(MOD.validate_catalog(ROOT), [])

    def test_unregistered_test_file_fails(self):
        mutated = copy.deepcopy(self.catalog)
        removed = mutated["entries"].pop(0)["path"]
        errors = MOD.validate_catalog(ROOT, mutated)
        self.assertTrue(any(f"Unregistered test file: {removed}" in e for e in errors), errors)

    def test_missing_cataloged_file_fails(self):
        mutated = copy.deepcopy(self.catalog)
        mutated["entries"].append({
            "path": "tests/does-not-exist-anywhere.test.mjs",
            "type": "UT",
            "lanes": ["L2-base"],
            "owner": "core",
        })
        errors = MOD.validate_catalog(ROOT, mutated)
        self.assertTrue(any("does not exist: tests/does-not-exist-anywhere.test.mjs" in e for e in errors), errors)

    def test_unknown_lane_fails(self):
        mutated = copy.deepcopy(self.catalog)
        mutated["entries"][0]["lanes"].append("L9-nonexistent")
        errors = MOD.validate_catalog(ROOT, mutated)
        self.assertTrue(any("Unknown lane 'L9-nonexistent'" in e for e in errors), errors)

    def test_wrong_lane_fails(self):
        mutated = copy.deepcopy(self.catalog)
        target = next(e for e in mutated["entries"] if e["path"] == "tests/unit/browser-prompts.test.mjs")
        target["lanes"] = ["L3-sandbox"]
        errors = MOD.validate_catalog(ROOT, mutated)
        self.assertTrue(any("Lane mismatch for tests/unit/browser-prompts.test.mjs" in e for e in errors), errors)

    def test_unwired_without_reason_fails(self):
        mutated = copy.deepcopy(self.catalog)
        target = next(e for e in mutated["entries"] if e["path"] == "tests/live/memory-merge.mjs")
        target.pop("unwiredReason", None)
        errors = MOD.validate_catalog(ROOT, mutated)
        self.assertTrue(any("must specify a non-empty 'unwiredReason'" in e for e in errors), errors)

    def test_missing_redline_lane_fails(self):
        mutated = copy.deepcopy(self.catalog)
        target = next(e for e in mutated["entries"] if e["path"] == "tests/st/access.test.mjs")
        target["lanes"] = [l for l in target["lanes"] if l != "L1-redlines"]
        errors = MOD.validate_catalog(ROOT, mutated)
        self.assertTrue(any("Redline suite tests/st/access.test.mjs must include lane 'L1-redlines'" in e for e in errors), errors)

    def test_fast_units_match_catalog_and_remain_in_base(self):
        selected = set(fast_units.suites(ROOT))
        self.assertTrue(selected)
        registered = {e["path"] for e in self.catalog["entries"] if "L1-unit" in e["lanes"]}
        self.assertEqual(selected, registered)
        base = set(subprocess.check_output(
            ["node", "tests/support/run-node-tests.mjs", "--list", "base"], cwd=ROOT, text=True,
        ).splitlines())
        worker = {f"tests/unit/{name}" for name in fast_units.WORKER_SUITES}
        self.assertFalse(selected & worker)
        self.assertTrue((worker | selected) <= base)
        mutated = copy.deepcopy(self.catalog)
        target = next(e for e in mutated["entries"] if e["path"] in selected)
        target["lanes"].remove("L1-unit")
        self.assertTrue(any("Lane mismatch" in e for e in MOD.validate_catalog(ROOT, mutated)))

    def test_fast_units_require_each_file_to_run_named_tests(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            unit = root / "tests/unit/new.test.mjs"
            unit.parent.mkdir(parents=True)
            unit.touch()
            selected = fast_units.suites(root)
            self.assertEqual(selected, ["tests/unit/new.test.mjs"])
            report = root / "results.xml"
            with self.assertRaisesRegex(ValueError, "missing_report"):
                fast_units.verify(report, selected, root)
            for name, result in [("works", "<skipped/>"), ("works", "<failure/>"), (selected[0], "")]:
                report.write_text(f'<testsuite><testcase name="{name}" file="{unit}">{result}</testcase></testsuite>')
                with self.assertRaisesRegex(ValueError, "passing named"):
                    fast_units.verify(report, selected, root)
            report.write_text(f'<testsuite><testcase name="works" file="{unit}"/></testsuite>')
            with self.assertRaisesRegex(ValueError, "mismatch"):
                fast_units.verify(report, selected + ["tests/unit/missing.test.mjs"], root)
            with self.assertRaisesRegex(ValueError, "empty"):
                fast_units.verify(report, [], root)
            fast_units.verify(report, selected, root)
            repeated = f'<testcase name="works" file="{unit}"/>'
            report.write_text(f"<testsuite>{repeated}{repeated}</testsuite>")
            with self.assertRaisesRegex(ValueError, "Duplicate"):
                fast_units.verify(report, selected, root)

    def test_discover_detects_new_temp_file(self):
        with tempfile.TemporaryDirectory() as tmp:
            troot = Path(tmp)
            (troot / "tests/st").mkdir(parents=True)
            (troot / "tests/st/new-case.test.mjs").write_text("import test from 'node:test';\n", encoding="utf-8")
            self.assertEqual(MOD.discover_test_files(troot), {"tests/st/new-case.test.mjs"})

    def test_flat_node_test_files_are_rejected(self):
        with tempfile.TemporaryDirectory() as tmp:
            troot = Path(tmp)
            (troot / "tests/st").mkdir(parents=True)
            (troot / "tests/sneaky.test.mjs").write_text("import test from 'node:test';\n", encoding="utf-8")
            (troot / "tests/st/ok.test.mjs").write_text("import test from 'node:test';\n", encoding="utf-8")
            self.assertEqual(MOD.find_flat_node_tests(troot), ["tests/sneaky.test.mjs"])
            self.assertEqual(MOD.discover_test_files(troot), {"tests/st/ok.test.mjs"})
        self.assertEqual(MOD.find_flat_node_tests(ROOT), [])
        stray = ROOT / "tests/zz-flat-layout-guard.test.mjs"
        self.assertFalse(stray.exists())
        stray.write_text("import test from 'node:test';\n", encoding="utf-8")
        try:
            errors = MOD.validate_catalog(ROOT)
        finally:
            stray.unlink()
        self.assertTrue(any("Flat test file not allowed: tests/zz-flat-layout-guard.test.mjs" in e for e in errors), errors)

    def test_discover_detects_new_taxonomy_directories(self):
        with tempfile.TemporaryDirectory() as tmp:
            troot = Path(tmp)
            expected = {
                "tests/unit/pure.test.mjs",
                "tests/st/system.test.mjs",
                "tests/e2e/server/api.test.mjs",
                "tests/performance/old-perf.test.mjs",
                "tests/dfx/recovery-extra.test.mjs",
                "tests/dfx/performance/headless.test.mjs",
            }
            for rel in expected | {"tests/legacy.test.mjs"}:
                path = troot / rel
                path.parent.mkdir(parents=True, exist_ok=True)
                path.write_text("import test from 'node:test';\n", encoding="utf-8")
            self.assertEqual(MOD.discover_test_files(troot), expected)
            self.assertEqual(MOD.find_flat_node_tests(troot), ["tests/legacy.test.mjs"])

    def test_expected_lanes_supports_new_taxonomy_directories(self):
        with tempfile.TemporaryDirectory() as tmp:
            troot = Path(tmp)
            for rel in (
                ".github/workflows/ci.yml",
                ".github/workflows/desktops.yml",
                ".github/workflows/reference-e2e.yml",
                ".github/workflows/deepseek.yml",
                ".github/workflows/live-group.yml",
                ".github/workflows/gaia-nightly.yml",
                ".github/workflows/execution-nightly.yml",
                ".github/workflows/dashboard.yml",
                ".github/workflows/release.yml",
                ".github/actions/composio-read-acceptance/action.yml",
                ".github/actions/advanced-e2e/action.yml",
                "tests/support/redlines.py",
                "tests/support/run-python-tests.py",
            ):
                dst = troot / rel
                dst.parent.mkdir(parents=True, exist_ok=True)
                shutil.copy2(ROOT / rel, dst)

            moved = {
                "tests/unit/pure.test.mjs": {"L1-unit", "L2-base"},
                "tests/unit/conversation-ledger.test.mjs": {"L2-base"},
                "tests/st/access.test.mjs": {"L1-redlines", "L2-base"},
                "tests/st/execution-benchmark.test.mjs": {"L2-base", "L3-sandbox"},
                "tests/st/sandbox.test.mjs": {"L2-base", "L3-sandbox"},
                "tests/st/gaia-capability-system.test.mjs": {"L2-base", "L3-sandbox"},
                "tests/st/handoff.test.mjs": {"L2-base", "L4-advanced-e2e"},
                "tests/e2e/server/custom.test.mjs": {"L2-base"},
                "tests/dfx/performance/headless.test.mjs": {"L3-sandbox"},
            }
            for rel in moved:
                path = troot / rel
                path.parent.mkdir(parents=True, exist_ok=True)
                body = "import test from 'node:test';\n"
                if rel == "tests/st/gaia-capability-system.test.mjs":
                    body += "// tests/support/worker-readers.test.py\n"
                path.write_text(body, encoding="utf-8")

            discovered = MOD.discover_test_files(troot)
            redlines = MOD.load_redline_suites(troot)
            self.assertIn("tests/st/access.test.mjs", redlines)
            expected_lanes, wf_errors = MOD.expected_lanes_for_repo(troot, discovered, redlines)
            self.assertEqual(wf_errors, [])
            for rel, want in moved.items():
                self.assertEqual(expected_lanes[rel], want, f"lane mismatch for {rel}")

    def test_run_node_tests_helper_uses_taxonomy_paths(self):
        base_out = subprocess.check_output(
            ["node", str(ROOT / "tests/support/run-node-tests.mjs"), "--list", "base"],
            cwd=ROOT, text=True,
        ).strip().splitlines()
        self.assertIn("tests/st/access.test.mjs", base_out)
        perf_out = subprocess.check_output(
            ["node", str(ROOT / "tests/support/run-node-tests.mjs"), "--list", "performance"],
            cwd=ROOT, text=True,
        ).strip().splitlines()
        self.assertIn("tests/dfx/headless.test.mjs", perf_out)
        resolved = subprocess.check_output(
            ["node", str(ROOT / "tests/support/run-node-tests.mjs"), "--resolve", "sandbox.test.mjs"],
            cwd=ROOT, text=True,
        ).strip()
        self.assertEqual(resolved, "tests/st/sandbox.test.mjs")

        with tempfile.TemporaryDirectory() as tmp:
            troot = Path(tmp)
            for rel in (
                "tests/unit/a.test.mjs",
                "tests/st/sandbox.test.mjs",
                "tests/e2e/server/c.test.mjs",
                "tests/dfx/performance/headless.test.mjs",
            ):
                p = troot / rel
                p.parent.mkdir(parents=True, exist_ok=True)
                p.write_text("", encoding="utf-8")
            script = (
                f"import {{ listGroup, resolveSuite }} from {(ROOT / 'tests/support/run-node-tests.mjs').as_uri()!r};"
                f"const r = {str(troot)!r};"
                "console.log(JSON.stringify({ base: listGroup('base', r), perf: listGroup('performance', r), sb: resolveSuite('sandbox.test.mjs', r) }));"
            )
            out = json.loads(subprocess.check_output(["node", "--input-type=module", "-e", script], text=True))
            self.assertEqual(out["base"], ["tests/e2e/server/c.test.mjs", "tests/st/sandbox.test.mjs", "tests/unit/a.test.mjs"])
            self.assertEqual(out["perf"], ["tests/dfx/performance/headless.test.mjs"])
            self.assertEqual(out["sb"], "tests/st/sandbox.test.mjs")


if __name__ == "__main__":
    unittest.main()
