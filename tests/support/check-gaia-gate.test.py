"""Unit tests for the CI gate without accessing GAIA or its credentials."""

from hashlib import sha256
from pathlib import Path
import json
import os
import runpy
import subprocess
import sys
from tempfile import TemporaryDirectory
import unittest


check = runpy.run_path(str(Path(__file__).with_name("check-gaia-gate.py")))["check"]
publish = runpy.run_path(str(Path(__file__).with_name("publish-gaia-dashboard.py")))["publish"]


tool = Path(__file__).with_name("compare-gaia.py")
comparison = runpy.run_path(str(tool))
compare = comparison["compare"]


class GaiaComparisonTest(unittest.TestCase):
    def pair(self, score=149, rate=100):
        provenance = dict(attempt=1, modified=False, commit="a" * 40, model="fixture",
                          model_url="private-endpoint", enabled_tools=["web_search"], profile="fixture",
                          desktop_image="", profile_sha256="profile", concurrency=4, run_timeout_ms=None,
                          agent_core_version="fixture", dataset_revision="dataset", scorer_revision="revision",
                          scorer_sha256="scorer", questions_sha256="questions")
        cost = dict(tasks=165, accepted=score, incomplete_usage=0, weighted_tokens=rate * score,
                    weighted_tokens_per_accepted=rate)
        return dict(attempt=1, total=165, finished=165, with_model_calls=165, states={"succeeded": 165},
                    browser_verified=165, correct=score, infrastructure={"tasks": 0}, efficiency=cost), provenance

    def test_search_outage_prevents_benchmark_comparisons(self):
        before = self.pair()
        after = self.pair()
        after[0]["search_diagnostics"] = {"unavailable_web_searches": 10, "distinct_web_searches": 0}
        with self.assertRaisesRegex(ValueError, "web search"):
            compare(before, after)
        after[0]["search_diagnostics"]["distinct_web_searches"] = 10
        compare(before, after)
        after[0]["web_read_outcomes"] = {"fetch_webpage": {"unavailable": 18}}
        with self.assertRaisesRegex(ValueError, "page retrieval"):
            compare(before, after)
        after[0]["web_read_outcomes"]["fetch_webpage"]["ok"] = 1
        compare(before, after)

    def test_sample_cannot_replace_the_weekly_baseline(self):
        from unittest.mock import patch
        check = runpy.run_path(str(Path(__file__).with_name("check-gaia-gate.py")))["check"]
        sample = dict(total=99, finished=99, correct=84, with_model_calls=99,
                      states={"succeeded": 99}, browser_verified=99)
        with patch.dict(os.environ, BENCH_MODE="sample"):
            check(sample, 84)
            for key in ["correct", "finished", "with_model_calls", "browser_verified"]:
                with self.assertRaises(ValueError):
                    check({**sample, key: sample[key] - 1}, 84)
        with patch.dict(os.environ, BENCH_MODE="weekly"):
            with self.assertRaises(ValueError):
                check(sample, 84)

    def test_compare_exact_thresholds_and_quality_regression(self):
        for baseline, score, rate, quality, savings, target, accuracy in [
            (148, 149, 70, True, True, True, True),
            (148, 148, 70, True, True, True, False),
            (149, 149, 70.1, True, True, False, True),
            (150, 149, 60, False, False, False, True),
            (149, 149, 105, True, False, False, True),
        ]:
            report = compare(self.pair(baseline), self.pair(score, rate))
            self.assertEqual((report["quality_maintained"], report["savings_verified"],
                              report["cost_target_met"], report["accuracy_target_met"]),
                             (quality, savings, target, accuracy))
            self.assertNotIn("private-endpoint", json.dumps(report))

    def test_cli_reads_only_aggregates_and_keeps_endpoints_private(self):
        with TemporaryDirectory() as directory:
            root = Path(directory)
            summary, provenance = self.pair()
            (root / "summary.json").write_text(json.dumps(summary))
            for complete in (False, True):
                if complete:
                    (root / "provenance.json").write_text(json.dumps(provenance))
                result = subprocess.run([sys.executable, tool, root, root], text=True, capture_output=True)
                self.assertEqual(result.returncode, 0 if complete else 1)
                self.assertNotIn("private-endpoint", result.stdout + result.stderr)
                if complete:
                    self.assertEqual(json.loads(result.stdout)["cost_reduction_percent"], 0)

    def test_stability_matches_task_ids_without_exporting_them(self):
        with TemporaryDirectory() as directory:
            before, after = [Path(directory) / name for name in ["before", "after"]]
            summary, source = self.pair()
            del summary["efficiency"]
            rows = [f"private-{i},succeeded,True,{i < 149},{i},2" for i in range(165)]

            def write(path, cases, metadata, columns=""):
                path.mkdir(exist_ok=True)
                (path / "summary.json").write_text(json.dumps(summary))
                (path / "provenance.json").write_text(json.dumps(metadata))
                (path / "scores.csv").write_text(
                    "task_id,state,browser_verified,correct,elapsed_ms,model_calls" + columns + "\n" + "\n".join(cases))

            def run(expected):
                result = subprocess.run([sys.executable, tool.with_name("gaia-stability.py"), before, after],
                                        text=True, capture_output=True)
                self.assertEqual(result.returncode, expected, result.stderr)
                self.assertNotIn("private-", result.stdout + result.stderr)
                return result.stdout

            write(before, rows, source)
            original = rows.copy()
            rows[0] = rows[0].replace("True,True", "True,False")
            rows[-1] = rows[-1].replace("True,False", "True,True")
            write(after, reversed(rows), source)
            report = json.loads(run(0))[1]
            self.assertEqual([report[k] for k in ("gained", "lost", "p50_ms", "p95_ms", "model_calls")],
                             [1, 1, 82, 156, 330])
            for change in [{"model": "other"}, {"attempt": 2}, {"modified": True}]:
                write(after, rows, {**source, **change})
                self.assertEqual(run(1), "")
            for invalid in [rows[1], rows[0].replace("-0", "-999"), rows[0].replace("True", "False"),
                            rows[0].replace("False", "True"), rows[0].replace(",0,", ",-1,")]:
                write(after, [invalid, *rows[1:]], source)
                self.assertEqual(run(1), "")
            write(after, rows[:-1], source)
            self.assertEqual(run(1), "")

            columns = ",level,attachment"
            groups = [f",{level},{i < 38}" for i, level in enumerate([1] * 53 + [2] * 86 + [3] * 26)]
            current = [row + group for row, group in zip(rows, groups)]
            baseline = [row + group for row, group in zip(original, groups)]
            write(before, baseline, source, columns)
            write(after, rows, source)
            self.assertEqual(run(1), "")
            current[0] = current[0].replace("succeeded,True", "failed,False")
            summary.update(states={"failed": 1, "succeeded": 164}, browser_verified=164)
            write(after, reversed(current), source, columns)
            report = json.loads(run(0))[1]
            self.assertEqual(report["lost_failed"], 1)
            for dimension, lost, gained in [("by_level", "1", "3"), ("by_attachment", "True", "False")]:
                groups = report[dimension]
                self.assertEqual(sum(group["total"] for group in groups.values()), 165)
                self.assertEqual(groups[lost]["lost_failed"], 1)
                self.assertEqual(groups[gained]["gained"], 1)
                for field in ("gained", "lost", "correct", "failed"):
                    self.assertEqual(sum(group[field] for group in groups.values()), report[field])
            for suffix in [",1,False", ",2,True", ",private-tag,True", ",1,", ",1,private-tag"]:
                write(after, [current[0].rsplit(",", 2)[0] + suffix, *current[1:]], source, columns)
                self.assertEqual(run(1), "")
            swapped = current.copy()
            swapped[0] = current[0].rsplit(",", 2)[0] + ",3,False"
            swapped[-1] = current[-1].rsplit(",", 2)[0] + ",1,True"
            write(after, swapped, source, columns)
            self.assertEqual(run(1), "")

    def test_history_requires_comparable_first_passes(self):
        with TemporaryDirectory() as directory:
            paths = [Path(directory) / name for name in ["before", "after"]]
            for index, path in enumerate(paths):
                path.mkdir()
                summary, config = self.pair(149 + index, 100 - index)
                summary["performance"] = dict(timed=165, p50_ms=50, p95_ms=120, cached_input=5, input_tokens=20)
                config["commit"] = "ab"[index] * 40
                (path / "summary.json").write_text(json.dumps(summary))
                (path / "provenance.json").write_text(json.dumps(config))

            def report(expected):
                result = subprocess.run([sys.executable, tool.with_name("gaia-history.py"), *paths],
                                        text=True, capture_output=True)
                self.assertEqual(result.returncode, expected, result.stderr)
                self.assertNotIn("private-endpoint", result.stdout + result.stderr)
                return result.stdout

            rows = json.loads(report(0))
            self.assertEqual([row["correct"] for row in rows], [149, 150])
            self.assertEqual([row["weighted_tokens_per_accepted"] for row in rows], [100, 99])
            self.assertEqual(rows[1]["cached_input_share"], 0.25)
            for change in [{"model": "changed"}, {"attempt": 2}, {}]:
                (path / "provenance.json").write_text(json.dumps({**config, **change}))
                if not change:
                    summary["performance"]["timed"] = 164
                    (path / "summary.json").write_text(json.dumps(summary))
                self.assertEqual(report(1), "")

    def test_unpinned_gate_offers_only_a_valid_redacted_candidate(self):
        with TemporaryDirectory() as directory:
            root = Path(directory)
            source, baseline = root / "summary.json", root / "baseline.json"
            baseline.write_text("null")
            summary, provenance = self.pair()
            for mode in ["complete", "incomplete", "retry", "missing"]:
                with self.subTest(mode=mode):
                    report = root / mode
                    summary["efficiency"]["incomplete_usage"] = int(mode == "incomplete")
                    source.write_text(json.dumps(dict(summary, attempt=2 if mode == "retry" else 1)))
                    metadata = root / "provenance.json"
                    if mode == "missing":
                        metadata.unlink()
                    else:
                        metadata.write_text(json.dumps(provenance))
                    run = subprocess.run([sys.executable, tool.with_name("check-gaia-gate.py"), source, baseline],
                                         env={**os.environ, "GITHUB_STEP_SUMMARY": str(report),
                                              "HYPERBOT_GAIA_MIN_CORRECT": "100"}, text=True, capture_output=True)
                    self.assertEqual(run.returncode, int(mode == "retry"), run.stderr)
                    self.assertNotIn("private-endpoint", run.stdout + run.stderr + report.read_text())
                    self.assertEqual(baseline.read_text(), "null")
                    for output in (run.stdout, report.read_text()):
                        if mode == "complete":
                            expected = json.loads(subprocess.check_output([sys.executable, tool, "--pin", root]))
                            self.assertEqual(json.loads(output.split("```json\n")[1].split("\n```")[0]), expected)
                        else:
                            self.assertNotIn("settings_sha256", output)
                            self.assertIn("No eligible candidate", output)

    def test_checked_in_baseline_compares_exact_weighted_tenths(self):
        path = tool.resolve().parents[2] / "docs/benchmarks/gaia-2023/baseline.json"
        record = json.loads(path.read_text())
        self.assertEqual(set(record), {"commit", "settings_sha256", "correct", "weighted_tenths"})
        self.assertRegex(record["commit"], r"^[0-9a-f]{40}$")
        self.assertRegex(record["settings_sha256"], r"^[0-9a-f]{64}$")
        score, units = record["correct"], record["weighted_tenths"]
        self.assertTrue(1 <= score <= 165 and units > 0)
        summary, config = self.pair(score, units / (10 * score))
        gate = comparison["regression_check"]
        with self.assertRaisesRegex(ValueError, "Unmatched settings"):
            gate(record, summary, config)
        fixture = dict(record, settings_sha256=comparison["pin"](summary, config)["settings_sha256"])
        self.assertEqual(gate(fixture, summary, config), (False, False))
        self.assertEqual(gate(fixture, *self.pair(score, (units + 1) / (10 * score))), (False, True))

    def test_runtime_upgrade_preserves_cost_and_all_other_settings(self):
        summary, config = self.pair(143)
        old = dict(config, agent_core_version="0.1.21",
                   profile_sha256="1249bead038f309add945061a5c9fc1b57f8bb9b1cac8a35ad62154385a91360")
        baseline = comparison["pin"](summary, old)
        profile = Path("examples/gaia-validation-no-computer.mjs")
        new = dict(config, agent_core_version="0.1.23", profile_sha256=sha256(profile.read_bytes()).hexdigest())
        gate = comparison["regression_check"]
        self.assertEqual(gate(baseline, self.pair(137)[0], new), (True, False))
        self.assertEqual(gate(baseline, self.pair(143, 101)[0], new), (False, True))
        for change in (dict(concurrency=3), dict(profile_sha256="other"), dict(agent_core_version="0.1.24")):
            with self.assertRaisesRegex(ValueError, "Unmatched settings"):
                gate(baseline, summary, dict(new, **change))
        with self.assertRaisesRegex(ValueError, "agent_core_version"):
            compare((summary, old), (summary, dict(old, agent_core_version="0.1.23")))

    def test_pinned_nightly_gate(self):
        with TemporaryDirectory() as directory:
            root = Path(directory)
            source = root / "summary.json"
            baseline = root / "baseline.json"

            def write(score=149, rate=100, model="fixture", missing=0):
                summary, provenance = self.pair(score, rate)
                summary["efficiency"]["incomplete_usage"] = missing
                source.write_text(json.dumps(summary))
                (root / "provenance.json").write_text(json.dumps(dict(provenance, model=model)))

            def gate(expected, message, floor=137):
                (root / "report").write_text("")
                run = subprocess.run([sys.executable, tool.with_name("check-gaia-gate.py"), source, baseline],
                                     env={**os.environ, "HYPERBOT_GAIA_MIN_CORRECT": str(floor),
                                          "GITHUB_STEP_SUMMARY": str(root / "report")}, text=True, capture_output=True)
                self.assertEqual(run.returncode, expected, run.stderr)
                self.assertIn(message, run.stdout + run.stderr)
                self.assertNotIn("private-endpoint", run.stdout + run.stderr + (root / "report").read_text())

            write()
            gate(1, "Comparison unavailable")
            baseline.write_text("null")
            gate(0, "comparison not run")
            record = subprocess.check_output([sys.executable, tool, "--pin", root], text=True)
            self.assertNotIn("private-endpoint", record)
            baseline.write_text(record)
            gate(0, "Fewer correct answers: False")
            snapshot = json.loads(source.read_text())
            snapshot["window_diagnostics"] = dict(cases_with_data=164, cases_with_peak=161,
                                                  peak_agent_input_tokens=124800, cases_with_switches=2,
                                                  window_switches=3, repeated_tool_calls=8)
            source.write_text(json.dumps(snapshot))
            gate(0, "124,800 tokens (161 tasks with complete usage). Observed 3 window switches in 2 tasks "
                    "and 8 exact repeat calls across 164 tasks")
            snapshot["window_diagnostics"].update(cases_with_peak=0, peak_agent_input_tokens=None)
            source.write_text(json.dumps(snapshot))
            gate(0, "Peak agent input was unavailable")
            gate(1, "configured minimum", floor=150)
            write(150)
            gate(0, "Higher weighted cost per accepted task: False")
            write(136)
            gate(1, "configured minimum of 137")
            for score in [137, 138, 142]:
                write(score)
                gate(0, "Fewer correct answers: True")
            write(137, 101)
            gate(1, "Higher weighted cost per accepted task: True")
            write(150, 101)
            gate(1, "Higher weighted cost per accepted task: True")
            write(model="different")
            gate(1, "Comparison unavailable")
            self.assertIn("Baseline candidate for review", (root / "report").read_text())
            self.assertEqual(baseline.read_text(), record)
            write(model="different", missing=1)
            gate(1, "Settings do not match")
            self.assertNotIn("Baseline candidate", (root / "report").read_text())
            write(missing=1)
            gate(1, "Comparison unavailable")
            incident = json.loads(source.read_text())
            incident.update(correct=81, states={"succeeded": 99, "failed": 66}, browser_verified=99,
                            failure_timing={"timed": 66, "peak_60s": 64})
            incident["failed_run_last_agent_call"] = {"model_http_524": 60, "model_transport": 5, "empty_response": 1,
                                                       "private-endpoint": 77, "model_timeout": "private-endpoint"}
            incident["efficiency"].update(accepted=81, incomplete_usage=66, weighted_tokens_per_accepted=None)
            source.write_text(json.dumps(incident))
            gate(1, "64 in a rolling minute")
            self.assertIn("165 cases had an admitted model call", (root / "report").read_text())
            self.assertIn("HTTP 524: 60", (root / "report").read_text())
            self.assertIn("transport: 5", (root / "report").read_text())
            self.assertIn("empty response: 1", (root / "report").read_text())
            self.assertNotIn("Settings do not match", (root / "report").read_text())
            self.assertNotIn("Baseline candidate", (root / "report").read_text())
            self.assertIn("66 incomplete measurements", (root / "report").read_text())
            incident["failure_timing"] = {"timed": 65, "peak_60s": None}
            source.write_text(json.dumps(incident))
            gate(1, "peak unavailable")

    def test_reject_unmatched_settings_and_incomplete_passes(self):
        for key in comparison["SETTINGS"]:
            candidate = self.pair()
            candidate[1][key] = "different"
            with self.assertRaises(ValueError):
                compare(self.pair(), candidate)
        for section, key, value in [
            (None, "attempt", 2), (None, "finished", 164), ("infrastructure", "tasks", 1),
            ("efficiency", "incomplete_usage", 1), ("efficiency", "weighted_tokens", None),
            ("efficiency", "weighted_tokens_per_accepted", 50), ("efficiency", "accepted", 0),
        ]:
            summary, metadata = self.pair()
            (summary[section] if section else summary)[key] = value
            with self.assertRaises(ValueError):
                compare((summary, metadata), self.pair())

    def test_llmbots_gateway_matches_only_the_pinned_direct_route(self):
        summary, direct = self.pair(143)
        old = dict(direct, model_url="https://api.deepseek.com/", agent_core_version="0.1.21",
                   profile_sha256="1249bead038f309add945061a5c9fc1b57f8bb9b1cac8a35ad62154385a91360")
        baseline = comparison["pin"](summary, old)
        gateway = dict(direct, model_url="https://api-4-agent-ci-infra.llmbots.co/v1", agent_core_version="0.1.23",
                       profile_sha256="90dfcdadc3dc461c5b09e1f17c5099c027c2b41194e833984d6aafc3c2c2b31b")
        gate = comparison["regression_check"]
        self.assertTrue(comparison["settings_match"](baseline, gateway))
        self.assertEqual(gate(baseline, summary, gateway), (False, False))
        self.assertEqual(gate(baseline, self.pair(142)[0], gateway), (True, False))
        self.assertEqual(gate(baseline, self.pair(143, 101)[0], gateway), (False, True))
        for change in (dict(model_url="https://other.example/v1"), dict(model_url="https://api.deepseek.com"),
                       dict(model="other"), dict(concurrency=3), dict(agent_core_version="0.1.24"),
                       dict(profile_sha256="other")):
            with self.subTest(change=change), self.assertRaisesRegex(ValueError, "Unmatched settings"):
                gate(baseline, summary, dict(gateway, **change))
        # Pairwise comparisons and savings claims still require identical settings.
        with self.assertRaisesRegex(ValueError, "model_url"):
            compare((summary, old), (summary, gateway))

    def test_sparse_usage_gap_uses_the_measured_lower_bound(self):
        with TemporaryDirectory() as directory:
            root = Path(directory)
            source, baseline, scores = root / "summary.json", root / "baseline.json", root / "scores.csv"
            summary, provenance = self.pair(147, 100)
            gateway = dict(provenance, model_url="https://api-4-agent-ci-infra.llmbots.co/v1",
                           agent_core_version="0.1.23",
                           profile_sha256="90dfcdadc3dc461c5b09e1f17c5099c027c2b41194e833984d6aafc3c2c2b31b")
            pinned, _ = self.pair(143)
            old = dict(provenance, model_url="https://api.deepseek.com/", agent_core_version="0.1.21",
                       profile_sha256="1249bead038f309add945061a5c9fc1b57f8bb9b1cac8a35ad62154385a91360")
            baseline.write_text(json.dumps(comparison["pin"](pinned, old)))
            (root / "provenance.json").write_text(json.dumps(gateway))

            def write(measured_each, gaps=1, score=147, drop_scores=False):
                current = json.loads(json.dumps(summary))
                current.update(correct=score)
                current["efficiency"].update(accepted=score, incomplete_usage=gaps, weighted_tokens=None,
                                             weighted_tokens_per_accepted=None)
                source.write_text(json.dumps(current))
                rows = ["task_id,state,correct,browser_verified,weighted_tokens,usage_gap"]
                for i in range(165):
                    missing = i < gaps
                    # The first task carries the usage gap and is counted as accepted.
                    correct = i < score
                    rows.append(f"private-{i},succeeded,{correct},True,{'' if missing else measured_each},"
                                f"{'unknown' if missing else ''}")
                scores.write_text("\n".join(rows) + "\n")
                if drop_scores:
                    scores.unlink()

            def gate(expected, message):
                run = subprocess.run([sys.executable, tool.with_name("check-gaia-gate.py"), source, baseline],
                                     env={**os.environ, "HYPERBOT_GAIA_MIN_CORRECT": "137"},
                                     text=True, capture_output=True)
                self.assertEqual(run.returncode, expected, run.stdout + run.stderr)
                self.assertIn(message, run.stdout + run.stderr)
                self.assertNotIn("private-", run.stdout + run.stderr)
                self.assertNotIn("llmbots", run.stdout + run.stderr)

            # 164 measured tasks at 89.0 sum to 14,596, below 100 per accepted task.
            write(89.0)
            gate(0, "measured lower bound of 99.29 weighted tokens")
            self.assertEqual(comparison["measured_lower_bound"](json.loads(source.read_text()), scores), (145960, 147))
            # A blowup on the measured tasks is still proven by the lower bound.
            write(89.8)
            gate(1, "Higher weighted cost per accepted task: True")
            # Several retried provider errors can leave more than one task unmeasured.
            write(89.0, gaps=2)
            gate(0, "2 tasks have incomplete usage. Cost is compared by its measured lower bound of 98.69")
            write(89.0, gaps=8)
            gate(0, "8 tasks have incomplete usage. Cost is compared by its measured lower bound of 95.05")
            # The measured tasks alone can still prove a cost regression with several gaps.
            write(94.0, gaps=8)
            gate(1, "Higher weighted cost per accepted task: True")
            # Fewer correct answers are still reported when the cost bound passes.
            write(89.0, gaps=8, score=142)
            gate(0, "Fewer correct answers: True")
            # Up to 16 unmeasured tasks stay comparable; more leave the bound too loose.
            write(20.0, gaps=16)
            gate(0, "16 tasks have incomplete usage.")
            write(20.0, gaps=17)
            gate(1, "Comparison unavailable")
            write(89.0, drop_scores=True)
            gate(1, "Comparison unavailable")
            write(89.0)
            scores.write_text(scores.read_text().replace("private-5,", "private-4,"))
            gate(1, "Comparison unavailable")
            write(89.0, score=136)
            gate(1, "configured minimum of 137")


