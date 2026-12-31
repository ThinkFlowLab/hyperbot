"""Unit tests for tests/support/check-test-catalog.py including negative cases."""

import copy
import importlib.util
import json
from pathlib import Path
import tempfile
import unittest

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
        target = next(e for e in mutated["entries"] if e["path"] == "tests/browser-prompts.test.mjs")
        target["lanes"] = ["L3-sandbox"]
        errors = MOD.validate_catalog(ROOT, mutated)
        self.assertTrue(any("Lane mismatch for tests/browser-prompts.test.mjs" in e for e in errors), errors)

    def test_unwired_without_reason_fails(self):
        mutated = copy.deepcopy(self.catalog)
        target = next(e for e in mutated["entries"] if e["path"] == "tests/live/memory-merge.mjs")
        target.pop("unwiredReason", None)
        errors = MOD.validate_catalog(ROOT, mutated)
        self.assertTrue(any("must specify a non-empty 'unwiredReason'" in e for e in errors), errors)

    def test_missing_redline_lane_fails(self):
        mutated = copy.deepcopy(self.catalog)
        target = next(e for e in mutated["entries"] if e["path"] == "tests/access.test.mjs")
        target["lanes"] = [l for l in target["lanes"] if l != "L1-redlines"]
        errors = MOD.validate_catalog(ROOT, mutated)
        self.assertTrue(any("Redline suite tests/access.test.mjs must include lane 'L1-redlines'" in e for e in errors), errors)

    def test_discover_detects_new_temp_file(self):
        with tempfile.TemporaryDirectory() as tmp:
            troot = Path(tmp)
            (troot / "tests").mkdir()
            (troot / "tests/new-case.test.mjs").write_text("import test from 'node:test';\n", encoding="utf-8")
            self.assertEqual(MOD.discover_test_files(troot), {"tests/new-case.test.mjs"})


if __name__ == "__main__":
    unittest.main()
