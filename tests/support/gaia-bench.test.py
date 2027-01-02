"""Check Bench history (GAIA, memory and execution) and report attribution with the patched dashboard collector."""

from datetime import datetime, timezone
from io import BytesIO
from pathlib import Path
from tempfile import TemporaryDirectory
import json
from types import SimpleNamespace
import unittest
from zipfile import ZipFile

from gsb.project import (
    collect_execution_bench,
    lane_history, latest_gates, release_validation,
    collect_gaia_bench,
    collect_longmemeval_bench,
    parse_gaia_aggregate_zip,
    parse_execution_zip,
    parse_public_zip,
    parse_long_horizon_zip,
    parse_longmemeval_zip,
    parse_memory_results_zip,
    run_details,
    slim_run,
    scenario_results,
)
from gsb.collectors import Context, collect_ci
from gsb.public_sections import test_history
from gsb.ci_lanes import lane_of
from gsb.testparse import layer_of, link_test_files, parse_coverage_file, summarize_catalog, summarize_tree


def workflow_run(run_id, *, conclusion="failure", status="completed", attempt=1, name="Hyperbot GAIA nightly"):
    return {"id": run_id, "name": name, "workflow_id": 41, "head_branch": "main",
            "head_sha": f"sha-{run_id}", "event": "schedule", "status": status, "conclusion": conclusion,
            "created_at": "2026-12-03T11:24:00Z", "run_started_at": "2026-12-03T11:25:00Z",
            "updated_at": "2026-12-03T11:35:00Z", "run_attempt": attempt,
            "html_url": f"https://github.com/Test/hyperbot/actions/runs/{run_id}"}


def zip_json(filename, payload):
    buf = BytesIO()
    with ZipFile(buf, "w") as z:
        z.writestr(filename, json.dumps(payload))
    return buf.getvalue()


def report_zip(counts):
    output = BytesIO()
    with ZipFile(output, "w") as archive:
        archive.writestr("dashboard-summary.json", json.dumps(counts))
    return output.getvalue()


def gaia_aggregate_zip():
    output = BytesIO()
    summary = {
        "total": 165, "finished": 165, "correct": 144,
        "levels": {
            "1": {"correct": 48, "finished": 53, "total": 53},
            "2": {"correct": 77, "finished": 86, "total": 86},
            "3": {"correct": 19, "finished": 26, "total": 26},
        },
        "states": {"succeeded": 164, "failed": 1},
        "errors": {"execution_failed": 1},
        "performance": {"timed": 165, "p50_ms": 32033, "p95_ms": 251799},
        "step_timing": {
            "model": {"timed": 1987, "p50_ms": 2570, "p95_ms": 9181},
            "tool": {"timed": 2062, "p50_ms": 620, "p95_ms": 8120},
        },
        "completed_tools": {"fetch_webpage": 783, "web_search": 564, "sandbox_python": 263},
        "web_read_outcomes": {"fetch_webpage": {"ok": 639, "unavailable": 298, "unclassified": 10}},
        "page_diagnostics": {
            "http_status_page_failures": 163, "timeout_page_failures": 41,
            "parse_failed_page_failures": 32, "unsupported_page_failures": 20,
        },
        "search_diagnostics": {"distinct_web_searches": 563, "empty_web_searches": 1, "unavailable_web_searches": 0},
        "sandbox_diagnostics": {"ok_sandbox_calls": 342, "nonzero_sandbox_calls": 25, "other_import_sandbox_calls": 17},
        "successful_run_unknown_agent_calls": {"model_http_429": 9, "model_api_error": 2},
        "tool_failures": {"denied": 8, "failed": 0},
        "window_diagnostics": {"peak_agent_input_tokens": 230260, "window_switches": 0, "repeated_tool_calls": 3},
        "chat_delivery": {"verified": 164, "not_reached": 1},
        "browser_verified": 164, "recordings": 165,
    }
    provenance = {
        "model": "deepseek-flash",
        "profile": "examples/gaia-validation-no-computer.mjs",
        "commit": "5856e6e0f483113bf643c5595e55cb23f0b9da0e",
        "concurrency": 4,
        "agent_core_version": "0.1.23",
        "enabled_tools": ["web_search", "fetch_webpage", "sandbox_python"],
    }
    scores_csv = (
        "task_id,level,correct,state,attachment,elapsed_ms,requests,uncached_input,cached_input,output_tokens,weighted_tokens,model_calls,usage_gap\n"
        "t1,1,True,succeeded,True,10000,4,1000,9000,500,3000.0,4,\n"
        "t2,2,False,succeeded,True,20000,2,500,4500,200,1500.5,2,\n"
        "t3,2,True,succeeded,False,15000,3,,,,,,missing\n"
    )
    with ZipFile(output, "w") as archive:
        archive.writestr("summary.json", json.dumps(summary))
        archive.writestr("provenance.json", json.dumps(provenance))
        archive.writestr("scores.csv", scores_csv)
    return output.getvalue()


class Actions:
    def __init__(self):
        self.downloaded = []

    def get(self, path, params):
        assert path == "/repos/Test/hyperbot/actions/workflows/gaia-nightly.yml/runs"
        assert params["branch"] == "main"
        return {"workflow_runs": [workflow_run(24, attempt=2), workflow_run(23, conclusion="success"),
                                  workflow_run(22), workflow_run(21, status="in_progress", conclusion=None)]}

    def paginate(self, path, key, **_):
        if key == "jobs":
            steps = [{"name": "Require authorized evaluation credentials", "conclusion": "failure"}] if "/runs/24/" in path else []
            return [{"steps": steps}]
        if path.endswith("/runs/24/artifacts"):
            return [{"id": 205, "name": "gaia-validation-results", "created_at": "2026-12-03T11:24:59Z"}]
        if path.endswith("/runs/23/artifacts"):
            return [{"id": 208, "name": "gaia-validation-results"},
                    {"id": 209, "name": "advanced-sdk-e2e-results"}]
        return [{"id": 210, "name": "gaia-validation-results"}]

    def download_artifact(self, repo, artifact_id, **_):
        self.downloaded.append(artifact_id)
        if artifact_id == 210:
            return report_zip({"status": "not_scored"})
        return report_zip({"tests": 165, "passed": 112, "failed": 53, "skipped": 0, "flaky": 0})


