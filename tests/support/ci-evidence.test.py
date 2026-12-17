"""Check release source selection and reuse of original JUnit results."""

import importlib.util
import json
import os
import subprocess
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch
from xml.etree import ElementTree as ET

import yaml


def load(name):
    spec = importlib.util.spec_from_file_location(name, Path(__file__).with_name(name + ".py"))
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


release = load("release-notes")
ci = load("release-ci-source")
hx = load("verify-advanced-e2e")


class EvidenceTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)

    def test_release_uses_matching_public_evidence(self):
        run = dict(id=14, event="schedule", head_branch="main", head_sha="abc", head_repository={"full_name": "org/repo"},
                   path=".github/workflows/gaia-nightly.yml", status="completed", run_attempt=1)
        score = dict(attempt=1, total=165, finished=165, correct=120, with_model_calls=165,
                     states={"succeeded": 165}, browser_verified=165)
        source = dict(commit="abc", modified=False, attempt=1, model_url="private")
        report = dict(schema="ci-gates/gate-report@1", repo="org/repo", sha="abc", run=dict(id=10, attempt=2),
                      results=[dict(id="model", status="pass"), dict(id="connector", status="not_run"),
                               dict(id="desktops", status="private")])
        with patch.object(release, "gh", return_value=json.dumps({"workflow_runs": [run]})), patch.object(
                release, "download", side_effect=[[score, source], [report]]):
            text = release.notes("org/repo", "abc", 10, 2)
            self.assertIn("120/165", text)
            self.assertIn("DeepSeek (live) — passed", text)
            self.assertIn("Composio (live) — not run", text)
            self.assertNotIn("private", text)
        for change in [dict(event="pull_request"), dict(head_sha="other"), dict(run_attempt=2),
                       dict(head_repository={"full_name": "fork/repo"}), dict(path="other.yml")]:
            with patch.object(release, "gh", return_value=json.dumps({"workflow_runs": [{**run, **change}]})), patch.object(
                    release, "download", return_value=[report]):
                text = release.notes("org/repo", "abc", 10, 3)
                self.assertIn("first pass unavailable", text)
                self.assertIn("breakdown unavailable", text)
        for change in [dict(commit="other"), dict(attempt=2), dict(modified=True)]:
            with patch.object(release, "gh", return_value=json.dumps({"workflow_runs": [run]})), patch.object(
                    release, "download", return_value=[score, {**source, **change}]):
                self.assertIn("unavailable", release.benchmark("org/repo", "abc"))

    def test_release_source(self):
        run = dict(id=14, event="push", head_branch="main", head_sha="abc", head_repository={"full_name": "org/repo"},
                   path=".github/workflows/ci.yml", html_url="https://example.test/run/14",
                   status="completed", conclusion="success")
        env = dict(GITHUB_REPOSITORY="org/repo", GITHUB_SHA="abc",
                   GITHUB_OUTPUT=str(self.root / "output"), GITHUB_STEP_SUMMARY=str(self.root / "summary"))
        artifacts = [{"name": name, "expired": False} for name in ci.REQUIRED_ARTIFACTS]
        for field, value in [("event", "pull_request"), ("head_branch", "other"), ("head_sha", "other"),
                             ("head_repository", {"full_name": "other/repo"}), ("path", "other.yml")]:
            self.assertFalse(ci.eligible({**run, field: value}, "org/repo", "abc"))
        with patch.dict(os.environ, env), patch.object(ci.time, "sleep"):
            with patch.object(ci, "api", side_effect=[{"workflow_runs": [{**run, "status": "in_progress"}]},
                                                      run, {"artifacts": artifacts}]):
                ci.main()
                self.assertEqual((self.root / "output").read_text(), "run_id=14\n")
            with patch.object(ci, "api", side_effect=[{"workflow_runs": [run]},
                                                      {"artifacts": [{**a, "expired": True} for a in artifacts]}]):
                ci.main()
                self.assertEqual((self.root / "output").read_text().splitlines()[-1], "run_id=")
            with patch.object(ci, "api", return_value={"workflow_runs": [{**run, "conclusion": "failure"}]}):
                with self.assertRaises(SystemExit):
                    ci.main()

    def test_pr_gate_requires_all_jobs_and_passes_no_provider_secrets(self):
        workflows = Path(__file__).resolve().parents[2] / ".github/workflows"
        jobs = yaml.safe_load((workflows / "ci.yml").read_text())["jobs"]
        gate = jobs.pop("required-checks")
        self.assertCountEqual(gate["needs"], jobs)
        self.assertIn("advanced", jobs)
        for job in jobs.values():
            self.assertNotIn("secrets", job)
            self.assertNotIn("secrets.", json.dumps(job))
        self.assertFalse(jobs["desktops"].get("with", {}).get("run_gaia100", False))
        for status in ("success", "failure", "cancelled", "skipped"):
            results = {job: {"result": "success"} for job in jobs}
            results["advanced"]["result"] = status
            env = dict(os.environ, JOBS=json.dumps(results), GITHUB_STEP_SUMMARY=str(self.root / "summary"))
            result = subprocess.run(["bash", "-eo", "pipefail", "-c", gate["steps"][0]["run"]],
                                    env=env, capture_output=True, text=True)
            self.assertEqual(result.returncode == 0, status == "success", result.stderr)

    def test_pr_reports_partition_the_catalog_and_require_each_pass(self):
        lanes = ["local-product", "local-sdk", "desktop", "base", "chat"]
        self.assertCountEqual([n for lane in lanes for n in hx.LANES[lane]] + [55], range(1, 61))
        report = self.root / "report.xml"
        for lane in lanes:
            with self.subTest(lane=lane):
                root = ET.Element("testsuites")
                if lane in hx.SHARED:
                    ET.SubElement(root, "testcase", name="unrelated")
                for number in hx.LANES[lane]:
                    case = ET.SubElement(root, "testcase", name=f"HX-{number:02} case", file=hx.OWNERS.get(number, "local"))

                def verify():
                    ET.ElementTree(root).write(report)
                    hx.complete(report, hx.LANES[lane], [], shared=lane in hx.SHARED)

                verify()
                ET.SubElement(case, "skipped")
                with self.assertRaisesRegex(ValueError, "did not pass"):
                    verify()
                root.remove(case)
                with self.assertRaisesRegex(ValueError, "missing"):
                    verify()

    def test_junit_join_and_rejections(self):
        target = self.root / "advanced.xml"
        source = self.root / "chat-results.xml"
        src = '<testcase name="HX-01 shared" file="apps/chat/test/gaia.test.mjs"/>'
        for records, error in [
            (src, None), ("", "missing"), (src * 2, "duplicate"), (src.replace("gaia.test", "other.test"), "source"),
            (src.replace("/>", "><skipped/></testcase>"), "did not pass"),
            (src.replace("/>", "><failure/></testcase>"), "did not pass"),
        ]:
            with self.subTest(records=records):
                target.write_text('<testsuites><testcase name="HX-02 local"/></testsuites>')
                source.write_text(f"<testsuites>{records}</testsuites>")
                args = (target, {1, 2}, [(source, {1}, 14)])
                if error:
                    with self.assertRaisesRegex(ValueError, error):
                        hx.complete(*args)
                else:
                    hx.complete(*args)
                    case = ET.parse(target).find("testcase[@evidence_run_id='14']")
                    self.assertEqual(case.get("evidence_report"), source.name)


if __name__ == "__main__":
    unittest.main()
