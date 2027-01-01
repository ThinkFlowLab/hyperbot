"""Check release source selection and reuse of original JUnit results."""

import importlib.util
import json
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch
from xml.etree import ElementTree as ET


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

    def test_release_cache_measurement_matches_attempt_and_both_orders(self):
        rows = [dict(pair=pair, enabled=enabled, input=count, cached=cached)
                for pair, enabled, count, cached in [(0, 0, 100, 0), (0, 1, 100, 90),
                                                      (1, 1, 900, 810), (1, 0, 900, 200)]]
        report = dict(sha="abc", repo="org/repo", run="10", attempt="2", calls=12, samples=rows, text="private")

        def measure(**changes):
            with patch.object(release, "download", return_value=[{**report, **changes}]):
                text = release.cache_measurement("org/repo", "abc", 10, 2)
                self.assertNotIn("private", text)
                return text

        self.assertIn("default 90.00%, inline 20.00%", measure())
        for change in (dict(sha="old"), dict(repo="fork"), dict(run="11"), dict(attempt="1"),
                       dict(calls=11), dict(samples=rows[1:]), dict(samples=rows[::-1]),
                       dict(samples=[*rows[:3], {**rows[3], "cached": 901}]),
                       dict(samples=[*rows[:3], {**rows[3], "input": False}])):
            self.assertIn("unavailable", measure(**change))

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
                release, "download", side_effect=[[score, source], [{}], [report]]):
            text = release.notes("org/repo", "abc", 10, 2)
            self.assertIn("120/165", text)
            self.assertIn("DeepSeek (live) — passed", text)
            self.assertIn("Composio (live) — not run", text)
            self.assertNotIn("private", text)
        with patch.dict(os.environ, CHANNEL="nightly", NIGHTLY_GAIA="14", NIGHTLY_INTEGRATION="15",
                        GAIA_STATUS="success", INTEGRATION_STATUS="success"), patch.object(
                release, "gh", return_value=json.dumps({"workflow_runs": [{**run, "id": 16}, run]})), patch.object(
                release, "download", return_value=[score, source]) as download:
            text = release.notes("org/repo", "abc", 10, 2)
            self.assertIn("runs/14) scored", text)
            self.assertIn("runs/15) — success", text)
            self.assertNotIn("runs/16", text)
            download.assert_called_once_with(14, "gaia-validation-aggregate", "summary.json", "provenance.json")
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

    def test_release_distinguishes_delivery_cost_and_quality_on_the_same_commit(self):
        sha = "a" * 40
        run = dict(id=14, event="schedule", head_branch="main", head_sha=sha, head_repository={"full_name": "org/repo"},
                   path=".github/workflows/gaia-nightly.yml", status="completed", conclusion="failure", run_attempt=1)
        source = dict(attempt=1, modified=False, commit=sha, model="fixture", model_url="private-endpoint",
                      enabled_tools=["web_search"], profile="private-profile", desktop_image="", profile_sha256="profile",
                      concurrency=4, run_timeout_ms=None, agent_core_version="fixture", dataset_revision="dataset",
                      scorer_revision="revision", scorer_sha256="scorer", questions_sha256="questions")
        cost = dict(tasks=165, accepted=142, incomplete_usage=0, weighted_tokens=14200, weighted_tokens_per_accepted=100)
        score = dict(attempt=1, total=165, finished=165, correct=142, with_model_calls=165,
                     states={"succeeded": 163, "failed": 2}, browser_verified=163, infrastructure={"tasks": 0},
                     efficiency=cost, performance={"timed": 165, "p95_ms": 12005})

        def render():
            with patch.object(release, "gh", return_value=json.dumps({"workflow_runs": [run]})), patch.object(
                    release, "download", return_value=[score, source]):
                text = release.benchmark("org/repo", sha)
                self.assertNotIn("private", text)
                return text

        baseline = self.root / "baseline.json"
        pinned = load("compare-gaia").pin(score, source)
        with patch.object(release, "BASELINE", baseline):
            for correct, units, quality, usage in [(143, 143000, "lower", "within"), (142, 141999, "maintained", "higher")]:
                baseline.write_text(json.dumps(dict(pinned, correct=correct, weighted_tenths=units)))
                text = render()
                self.assertIn("142/165", text)
                self.assertIn("verified 163 replies (21 incorrect). 2 failed during execution", text)
                self.assertIn("p95 12.005 s", text)
                self.assertIn("100.00 weighted tokens", text)
                self.assertIn(f"quality {quality}, unit cost {usage}", text)
                self.assertIn("workflow failed", text)
            with patch.dict(os.environ, REQUIRE_STABLE="true", NIGHTLY_GAIA="14"):
                with self.assertRaisesRegex(SystemExit, "complete"):
                    render()
                run["conclusion"] = "success"
                baseline.write_text(json.dumps(dict(pinned, correct=143)))
                with self.assertRaisesRegex(SystemExit, "quality regression"):
                    render()
                baseline.write_text(json.dumps(pinned))
                self.assertIn("+0 correct", render())
                source["modified"] = True
                with self.assertRaisesRegex(SystemExit, "complete"):
                    render()
                source["modified"] = False
                run["conclusion"] = "failure"
            source["concurrency"] = 5
            self.assertIn("comparison unavailable", render())
            self.assertIn("100.00 weighted tokens", render())
            source["concurrency"] = 4
            cost["incomplete_usage"] = 1
            score["performance"]["p95_ms"] = "private"
            self.assertIn("142/165", render())
            self.assertIn("unit cost unavailable", render())
            self.assertIn("comparison unavailable", render())
            self.assertIn("p95 unavailable", render())
            score["states"]["failed"] = 1
            self.assertIn("first pass unavailable", render())
            score["states"]["timed_out"] = 1
            self.assertIn("1 encountered infrastructure errors", render())
            self.assertIn("comparison unavailable", render())

    def test_nightly_never_borrows_a_score_or_claims_failed_checks_passed(self):
        with patch.dict(os.environ, CHANNEL="nightly", NIGHTLY_INTEGRATION="10", NIGHTLY_GAIA="",
                        INTEGRATION_STATUS="failure", GAIA_STATUS="different commit"), patch.object(release, "gh") as gh:
            text = release.notes("org/repo", "abc", 11, 1)
            self.assertIn("runs/10) — failure", text)
            self.assertIn("GAIA — different commit", text)
            self.assertIn("first pass unavailable", text)
            gh.assert_not_called()

    def test_release_source(self):
        run = dict(id=14, event="push", head_branch="main", head_sha="abc", head_repository={"full_name": "org/repo"},
                   path=".github/workflows/ci.yml", html_url="https://example.test/run/14",
                   status="completed", conclusion="success")
        env = dict(GITHUB_REPOSITORY="org/repo", GITHUB_SHA="newer-main", RELEASE_SHA="abc",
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