class GaiaBenchTest(unittest.TestCase):
    def test_daily_gaia_history_keeps_both_sample_sizes(self):
        config = SimpleNamespace(repo="Test/hyperbot", artifact_max_bytes=8000)
        for size in (33, 99, 98):
            actions = Actions()
            actions.download_artifact = lambda *a, **kw: report_zip(
                dict(tests=size, passed=size - 1, failed=1, skipped=0, flaky=0))
            run = collect_gaia_bench(actions, config, "gaia-nightly.yml", "main", [])["runs"][1]
            self.assertEqual(run["score"], None if size == 98 else
                             dict(correct=size - 1, finished=size, total=size))

    def test_scored_unscored_retry_and_in_progress_runs(self):
        actions = Actions()
        config = SimpleNamespace(repo="Test/hyperbot", artifact_max_bytes=8000)
        bench = collect_gaia_bench(actions, config, "gaia-nightly.yml", "main", [])
        retry, scored, unscored, running = bench["runs"]
        self.assertEqual((retry["attempt"], retry["score"], retry["failure_stage"]), (2, None, "credentials"))
        self.assertEqual(scored["score"], {"correct": 112, "finished": 165, "total": 165})
        self.assertEqual(scored["duration_s"], 600)
        self.assertEqual(scored["sha"], "sha-23")
        self.assertEqual(scored["commit_url"], "https://github.com/Test/hyperbot/commit/sha-23")
        self.assertIsNone(unscored["score"])
        self.assertIsNone(running["duration_s"])
        self.assertIsNone(running["score"])
        self.assertCountEqual(actions.downloaded, [208, 210])

    def test_gaia_aggregate_metrics_and_scores_csv_aggregation(self):
        parsed = parse_gaia_aggregate_zip(gaia_aggregate_zip())
        self.assertEqual(parsed["score"], {"correct": 144, "finished": 165, "total": 165})
        self.assertEqual(parsed["levels"]["1"], {"correct": 48, "finished": 53, "total": 53})
        self.assertEqual(parsed["attachments"], {"with": {"correct": 1, "total": 2}, "without": {"correct": 1, "total": 1}})
        self.assertEqual(parsed["web_read"], {"ok": 639, "unavailable": 298, "unclassified": 10})
        self.assertEqual(parsed["page_failures"]["timeout"], 41)
        self.assertEqual(parsed["sandbox"]["import_errors"], 17)
        self.assertEqual(parsed["model_errors"], {"model_http_429": 9, "model_api_error": 2})
        self.assertEqual(parsed["tokens"]["tasks_with_usage"], 2)
        self.assertEqual(parsed["tokens"]["incomplete_usage"], 1)
        self.assertEqual(parsed["tokens"]["cache_hit_rate"], 90.0)
        self.assertEqual(parsed["provenance"]["model"], "deepseek-flash")
        self.assertNotIn("task_id", json.dumps(parsed))

    def test_lane_pagination_and_release_lookup_beyond_recent_runs(self):
        class History:
            def get(self, path, params):
                if "head_sha" in params:
                    assert path.endswith("/release.yml/runs")
                    return {"workflow_runs": [workflow_run(1, name="Hyperbot release candidate", conclusion="success")]}
                if path.endswith("/ci.yml/runs"):
                    ids = range(102, 2, -1) if params["page"] == 1 else [2]
                    return {"workflow_runs": [workflow_run(i, name="Hyperbot CI") for i in ids]}
                return {"workflow_runs": []}

        now = datetime(2026, 12, 4, tzinfo=timezone.utc)
        runs, partial = lane_history(History(), "Test/hyperbot", {}, now, [])
        self.assertFalse(partial)
        self.assertEqual(len(runs), 101)
        self.assertEqual(runs[-1]["id"], 2)
        validation = release_validation(History(), "Test/hyperbot", "sha-1", {}, runs)
        self.assertEqual(validation["conclusion"], "success")
        self.assertIsNone(release_validation(History(), "Test/hyperbot", "sha-3", {}, runs))

    def test_main_skips_maintenance_and_inverted_job_timestamps(self):
        class Actions:
            def get(self, path, params=None):
                if path.endswith("/workflows"):
                    return {"workflows": []}
                assert path.endswith("/runs/1/jobs")
                return {"jobs": [{"name": "check", "started_at": "2026-12-03T11:24:30Z",
                                  "completed_at": "2026-12-03T11:24:29Z", "conclusion": "skipped"}]}

            def paginate(self, path, params, **kwargs):
                return [workflow_run(2, name="Track scheduled failures", conclusion="skipped"),
                        dict(workflow_run(1, name="Hyperbot CI", conclusion="success"), event="push")]

        cfg = SimpleNamespace(repo="Test/hyperbot", run_pages=2, job_history_runs=12)
        ci = collect_ci(Context(Actions(), cfg, datetime(2026, 12, 4, tzinfo=timezone.utc)))
        self.assertEqual(ci["latest_main"]["run"]["id"], 1)
        self.assertIsNone(ci["latest_main"]["jobs"][0]["duration_s"])

    def test_daily_gate_keeps_both_sources_and_missing_evidence(self):
        runs = []
        for i, (name, verdict) in enumerate([("GAIA nightly", "pass"), ("trusted integration", "fail")]):
            run = slim_run(workflow_run(i, name="Hyperbot " + name), {})
            run.update(sha="shared", reports_status="available",
                       gates={"verdict": verdict, "lanes": [{"lane": "daily", "verdict": verdict}]})
            runs.append(run)
        gates = latest_gates(None, None, runs, "main")
        self.assertEqual(gates["verdict"], "fail")
        self.assertEqual({lane["source"]["id"] for lane in gates["lanes"]}, {0, 1})
        del runs[1]["gates"]
        self.assertEqual(latest_gates(None, None, runs, "main")["verdict"], "unknown")

    def test_execution_history_keeps_independent_scores_and_excludes_stale_reports(self):
        class ExecutionActions:
            def get(self, path, params):
                assert path == "/repos/Test/hyperbot/actions/workflows/execution-nightly.yml/runs"
                assert params == {"branch": "main", "event": "schedule", "per_page": 12}
                return {"workflow_runs": [
                    workflow_run(4, status="in_progress", conclusion=None),
                    workflow_run(3, attempt=2),
                    workflow_run(2, conclusion="success"),
                    workflow_run(1, conclusion="success"),
                ]}

            def paginate(self, path, key, **_):
                if key == "jobs":
                    return [{"name": "L5 · repository", "conclusion": "failure"},
                            {"name": "L5 · long-horizon", "conclusion": "success"}]
                run = int(path.split("/")[-2])
                assert run != 4
                return [
                    {"name": "execution-first-pass", "id": run, "created_at": "2026-12-03T11:24:30Z"},
                    {"name": "repository-first-pass", "id": run + 10, "created_at": "2026-12-03T11:32:00Z"},
                    {"name": "repository-first-pass", "id": 99, "expired": True},
                    {"name": "unrelated", "id": 100},
                ]

            def download_artifact(self, _repo, artifact_id, **_):
                assert artifact_id in (1, 2, 11, 12, 13)
                if artifact_id == 11:
                    return b"bad zip"
                if artifact_id < 10:
                    return zip_json("execution-results.json", {
                        "version": 1, "passed": artifact_id, "total": 4,
                        "coding": {"passed": 1, "total": 2, "extra": "private"},
                        "challenges": {"passed": 0, "total": 1},
                        "base": {"passed": True, "total": 3}, "calls": 6,
                        "stretch": {"passed": 2, "total": 1}, "usageGaps": 0,
                        "cases": [{"id": "private"}],
                    })
                return zip_json("repository-results.json", {
                    "version": 1, "passed": 0, "total": 1, "hardest": 0, "inspected": 1,
                    "cases": [{"category": ">4 hours", "id": "private"}],
                })

        config = SimpleNamespace(repo="Test/hyperbot", artifact_max_bytes=8000)
        data = collect_execution_bench(ExecutionActions(), config, "execution-nightly.yml", "main")
        pending, retry, latest, earlier = data["runs"]
        self.assertNotIn("execution", pending)
        self.assertEqual(retry["track_status"], {"repository": "failure", "long_horizon": "success"})
        self.assertNotIn("execution", retry)
        self.assertEqual(retry["repository"]["score"], {"correct": 0, "total": 1})
        self.assertEqual(retry["attempt"], 2)
        self.assertEqual(latest["execution"]["score"], {"correct": 2, "total": 4})
        self.assertEqual(latest["execution"]["coding"], {"correct": 1, "total": 2})
        self.assertEqual(latest["execution"]["challenges"]["correct"], 0)
        self.assertNotIn("base", latest["execution"])
        self.assertNotIn("stretch", latest["execution"])
        self.assertEqual(latest["repository"]["hardest"], {"correct": 0, "total": 1})
        self.assertEqual(earlier["execution"]["score"]["correct"], 1)
        self.assertNotIn("repository", earlier)
        self.assertNotIn("private", json.dumps(data))

    def test_longmemeval_and_synthetic_memory_collection(self):
        lme_doc = {
            "model": "deepseek-flash", "total": 84, "correct": 74, "pass": False,
            "stats": {
                "single-session-user": {"correct": 12, "total": 12, "runErrors": 0, "judgeErrors": 0},
                "temporal-reasoning": {"correct": 10, "total": 12, "runErrors": 0, "judgeErrors": 1},
                "abstain": {"correct": 9, "total": 12, "runErrors": 0, "judgeErrors": 0},
            },
            "runFailures": {}, "judgeFailures": {"http_429": 1}, "deadlines": {},
        }
        synth_doc = {
            "model": "deepseek-flash", "complete": True, "total": 200, "passed": 200,
            "stats": {"sessions": {"passed": 20, "total": 20}, "chinese": {"passed": 20, "total": 20}},
            "failures": [], "recallMisses": {},
        }

        class LmeActions:
            def get(self, path, params):
                assert path == "/repos/Test/hyperbot/actions/workflows/integration.yml/runs"
                assert params["event"] == "schedule"
                return {"workflow_runs": [
                    workflow_run(51, name="Hyperbot trusted integration"),
                    workflow_run(50, status="in_progress", conclusion=None, name="Hyperbot trusted integration"),
                ]}

            def paginate(self, path, key, **_):
                if path.endswith("/runs/51/artifacts"):
                    return [
                        {"id": 301, "name": "long-memory", "size_in_bytes": 400},
                        {"id": 302, "name": "memory-results", "size_in_bytes": 380},
                        {"id": 303, "name": "chat-e2e-results", "size_in_bytes": 5000},
                    ]
                return []

            def download_artifact(self, _repo, artifact_id, **_):
                if artifact_id == 301:
                    return zip_json("long-memory.json", lme_doc)
                if artifact_id == 302:
                    return zip_json("memory-results.json", synth_doc)
                raise AssertionError(f"unexpected download {artifact_id}")

        config = SimpleNamespace(repo="Test/hyperbot", artifact_max_bytes=8000)
        res = collect_longmemeval_bench(LmeActions(), config, "integration.yml", "main")
        scored, running = res["runs"]
        self.assertEqual(scored["score"], {"correct": 74, "total": 84})
        self.assertFalse(scored["pass"])
        self.assertEqual(scored["judge_failures"], {"http_429": 1})
        self.assertEqual(scored["categories"]["temporal-reasoning"]["judge_errors"], 1)
        self.assertEqual(scored["synthetic_memory"]["passed"], 200)
        self.assertEqual(scored["synthetic_memory"]["categories"]["chinese"], {"passed": 20, "total": 20})
        self.assertIsNone(running["score"])

    def test_advanced_product_and_desktop_e2e_keep_nightly_counts_and_elapsed_time(self):
        names = {221: "advanced-product-e2e", 222: "advanced-desktop-e2e"}

        class IntegrationActions:
            def paginate(self, _path, key, **_):
                return [{"id": number, "name": name + "-results"} for number, name in names.items()] if key == "artifacts" else []

            def download_artifact(self, _repo, artifact_id, **_):
                name = names[artifact_id]
                output = BytesIO()
                with ZipFile(output, "w") as archive:
                    archive.writestr(name + "-results.xml",
                        '<testsuites><testsuite><testcase name="HX-41"/>'
                        '<testcase name="HX-42"><failure/></testcase></testsuite></testsuites>')
                    archive.writestr(name + "-timing.json", json.dumps({"duration_ms": artifact_id * 8}))
                return output.getvalue()

        config = SimpleNamespace(repo="Test/hyperbot", artifact_max_bytes=8000)
        raw = {**workflow_run(25), "name": "Hyperbot trusted integration"}
        history = test_history([run_details(IntegrationActions(), config, slim_run(raw, {}))])
        self.assertEqual(len(history), 2)
        for row, (number, name) in zip(history, names.items()):
            self.assertEqual((row["artifact"], row["layer"], row["event"], row["duration_ms"]),
                             (name + "-results", "e2e", "schedule", number * 8))
            self.assertEqual(row["counts"], {"tests": 2, "passed": 1, "failed": 1, "skipped": 0, "flaky": 0})