class OfficialGaiaGateTest(unittest.TestCase):
    def setUp(self):
        self.summary = {"total": 165, "finished": 165, "with_model_calls": 165,
                        "browser_verified": 155, "states": {"succeeded": 155, "timed_out": 10}, "correct": 100}

    def test_complete_real_evaluation_can_pass_a_floor(self):
        check(self.summary, 100)

    def test_missing_browser_delivery_fails_independently_of_score(self):
        for verified in (0, 154):
            with self.assertRaisesRegex(ValueError, "final replies in Chromium"):
                check(dict(self.summary, correct=129, browser_verified=verified), 100)

    def test_incomplete_corpus_fails(self):
        with self.assertRaisesRegex(ValueError, "all 165 questions"):
            check(dict(self.summary, finished=164), 0)

    def test_full_retry_cannot_pass_the_first_pass_gate(self):
        with self.assertRaisesRegex(ValueError, "first pass"):
            check(dict(self.summary, attempt=2), 0)

    def test_missing_model_usage_fails(self):
        for calls in [0, 164]:
            with self.subTest(calls=calls), self.assertRaisesRegex(ValueError, "model admissions for all 165"):
                check(dict(self.summary, with_model_calls=calls), 0)

    def test_browser_harness_failure_fails_even_with_a_passing_score(self):
        with self.assertRaisesRegex(ValueError, "browser harness"):
            check(dict(self.summary, states={"harness_error": 1}), 100)

    def test_underperformance_and_invalid_floor_are_distinct(self):
        with self.assertRaisesRegex(ValueError, "configured minimum of 101"):
            check(self.summary, 101)
        with self.assertRaisesRegex(ValueError, "0 to 165"):
            check(self.summary, 166)

    def test_integration_coverage_distinguishes_live_and_fixture_execution(self):
        coverage = runpy.run_path(str(Path(__file__).with_name("integration-coverage.py")))["coverage"]
        env = dict(REFERENCE_E2E="success", ADVANCED_E2E="success", MODEL="success", MODEL_AVAILABLE="true",
                   CONNECTOR="success", CONNECTOR_AVAILABLE="false", LIVE_GROUP="skipped", DESKTOPS="success",
                   GITHUB_REPOSITORY="example/project", GITHUB_SHA="a"*40, GITHUB_EVENT_NAME="schedule",
                   GITHUB_RUN_ID="1", GITHUB_RUN_ATTEMPT="1", GITHUB_SERVER_URL="https://github.com")
        report = coverage(env)
        self.assertEqual(report["verdict"], "not_run")
        states = {row["id"]: row["status"] for row in report["results"]}
        self.assertEqual((states["model"], states["connector"], states["live_group"]), ("pass", "not_run", "not_run"))
        self.assertEqual(coverage(dict(env, REFERENCE_E2E="failure"))["verdict"], "fail")

    def test_dashboard_records_score_and_gate_outcome_independently(self):
        env = {
            "GITHUB_REPOSITORY": "ThinkFlowLab/hyperbot", "GITHUB_SHA": "a" * 40,
            "GITHUB_EVENT_NAME": "schedule", "GITHUB_RUN_ID": "42", "GITHUB_RUN_ATTEMPT": "1",
            "GITHUB_SERVER_URL": "https://github.com", "CREDENTIALS_OUTCOME": "success",
        }
        with TemporaryDirectory() as directory:
            root = Path(directory)
            source, output = root / "summary.json", root / "dashboard"
            source.write_text(json.dumps({**self.summary, "errors": {"private diagnostic": 1}}))
            for outcome, verdict in [("success", "pass"), ("failure", "fail")]:
                with self.subTest(outcome=outcome):
                    publish(source, output, dict(env, SCORE_OUTCOME=outcome))
                    counts = json.loads((output / "dashboard-summary.json").read_text())
                    report = json.loads((output / "daily.json").read_text())
                    self.assertEqual(counts, {"planned": 165, "executed": 165, "passed": 100,
                                              "tests": 165, "failed": 65, "skipped": 0, "flaky": 0})
                    self.assertEqual(report["verdict"], verdict)
                    self.assertNotIn("private diagnostic", json.dumps(report))

            source.unlink()
            publish(source, output, dict(env, CREDENTIALS_OUTCOME="failure", GITHUB_RUN_ATTEMPT="2"))
            self.assertEqual(json.loads((output / "dashboard-summary.json").read_text()), {"status": "not_scored"})
            report = json.loads((output / "daily.json").read_text())
            self.assertEqual(report["verdict"], "error")
            self.assertEqual(report["run"]["attempt"], 2)
            publish(source, output, dict(env, BROWSER_OUTCOME="failure"))
            report = json.loads((output / "daily.json").read_text())
            self.assertEqual(report["results"][0]["reason"], "The GAIA browser job failed before scoring")
            source.write_text(json.dumps(dict(self.summary, attempt=2)))
            publish(source, output, dict(env, SCORE_OUTCOME="success"))
            self.assertEqual(json.loads((output / "dashboard-summary.json").read_text()), {"status": "not_scored"})


if __name__ == "__main__":
    unittest.main()