class PackageEvidenceTests(unittest.TestCase):
    def test_shared_imports_are_unique_per_package_and_helpers_are_not_tests(self):
        paths = ["packages/core/src/index.ts", "packages/sdk/src/index.ts", "apps/server/src/main.ts"]
        with TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "tests").mkdir()
            (root / "tests/both.test.mjs").write_text(
                'import { Client } from "../packages/sdk/dist/index.js";\n'
                'import { run } from "@hyperbot/core";\nawait import("../packages/sdk/dist/client.js");')
            (root / "tests/helper.mjs").write_text('import "../apps/server/dist/main.js";')
            tree = summarize_tree(paths + ["tests/both.test.mjs", "tests/helper.mjs"])
            link_test_files(tree, tmp)
            rows = {row["package"]: row for row in tree["inventory"]}
            self.assertEqual(rows["packages/sdk"]["linked_tests"], ["tests/both.test.mjs"])
            self.assertTrue(rows["packages/core"]["tested"])
            self.assertEqual(rows["apps/server"]["linked_tests"], [])
            self.assertEqual(tree["total"], 2)

    def test_repository_evidence(self):
        root = Path(__file__).resolve().parents[2]
        paths = ["tests/unit/channel-telegram.test.mjs", "tests/support/desktop-proxy.test.py",
                 "packages/channel-telegram/src/index.ts", "apps/computer-image/desktop_proxy.py"]
        tree = summarize_tree(paths)
        link_test_files(tree, root)
        self.assertEqual([row["linked_tests"] for row in tree["inventory"]], [[paths[1]], [paths[0]]])

    def test_lcov_weights_files_and_distinguishes_zero_from_unknown(self):
        report = parse_coverage_file("lcov.info", (
            b"SF:/runner/packages/sdk/dist/a.js\nLF:9\nLH:9\nBRF:4\nBRH:3\nend_of_record\n"
            b"SF:packages/sdk/dist/b.js\nLF:1\nLH:0\nBRF:1\nBRH:0\nend_of_record\n"
            b"SF:C:\\src\\packages\\core\\dist\\index.js\nLF:2\nLH:0\nend_of_record\n"))
        self.assertEqual(report["lines_pct"], 75)
        groups = report["by_package"]
        self.assertEqual(groups["packages/sdk"]["lines_pct"], 90)
        self.assertEqual(groups["packages/sdk"]["branches_pct"], 60)
        self.assertEqual(groups["packages/core"]["lines_pct"], 0)
        self.assertIsNone(groups["packages/core"]["branches_pct"])

    def test_scenario_reports_ignore_parents_and_private_diagnostics(self):
        buf = BytesIO()
        with ZipFile(buf, "w") as z:
            z.writestr("gaia-100-results.xml", '<testsuites><testsuite name="parent">'
                       '<testcase name="HB-094 Review"><failure>private</failure></testcase>'
                       '<testcase name="HX-61 Exception"><skipped/></testcase></testsuite></testsuites>')
        self.assertEqual(scenario_results(buf.getvalue()), [
            {"id": "HB-094", "title": "Review", "status": "failed"},
            {"id": "HX-61", "title": "Exception", "status": "skipped"}])
        self.assertEqual(scenario_results(b"broken"), [])


    def test_catalog_taxonomy_and_tier_classification(self):
        catalog_path = Path("tests/support/test-catalog.json")
        catalog = json.loads(catalog_path.read_text(encoding="utf-8"))
        summary = summarize_catalog(catalog)
        self.assertIsNotNone(summary)
        self.assertEqual(summary["total"], len(catalog["entries"]))
        self.assertEqual(sum(summary["by_type"].values()), summary["total"])
        for t in ("UT", "ST", "E2E-server", "E2E-client", "DFX"):
            self.assertIn(t, summary["by_type"])
        for tier in ("L0", "L1", "L2", "L3", "L4", "L5"):
            self.assertGreater(summary["by_tier"][tier], 0, tier)
        # Future physical layout directories map directly to UT/ST/E2E/DFX layers.
        self.assertEqual(layer_of("tests/unit/access.test.mjs"), "unit")
        self.assertEqual(layer_of("tests/st/personal-server.test.mjs"), "st")
        self.assertEqual(layer_of("tests/e2e/bot-basics.test.mjs"), "e2e")
        self.assertEqual(layer_of("tests/dfx/headless-baseline.test.mjs"), "dfx")
        self.assertEqual(layer_of("tests/performance/headless-baseline.test.mjs"), "dfx")
        # Merge queue runs classify into merge_queue separately from PR fast checks.
        rules = json.loads(Path("dashboard/board-config.json").read_text(encoding="utf-8"))["workflows"]
        self.assertEqual(lane_of({"name": "Hyperbot CI", "event": "merge_group"}, rules), "merge_queue")
        self.assertEqual(lane_of({"name": "Hyperbot CI", "event": "pull_request"}, rules), "pr")
        self.assertEqual(lane_of({"name": "Hyperbot CI", "event": "push", "branch": "main"}, rules), "main")
        self.assertEqual(lane_of({"name": "Hyperbot GAIA nightly", "event": "schedule"}, rules), "daily")
        self.assertEqual(lane_of({"name": "Hyperbot release candidate", "event": "workflow_dispatch"}, rules), "release")


    def test_verified_subset_is_separate_from_legacy_repository_scores(self):
        rows = [dict(id=str(i), outcome="pass" if i < 8 else "regression_failed") for i in range(20)]
        report = dict(version=1, mode="sample", benchmark="SWE-bench Verified", subset="django",
                      total=20, passed=8, graded=20, pool=24, cases=rows)
        def parse():
            return parse_execution_zip(zip_json("swebench-results.json", report), "swebench")
        self.assertEqual(parse()["score"], {"correct": 8, "total": 20})
        self.assertEqual(parse()["graded"], 20)
        self.assertNotIn("timed", parse())
        rows[0].update(progress=False, longestSilenceMs=220, longestVisibleGapMs=90)
        rows[1].update(progress=True, longestSilenceMs=70, longestVisibleGapMs=60)
        data = parse()
        self.assertEqual((data["timed"], data["progress"]), (2, 1))
        self.assertEqual((data["max_silence_ms"], data["max_visible_gap_ms"]), (220, 90))
        rows[1]["longestVisibleGapMs"] = "private"
        self.assertNotIn("max_visible_gap_ms", parse())
        self.assertNotIn("cases", parse())
        report["mode"] = "weekly"
        self.assertIsNone(parse())
        report["mode"] = "sample"
        rows[-1]["id"] = rows[0]["id"]
        self.assertIsNone(parse())

    def test_assistantbench_preserves_partial_credit_and_excludes_search_outages(self):
        report = dict(version=1, track="assistantbench", mode="sample", selected=4, pool=33, fixed=1,
                      cases=[dict(index=0, status="passed", score=1), dict(index=1, status="miss", score=0.4),
                             dict(index=2, status="provider"), dict(index=3, status="provider")])
        report["cases"][0].update(searchCalls=4, withSources=2, failedSearches=1, pagesRead=3)
        metrics = parse_public_zip(zip_json("assistantbench-results.json", report))["assistantbench"]
        self.assertEqual(metrics["search_stats"]["withSources"], 2)
        self.assertEqual(metrics["mean"], 0.7)
        self.assertEqual(metrics["score"], {"correct": 1, "total": 4})
        self.assertEqual(metrics["provider"], 2)
        report["cases"][0].update(pagesUnavailable=18, pagesRead=0)
        self.assertTrue(parse_public_zip(zip_json("assistantbench-results.json", report))["assistantbench"]["withheld"])
        report["cases"][1].update(searchCalls=0, withSources=0, failedSearches=0, pagesRead=1)
        self.assertFalse(parse_public_zip(zip_json("assistantbench-results.json", report))["assistantbench"]["withheld"])
        report["cases"][-1] = dict(index=3, status="environment", reason="grader_type_error")
        metrics = parse_public_zip(zip_json("assistantbench-results.json", report))["assistantbench"]
        self.assertTrue(metrics["withheld"])
        self.assertIsNone(metrics["mean"])
        self.assertEqual(metrics["environment"], 1)
        report["cases"][-1] = dict(index=3, status="provider")
        report["cases"][-1]["searchUnavailable"] = True
        for _ in range(2):
            metrics = parse_public_zip(zip_json("assistantbench-results.json", report))["assistantbench"]
            self.assertTrue(metrics["withheld"])
            for key in ("mean", "score", "fixed"):
                self.assertIsNone(metrics[key])
            report["cases"].pop()

    def test_manual_runs_are_separate_and_use_latest_attempt_artifacts(self):
        from gsb.github import GitHubError
        from gsb.project import collect_manual_bench

        class Dispatch(Actions):
            def get(self, path, params):
                if params["event"] == "schedule":
                    return super().get(path, params)
                assert params == {"branch": "main", "event": "workflow_dispatch", "per_page": 1}
                file = path.split("/")[-2]
                if file == "deepseek.yml":
                    raise GitHubError("unavailable")
                run = {"gaia-nightly.yml": 23, "execution-nightly.yml": 24}[file]
                current = workflow_run(run, attempt=2 if run == 24 else 1) | {"event": "workflow_dispatch"}
                return {"workflow_runs": [workflow_run(1), current | {"head_branch": "other"}, current]}

            def paginate(self, path, key, **kwargs):
                if path.endswith("/runs/24/artifacts"):
                    return [dict(id=101, name="public-first-pass", created_at="2026-12-03T11:24:59Z"),
                            dict(id=102, name="public-first-pass", created_at="2026-12-03T11:35:00Z")]
                return super().paginate(path, key, **kwargs)

            def download_artifact(self, repo, artifact_id, **kwargs):
                if artifact_id == 102:
                    return zip_json("atlas-results.json", dict(version=1, track="atlas", selected=20,
                                    mode="sample", pool=20, fixed=1, cases=[dict(index=1, status="miss")]))
                return super().download_artifact(repo, artifact_id, **kwargs)

        config = SimpleNamespace(repo="Test/hyperbot", artifact_max_bytes=8000)
        actions = Dispatch()
        manual = collect_manual_bench(actions, config, "main", "gaia-nightly.yml", "execution-nightly.yml")
        self.assertEqual(len(manual["runs"]), 1)
        self.assertEqual(manual["runs"][0]["event"], "workflow_dispatch")
        self.assertEqual(manual["longmemeval"], {"unavailable": True, "runs": []})
        run, = manual["execution"]["runs"]
        self.assertEqual((run["attempt"], run["atlas"]["recorded"]), (2, 1))
        self.assertEqual(actions.downloaded, [208])
        history = collect_gaia_bench(actions, config, "gaia-nightly.yml", "main", [])
        self.assertEqual({row["event"] for row in history["runs"]}, {"schedule"})

    def test_manual_completed_job_is_visible_while_other_shards_queue(self):
        class Queue:
            attempt = 1

            def get(self, path, params):
                run = workflow_run(7, status="queued", conclusion=None, attempt=self.attempt)
                return {"workflow_runs": [run | {"event": params["event"]}]}

            def paginate(self, path, key, **kwargs):
                if key == "jobs":
                    return [{"name": "L5 · execution", "conclusion": "success"}]
                return [{"id": 123, "name": "execution-first-pass"}]

            def download_artifact(self, repo, artifact_id, **kwargs):
                return zip_json("execution-results.json", dict(version=1, mode="sample", passed=3, total=4))

        actions = Queue()
        config = SimpleNamespace(repo="Test/hyperbot", artifact_max_bytes=8000)

        def result(event):
            return collect_execution_bench(actions, config, "execution-nightly.yml", "main", event=event)["runs"][0]

        self.assertNotIn("execution", result("schedule"))
        self.assertEqual(result("workflow_dispatch")["execution"]["score"], {"correct": 3, "total": 4})
        actions.attempt = 2
        self.assertNotIn("execution", result("workflow_dispatch"))

    def test_checkins_and_milestones_use_distinct_clocks(self):
        rows = [dict(index=0, status="passed", progress=True, firstProgressMs=72, longestSilenceMs=75,
                     firstVisibleMs=20, longestVisibleGapMs=60),
                dict(index=1, status="miss", longestSilenceMs=200, longestVisibleGapMs=150, firstVisibleMs=50),
                dict(index=2, status="provider", longestSilenceMs=300, longestVisibleGapMs=300),
                dict(index=3, status="passed")]
        doc = dict(version=1, track="appworld", selected=4, pool=168, fixed=0, cases=rows)
        doc["mode"] = "sample"
        data = parse_public_zip(zip_json("appworld-results.json", doc))["appworld"]
        self.assertEqual((data["timed_updates"], data["first_ms"], data["max_silence_ms"]), (1, 72, 300))
        self.assertEqual((data["visible_timed"], data["visible_updates"], data["first_visible_ms"],
                          data["max_visible_gap_ms"]), (3, 2, 35, 300))
        for bad in (True, 61, -1, "10"):
            rows[0]["firstVisibleMs"] = bad
            self.assertIsNone(parse_public_zip(zip_json("appworld-results.json", doc)))

    def test_small_daily_banks_can_cover_the_pool_without_changing_cadence(self):
        for track in ("terminal", "atlas"):
            rows = [dict(index=i, status="passed") for i in range(20)]
            doc = dict(version=1, track=track, selected=20, pool=20, fixed=1, cases=rows)
            for mode in ("sample", "weekly"):
                with self.subTest(track=track, mode=mode):
                    doc["mode"] = mode
                    parsed = parse_public_zip(zip_json(track + "-results.json", doc))
                    self.assertIsNotNone(parsed)
                    self.assertEqual(parsed[track]["mode"], mode)
                    self.assertEqual(parsed[track]["graded"], 20)
            doc["pool"] = 21
            self.assertIsNone(parse_public_zip(zip_json(track + "-results.json", doc)))

    def test_public_timing_excludes_missing_telemetry_and_counts_silent_tasks(self):
        rows = [dict(index=0, status="passed", rounds=1, progress=True, firstProgressMs=10, longestSilenceMs=20),
                dict(index=1, status="miss", rounds=2, progress=True, firstProgressMs=40, longestSilenceMs=40),
                dict(index=2, status="blocked", progress=False, longestSilenceMs=80),
                dict(index=3, status="provider")]
        report = dict(version=1, track="tau2", mode="sample", selected=4, pool=40, fixed=0, cases=rows)

        def parse():
            return parse_public_zip(zip_json("tau2-results.json", report))

        data = parse()["tau2"]
        self.assertEqual([data[k] for k in ("timed", "timed_updates", "first_ms", "max_silence_ms")], [3, 2, 25, 80])
        self.assertEqual([data["continued_passes"], data["continued"]], [1, 2])
        for value in (-1, 21, True, "10", None):
            rows[0]["firstProgressMs"] = value
            self.assertIsNone(parse())

    def test_public_banks_separate_incomplete_runs_from_graded_failures(self):
        report = dict(version=1, track="locomo", mode="sample", selected=5, pool=1986, fixed=1,
                      cases=[dict(index=0, status="passed", score=1, progress=True, rounds=1),
                             dict(index=2, status="miss", score=0.5, answer="private"),
                             dict(index=4, status="blocked"), dict(index=8, status="provider")])
        def parse():
            return parse_public_zip(zip_json("locomo-results.json", report))
        result = parse()["locomo"]
        self.assertEqual(result["score"], {"correct": 1, "total": 5})
        self.assertEqual([result[k] for k in ("graded", "recorded", "progress", "continued")], [2, 4, 1, 1])
        self.assertEqual(result["mean"], 0.75)
        self.assertNotIn("private", json.dumps(result))
        report["mode"] = "weekly"
        self.assertIsNone(parse())
        report["selected"] = 1986
        self.assertEqual(parse()["locomo"]["mode"], "weekly")
        report["cases"].append(report["cases"][0])
        self.assertIsNone(parse())
        self.assertIsNone(parse_public_zip(b"invalid"))

    def test_long_horizon_parser_extracts_tracks_arms_and_quality(self):
        report = {
            "version": 1,
            "model": "deepseek-flash",
            "overall": {"passed": 16, "total": 30, "continuationRounds": 36, "modelCalls": 300,
                        "zeroDuplicateWriteRate": 1, "progressCoverage": 0.9, "avgProgressQuality": 0.8},
            "tracks": {
                "tau2": {"passed": 6, "total": 10},
                "appworld": {"passed": 5, "total": 10},
                "terminal": {"passed": 5, "total": 10},
            },
            "arms": {
                "continuation-off": {"passed": 4, "total": 15, "continuationRounds": 0, "modelCalls": 110,
                                     "zeroDuplicateWriteRate": 1, "progressCoverage": 0.8, "avgProgressQuality": 0.72},
                "continuation-on": {"passed": 12, "total": 15, "continuationRounds": 36, "modelCalls": 190,
                                    "zeroDuplicateWriteRate": 1, "progressCoverage": 1, "avgProgressQuality": 0.88},
            },
            "armComparison": {"passedDelta": 8, "continuationRoundsAdded": 36},
            "cases": [
                {"id": "private-tau2-1", "track": "tau2", "arm": "continuation-on", "passed": True, "duplicateWrites": 0, "error": "private-err"},
                {"id": "private-tau2-2", "track": "tau2", "arm": "continuation-on", "passed": True, "duplicateWrites": 0},
                {"id": "private-tau2-3", "track": "tau2", "arm": "continuation-on", "passed": False, "duplicateWrites": 0},
                {"id": "private-tau2-4", "track": "tau2", "arm": "continuation-on", "passed": True, "duplicateWrites": 0},
                {"id": "private-tau2-5", "track": "tau2", "arm": "continuation-on", "passed": True, "duplicateWrites": 0},
                {"id": "private-app-1", "track": "appworld", "arm": "continuation-on", "passed": True, "duplicateWrites": 0},
                {"id": "private-app-2", "track": "appworld", "arm": "continuation-on", "passed": True, "duplicateWrites": 0},
                {"id": "private-app-3", "track": "appworld", "arm": "continuation-on", "passed": True, "duplicateWrites": 0},
                {"id": "private-app-4", "track": "appworld", "arm": "continuation-on", "passed": False, "duplicateWrites": 0},
                {"id": "private-app-5", "track": "appworld", "arm": "continuation-on", "passed": True, "duplicateWrites": 0},
                {"id": "private-term-1", "track": "terminal", "arm": "continuation-on", "passed": True, "duplicateWrites": 0},
                {"id": "private-term-2", "track": "terminal", "arm": "continuation-on", "passed": True, "duplicateWrites": 0},
                {"id": "private-term-3", "track": "terminal", "arm": "continuation-on", "passed": True, "duplicateWrites": 0},
                {"id": "private-term-4", "track": "terminal", "arm": "continuation-on", "passed": True, "duplicateWrites": 0},
                {"id": "private-term-5", "track": "terminal", "arm": "continuation-on", "passed": False, "duplicateWrites": 0},
                {"id": "private-off-1", "track": "tau2", "arm": "continuation-off", "passed": False, "duplicateWrites": 1},
            ],
        }
        parsed = parse_long_horizon_zip(zip_json("long-horizon-results.json", report))
        self.assertEqual(parsed["score"], {"correct": 12, "total": 15})
        self.assertEqual(parsed["continuation_on"], {"correct": 12, "total": 15})
        self.assertEqual(parsed["continuation_off"], {"correct": 4, "total": 15})
        self.assertEqual(parsed["passed_delta"], 8)
        self.assertEqual(parsed["rounds_added"], 36)
        self.assertEqual(parsed["tau2"], {"correct": 4, "total": 5})
        self.assertEqual(parsed["appworld"], {"correct": 4, "total": 5})
        self.assertEqual(parsed["terminal"], {"correct": 4, "total": 5})
        self.assertEqual(parsed["avg_rounds"], 2.4)
        self.assertEqual(parsed["duplicate_writes"], 0)
        self.assertEqual(parsed["zero_dup_rate"], 1.0)
        self.assertEqual(parsed["progress_coverage"], 1.0)
        self.assertEqual(parsed["progress_quality"], 0.88)
        self.assertEqual(parsed["calls"], 190)
        self.assertEqual(parsed["model"], "deepseek-flash")
        self.assertNotIn("private", json.dumps(parsed))

        # Single-arm / compact report without cases falls back cleanly to top-level tracks.
        compact = {
            "version": 1,
            "overall": {"passed": 3, "total": 3, "continuationRounds": 9, "modelCalls": 53,
                        "zeroDuplicateWriteRate": 1, "progressCoverage": 1, "avgProgressQuality": 0.9},
            "tracks": {
                "tau2": {"passed": 1, "total": 1},
                "appworld": {"passed": 1, "total": 1},
                "terminal": {"passed": 1, "total": 1},
            },
        }
        compact_parsed = parse_long_horizon_zip(zip_json("long-horizon-results.json", compact))
        self.assertEqual(compact_parsed["score"], {"correct": 3, "total": 3})
        self.assertEqual(compact_parsed["tau2"], {"correct": 1, "total": 1})
        self.assertEqual(compact_parsed["avg_rounds"], 3.0)
        self.assertNotIn("continuation_off", compact_parsed)

        # Invalid payloads return None.
        self.assertIsNone(parse_long_horizon_zip(b"not a zip"))
        self.assertIsNone(parse_long_horizon_zip(zip_json("long-horizon-results.json", {"version": 2, "overall": {"passed": 1, "total": 1}})))

    def test_group_chat_public_tracks(self):
        ambient = dict(version=1, benchmark="ambient", mode="sample", passed=26, total=30, turns=100,
                       counts=dict(tp=4, tn=90, fp=5, fn=1), private="hidden")
        totals = {"Finance": 214, "Technology": 213, "Healthcare": 130, "Manufacturing": 158}
        domains = {k: dict(passed=6, total=v) for k, v in totals.items()}
        memory = dict(version=1, benchmark="groupmem", mode="weekly", passed=24, total=715, domains=domains)

        class Actions:
            def get(self, path, params):
                return {"workflow_runs": [workflow_run(i, conclusion="success", name="Hyperbot execution nightly")
                                          for i in (10, 9)]}

            def paginate(self, path, key, **_):
                if key == "jobs":
                    return [{"name": "L5 · ambient", "conclusion": "failure"},
                            {"name": "L5 · groupmem", "conclusion": "success"}]
                if path.endswith("/runs/9/artifacts"):
                    return [{"name": name + "-first-pass", "id": i, "created_at": "2026-12-03T11:32:00Z"}
                            for i, name in enumerate(("ambient", "groupmem"), 511)]
                return []

            def download_artifact(self, _repo, artifact_id, **_):
                doc = ambient if artifact_id == 511 else memory
                return zip_json(doc["benchmark"] + "-results.json", doc)

        config = SimpleNamespace(repo="Test/hyperbot", artifact_max_bytes=16000)
        latest, prior = collect_execution_bench(Actions(), config, "execution-nightly.yml", "main")["runs"]
        self.assertNotIn("ambient", latest)
        self.assertEqual(latest["track_status"], {"ambient": "failure", "groupmem": "success"})
        self.assertNotIn("private", prior["ambient"])
        self.assertAlmostEqual(prior["ambient"]["macro_f1"], 4/14 + 90/186)
        self.assertAlmostEqual(prior["ambient"]["fir"], 5/95)
        self.assertAlmostEqual(prior["ambient"]["mir"], 1/5)
        self.assertEqual(prior["groupmem"]["Finance"], dict(correct=6, total=214))

        def parse(doc, **changes):
            track = doc["benchmark"]
            return parse_execution_zip(zip_json(track + "-results.json", {**doc, **changes}), track)

        for changes in [dict(passed=30), dict(version=2), dict(mode="weekly"), dict(turns=99)]:
            self.assertIsNone(parse(ambient, **changes))
        full = dict(tp=429, tn=15793, fp=0, fn=0)
        self.assertEqual(parse(ambient, mode="weekly", total=1212, passed=1212, turns=16222,
                               counts=full)["score"], dict(correct=1212, total=1212))
        self.assertIsNone(parse(memory, total=48))
        self.assertIsNone(parse(memory, passed=25))
        self.assertIsNone(parse(memory, domains={}))
        zero = {k: dict(passed=0, total=7 + i % 2) for i, k in enumerate(domains)}
        self.assertEqual(parse(memory, mode="sample", total=30, passed=0, domains=zero)["score"],
                         dict(correct=0, total=30))
        zero["Finance"]["total"] = 8
        self.assertIsNone(parse(memory, mode="sample", total=30, passed=0, domains=zero))

    def test_execution_bench_collects_long_horizon_and_handles_empty_runs(self):
        lh_payload = {
            "version": 1,
            "model": "deepseek-flash",
            "arms": {
                "continuation-on": {"passed": 3, "total": 3, "continuationRounds": 10, "modelCalls": 53,
                                    "zeroDuplicateWriteRate": 1, "progressCoverage": 1, "avgProgressQuality": 0.9},
                "continuation-off": {"passed": 0, "total": 3, "continuationRounds": 0, "modelCalls": 24,
                                     "zeroDuplicateWriteRate": 1, "progressCoverage": 0.67, "avgProgressQuality": 0.5},
            },
            "armComparison": {"passedDelta": 3, "continuationRoundsAdded": 10},
            "cases": [
                {"id": "tau2-1", "track": "tau2", "arm": "continuation-on", "passed": True, "duplicateWrites": 0},
                {"id": "app-1", "track": "appworld", "arm": "continuation-on", "passed": True, "duplicateWrites": 0},
                {"id": "term-1", "track": "terminal", "arm": "continuation-on", "passed": True, "duplicateWrites": 0},
            ],
        }

        class LongHorizonActions:
            def get(self, path, params):
                assert path == "/repos/Test/hyperbot/actions/workflows/execution-nightly.yml/runs"
                return {"workflow_runs": [
                    workflow_run(10, conclusion="success", name="Hyperbot execution nightly"),
                    workflow_run(9, conclusion="success", name="Hyperbot execution nightly"),
                ]}

            def paginate(self, path, key, **_):
                if path.endswith("/runs/10/artifacts"):
                    return [{"name": "long-horizon-first-pass", "id": 510, "created_at": "2026-12-03T11:32:00Z"}]
                return []

            def download_artifact(self, _repo, artifact_id, **_):
                assert artifact_id == 510
                return zip_json("long-horizon-results.json", lh_payload)

        config = SimpleNamespace(repo="Test/hyperbot", artifact_max_bytes=16000)
        data = collect_execution_bench(LongHorizonActions(), config, "execution-nightly.yml", "main")
        with_lh, without_lh = data["runs"]
        self.assertEqual(with_lh["long_horizon"]["score"], {"correct": 3, "total": 3})
        self.assertEqual(with_lh["long_horizon"]["continuation_off"], {"correct": 0, "total": 3})
        self.assertEqual(with_lh["long_horizon"]["tau2"], {"correct": 1, "total": 1})
        self.assertEqual(with_lh["long_horizon"]["appworld"], {"correct": 1, "total": 1})
        self.assertEqual(with_lh["long_horizon"]["terminal"], {"correct": 1, "total": 1})
        self.assertEqual(with_lh["long_horizon"]["duplicate_writes"], 0)
        self.assertNotIn("long_horizon", without_lh)

        # Graceful empty state when no scheduled runs exist yet.
        class EmptyActions:
            def get(self, _path, _params):
                return {"workflow_runs": []}
        empty_data = collect_execution_bench(EmptyActions(), config, "execution-nightly.yml", "main")
        self.assertEqual(empty_data["runs"], [])

if __name__ == "__main__":
    unittest.main()
