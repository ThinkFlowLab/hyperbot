"""Verify first-pass and retry exports without calling a model or loading GAIA."""

from contextlib import redirect_stdout
import csv
import io
import json
from pathlib import Path
import runpy
import subprocess
import sys
from tempfile import TemporaryDirectory
import unittest
from uuid import UUID


class OfficialGaiaScoringTest(unittest.TestCase):
    def test_daily_rotation_preserves_levels_and_controls(self):
        module = runpy.run_path(str(Path(__file__).with_name("gaia-official.py")))
        pool = [dict(id=str(n), level=level) for level, size in module["LEVEL_COUNTS"].items()
                for n in range(size)]
        panels = [{(q["level"], q["id"]) for q in module["daily_questions"](pool, d)} for d in range(10)]
        self.assertTrue(all(len(p) == 99 for p in panels))
        self.assertEqual(len(set.intersection(*panels)), 10)
        self.assertEqual(len(set.union(*panels)), 165)

    def test_recovery_fields_reject_private_or_inconsistent_labels(self):
        module = runpy.run_path(str(Path(__file__).with_name("gaia-official.py")))
        fields = module["recovery_fields"]
        result = dict(state="failed", lastAgentEvent="tool.intent private", failureStage="private", error="private", timings=[dict(kind="private")],
                      evidence=dict(lastSandboxOutcome="private", unfollowedAttachmentOffsets=True))
        self.assertTrue(all(v is None for v in fields(result, {}, 1).values()))
        data = {f"{key}_sandbox_calls": 0 for key in module["SANDBOX_OUTCOMES"]}
        data["ok_sandbox_calls"] = 1
        result.update(error="execution_failed", answer="**private**")
        result["evidence"].update(lastSandboxOutcome="ok", unfollowedAttachmentOffsets=2)
        row = fields(result, data, 1)
        self.assertEqual(row["answer_shape"], "markdown_like")
        self.assertEqual(row["failure_code"], "execution_failed")
        self.assertIsNone(row["unfollowed_attachment_offsets"])
        self.assertEqual(row["sandbox_recovery"], "all_ok")
        self.assertNotIn("private", json.dumps(row))
        result["evidence"]["lastSandboxOutcome"] = "nonzero"
        self.assertIsNone(fields(result, data, 1)["sandbox_recovery"])
        data["nonzero_sandbox_calls"] = 1
        self.assertEqual(fields(result, data, 1)["sandbox_recovery"], "ended_in_error")
        data["unknown_sandbox_calls"] = 1
        self.assertEqual(fields(result, data, 1)["sandbox_recovery"], "unknown")

    def test_last_call_only_preserves_bounded_outcomes(self):
        category = runpy.run_path(str(Path(__file__).with_name("gaia-official.py")))["LAST_CALL"]
        for reason in ("output_truncated", "model_context_overflow", "model_api_error", "model_provider_524"):
            self.assertTrue(category.fullmatch(reason))
            self.assertFalse(category.fullmatch(reason + " private"))

    def test_window_counts_do_not_infer_peaks_or_export_untrusted_receipts(self):
        counts = runpy.run_path(str(Path(__file__).with_name("gaia-official.py")))["window_counts"]
        entry = dict(agentRequests=2, measuredRequests=1, peakInputTokens=900, windowSwitches=1, repeatedToolCalls=0)
        self.assertEqual(counts(dict(windowEvidence=entry)), dict(peak_agent_input_tokens=None, window_switches=1,
                                                                 repeated_tool_calls=0))
        for bad in (None, {}, dict(entry, measuredRequests=3), dict(entry, windowSwitches=True),
                    dict(entry, repeatedToolCalls="private")):
            self.assertTrue(all(v is None for v in counts(dict(windowEvidence=bad)).values()))

    def test_partial_usage_distinguishes_missing_receipts_from_missing_cache_counts(self):
        module = runpy.run_path(str(Path(__file__).with_name("gaia-official.py")))
        usage = dict(calls=13, measuredCalls=13, unknownCalls=0, unreportedCalls=0, deniedCalls=2,
                     inputTokens=40, cachedInputTokens=0, outputTokens=3)
        for changes, gap in [
            ({}, ""), (dict(cachedInputTokens=None), "missing_cache"),
            (dict(measuredCalls=12, unknownCalls=1, cachedInputTokens=None), "unknown"),
            (dict(measuredCalls=12, unreportedCalls=1), "unreported"),
            (dict(measuredCalls=11, unreportedCalls=1, unknownCalls=1), "mixed"),
            (dict(measuredCalls=12, unknownCalls=True), "inconsistent"),
            (dict(measuredCalls=12, unknownCalls=2), "inconsistent"),
            (dict(measuredCalls=14), "inconsistent"), (dict(cachedInputTokens=41), "inconsistent"),
            (dict(outputTokens=None), "inconsistent"),
        ]:
            with self.subTest(gap=gap, changes=changes):
                report = {**usage, **changes}
                cost = module["token_cost"](report)
                self.assertEqual(module["usage_gap"](report, cost), gap)
                self.assertEqual(cost["weighted_tokens"] is None, bool(gap))
        for report, gap in [({}, "missing_report"), (dict(calls=1, measuredCalls=0), "unclassified")]:
            self.assertEqual(module["usage_gap"](report, module["token_cost"](report)), gap)

    def test_evidence_checks_counts_and_reports_behavior_without_judging_the_answer(self):
        fields = runpy.run_path(str(Path(__file__).with_name("gaia-official.py")))["evidence_fields"]
        result = dict(state="succeeded", tools=[], windowEvidence=dict(agentRequests=1))
        self.assertEqual(fields(result, 0)["research_path"], "direct")
        self.assertIsNone(fields(result, 0)["input_documents"])
        result.update(inputCoverage=dict(documents=2, gaps=3, truncated=0),
                      batchErrors=dict(tool_arguments_invalid=1, tool_arguments_shape=1, tool_call_id=0, tool_batch_limit=0))
        self.assertIsNone(fields(result, 3)["input_gaps"])
        self.assertIsNone(fields(result, 3)["tool_arguments_invalid"])
        result["windowEvidence"]["agentRequests"] = 2
        self.assertEqual(fields(result, 3)["research_path"], "multiple_calls_no_tools")
        result["inputCoverage"]["gaps"] = True
        self.assertIsNone(fields(result, 3)["input_gaps"])
        result["tools"].append(dict(name="web_search"))
        self.assertEqual(fields(result, 3)["research_path"], "search_without_page")
        result["tools"].append(dict(name="fetch_webpage"))
        self.assertEqual(fields(result, 3)["research_path"], "page_requested")
        result["state"] = "failed"
        self.assertIsNone(fields(result, 3)["research_path"])

    def test_late_cost_and_batch_access_require_consistent_counts(self):
        fields = runpy.run_path(str(Path(__file__).with_name("gaia-official.py")))["research_fields"]
        calls = dict(fetch_webpage=5, read_artifact=1, read_tool_result=1)
        cost = dict(requests=33, uncached_input=200, cached_input=500, output_tokens=30, weighted_tokens=340)
        use = dict(batchReads=1, batchStages=1, batchUnused=1, progressive=2, continued=1, uploadOk=1, uploadError=0)
        result = dict(researchUse=use, windowEvidence=dict(agentRequests=33),
                      agentTail=dict(calls=1, measuredCalls=1, inputTokens=100, cachedInputTokens=70, outputTokens=2))
        row = fields(result, calls, 1, cost)
        self.assertEqual(row["after_32_weighted_tokens"], 43)
        self.assertEqual(row["after_32_cached_input"], 70)
        self.assertEqual(row["batch_no_access"], 1)
        self.assertEqual(row["upload_script_ok"], 1)
        for key, invalid in [("continued", 2), ("batchUnused", True), ("batchStages", 4)]:
            bad = dict(result, researchUse=dict(use, **{key: invalid}))
            self.assertIsNone(fields(bad, calls, 1, cost)["batch_no_access"])
        for key, invalid in [("calls", 2), ("cachedInputTokens", 120), ("inputTokens", 9999), ("outputTokens", True)]:
            bad = dict(result, agentTail=dict(result["agentTail"], **{key: invalid}))
            self.assertIsNone(fields(bad, calls, 1, cost)["after_32_weighted_tokens"])
        self.assertTrue(all(v is None for v in fields({}, calls, 1, cost).values()))

    def test_sandbox_counts_require_completed_receipts_and_keep_missing_counts_blank(self):
        counts = runpy.run_path(str(Path(__file__).with_name("gaia-official.py")))["sandbox_counts"]
        row = dict(ok=3, unstaged=1, input_path=1, image_import=0, sheet_import=0, other_import=0,
                   nonzero=0, timed_out=1, install_failed=0, tool_error=0, unknown=0)
        self.assertEqual(list(counts(dict(sandboxOutcomes=row), 6).values()), list(row.values()))
        for data in [None, {}, dict(row, unstaged=True), dict(row, ok=4, unknown=-1), dict(row, ok=2)]:
            self.assertEqual(list(counts(dict(sandboxOutcomes=data), 6).values()), [None] * len(row))
        self.assertIsNone(counts({}, 0)["ok_sandbox_calls"])

    def test_search_counts_require_a_complete_breakdown_per_task(self):
        counts = runpy.run_path(str(Path(__file__).with_name("gaia-official.py")))["search_counts"]
        row = dict(distinct=3, repeated=2, partial=1, empty=0, unavailable=1,
                   missing_credentials=0, budget_exhausted=0, unknown=0)
        self.assertEqual(list(counts(dict(searchOutcomes=row), 7).values()), list(row.values()))
        for data in [None, {}, dict(row, partial=True), dict(row, repeated=3, unavailable=-1), dict(row, distinct=2)]:
            self.assertEqual(list(counts(dict(searchOutcomes=data), 7).values()), [None] * 8)

    def test_purpose_costs_require_complete_matching_sdk_buckets(self):
        costs = runpy.run_path(str(Path(__file__).with_name("gaia-official.py")))["purpose_costs"]
        unit = dict(calls=1, measuredCalls=1, inputTokens=10, cachedInputTokens=3, outputTokens=2)
        purposes = ["agent", "context_compaction", "reply_opening", "memory_capture", "memory_consolidation"]
        totals = {key: value * len(purposes) for key, value in unit.items()}
        buckets = [dict(unit, key=key) for key in purposes]
        result = costs(totals, buckets)
        for key in purposes:
            self.assertEqual(result[key + "_calls"], 1)
            self.assertEqual(result[key + "_weighted_tokens"], 13.3)
        for invalid in [None, {}, [], [dict(totals, key="private")], [dict(totals, key=[])],
                        [dict(totals, key="agent", cachedInputTokens=None)],
                        [dict(totals, key="agent", outputTokens=9)],
                        [dict(totals, key="agent", measuredCalls=3)],
                        [dict(unit, key="agent")] * len(purposes),
                        [dict(unit, key="agent", measuredCalls=True), *buckets[1:]]]:
            self.assertEqual(list(costs(totals, invalid).values()), [None] * (len(purposes) * 2))
        self.assertEqual(list(costs(dict(totals, cachedInputTokens=None), buckets).values()), [None] * (len(purposes) * 2))

    def test_page_extracts_need_complete_consistent_coverage(self):
        counts = runpy.run_path(str(Path(__file__).with_name("gaia-official.py")))["page_diagnostics"]
        fields = dict(inline=0, inline_clipped=1, batch=0, batch_clipped=0, extended=1, extended_clipped=0,
                      cached=0, unknown=0)
        evidence = dict(webReads={"fetch_webpage": {"ok": 2}}, pageExtracts=fields)
        self.assertEqual(counts(evidence)["extended_page_extracts"], 1)
        for invalid in [{}, dict(evidence, pageExtracts=dict(fields, batch=False)),
                        dict(evidence, pageExtracts=dict(fields, unknown=1)),
                        dict(evidence, webReads={"fetch_webpage": {"ok": 2, "unclassified": 1}}),
                        dict(evidence, pageExtracts=dict(fields, extended=2, inline_clipped=0))]:
            self.assertIsNone(counts(invalid)["extended_page_extracts"])

    def test_page_counts_reconcile_with_ok_pages_and_preserve_missing_telemetry(self):
        counts = runpy.run_path(str(Path(__file__).with_name("gaia-official.py")))["page_counts"]
        empty = dict(fresh=0, repeated=0, empty=0, unknown=0)
        self.assertEqual(list(counts(dict(webReads={}, pageEvidence=empty)).values()), [0] * 4)
        for evidence in [dict(pageEvidence=empty), dict(webReads={}),
                         dict(webReads={"fetch_webpage": {"ok": 1}}, pageEvidence=empty),
                         dict(webReads={}, pageEvidence=dict(empty, fresh=False)),
                         dict(webReads={}, pageEvidence=dict(empty, fresh=1, repeated=-1))]:
            self.assertEqual(list(counts(evidence).values()), [None] * 4)

    def test_page_failure_reconciliation_never_fills_missing_retries_with_zero(self):
        counts = runpy.run_path(str(Path(__file__).with_name("gaia-official.py")))["page_diagnostics"]
        failures = dict(cached=1, timeout=1, transport_error=0, http_status=0,
                        invalid_source=0, parse_failed=0, unsupported=0, other=0)
        evidence = dict(webReads={"fetch_webpage": {"ok": 1, "unavailable": 2}}, pageFailures=failures,
                        pageEvidence=dict(fresh=1, repeated=0, empty=0, unknown=0))
        self.assertEqual(counts(evidence)["timeout_page_failures"], 1)
        self.assertIsNone(counts(evidence)["fresh_page_retries"])
        zero = dict(fresh=0, other=0, failed=0)
        self.assertEqual(counts(dict(evidence, pageRetries=dict(zero, fresh=1)))["fresh_page_retries"], 1)
        self.assertEqual(counts(dict(evidence, pageRetries=dict(zero, failed=1)))["failed_page_retries"], 1)
        self.assertIsNone(counts(dict(evidence, pageRetries=dict(zero, other=1)))["other_page_retries"])
        incomplete = {"fetch_webpage": {"ok": 1, "unavailable": 2, "unclassified": 1}}
        self.assertIsNone(counts(dict(evidence, webReads=incomplete))["timeout_page_failures"])
        for invalid in [None, dict(failures, cached=0), dict(failures, timeout=True), dict(failures, other=-1)]:
            self.assertIsNone(counts(dict(evidence, pageFailures=invalid))["timeout_page_failures"])
        for invalid in [[], dict(fresh=1, other=0, failed=1), dict(fresh=0, other=0, failed=True)]:
            self.assertIsNone(counts(dict(evidence, pageRetries=invalid))["failed_page_retries"])

    def test_unreconciled_attachment_counts_are_missing(self):
        counts = runpy.run_path(str(Path(__file__).with_name("gaia-official.py")))["attachment_counts"]
        empty = dict(distinct=0, repeated=0, unclassified=0)
        self.assertEqual(list(counts({"attachmentReads": empty}, 0).values()), [0, 0, 0])
        for value in [None, {}, [], empty, dict(empty, distinct=True), dict(empty, distinct=1.0),
                      dict(empty, distinct=2, repeated=-1)]:
            self.assertEqual(list(counts({"attachmentReads": value}, 1).values()), [None] * 3)

    def test_progress_keeps_receipts_and_browser_output_private(self):
        run = runpy.run_path(str(Path(__file__).with_name("gaia-progress.py")))["run"]
        for exit_code in (0, 19):
            with self.subTest(exit_code=exit_code), TemporaryDirectory() as folder:
                root = Path(folder)
                outcomes = root / "outcomes"
                outcomes.mkdir()
                identifier = str(UUID(int=42))
                (outcomes / (identifier + ".json")).write_text("private answer")
                (outcomes / (str(UUID(int=43)) + ".json.tmp")).touch()
                (outcomes / "private.json").touch()
                (outcomes / (str(UUID(int=44)) + ".json")).mkdir()
                output = io.StringIO()
                command = [sys.executable, "-c", f"""
import sys, time
print("private output")
print("private error", file=sys.stderr)
time.sleep(0.1)
sys.exit({exit_code})
"""]
                with redirect_stdout(output):
                    self.assertEqual(run(root, command, interval=0.02), exit_code)
                lines = output.getvalue().splitlines()
                self.assertGreaterEqual(len(lines), 3)
                for line in lines:
                    self.assertRegex(line, r"^GAIA receipts: 1/165, disk free MiB: \d+, available RAM MiB: (unknown|\d+)$")
                log = (root / "browser.log").read_text()
                self.assertEqual(log.count("private output"), 1)
                self.assertEqual(log.count("private error"), 1)

    def test_acceptance_counts_handoff_and_missing_evidence(self):
        acceptance = runpy.run_path(str(Path(__file__).with_name("gaia-official.py")))["acceptance"]
        with TemporaryDirectory() as folder:
            root = Path(folder)
            plan = [{"id": "HB-001", "kind": "handoff"}]
            (root / "case-plan.json").write_text(json.dumps(plan))
            (root / "HB-001").mkdir()
            usage = dict(calls=1, measuredCalls=1, inputTokens=10, outputTokens=3, cachedInputTokens=0)
            case = dict(status="passed", evidence=dict(modelUsage=usage, reviewer=dict(usage=usage)))
            (root / "HB-001/result.json").write_text(json.dumps(case))
            acceptance(root)
            self.assertEqual(json.loads((root / "cost.json").read_text())["cases"][0]["weighted_tokens"], 38)
            (root / "case-plan.json").write_text(json.dumps(plan + [{"id": "HB-002"}]))
            acceptance(root)
            self.assertIsNone(json.loads((root / "cost.json").read_text())["efficiency"]["weighted_tokens_per_accepted"])

    def test_latency_ranks_and_token_share(self):
        performance = runpy.run_path(str(Path(__file__).with_name("gaia-official.py")))["performance"]
        rows = [dict(elapsed_ms=i, cached_input=0, uncached_input=1) for i in range(20, 0, -1)]
        rows[0].update(cached_input=20)
        self.assertEqual(performance(rows), dict(timed=20, p50_ms=10, p95_ms=19, cached_input=20,
                                                 input_tokens=40, cached_input_share=0.5))
        rows[0].update(elapsed_ms=None, cached_input=None)
        self.assertEqual(performance(rows), dict(timed=19, p50_ms=None, p95_ms=None, cached_input=None,
                                                 input_tokens=None, cached_input_share=None))
        self.assertIsNone(performance([])["cached_input_share"])

    def test_unknown_cache_and_zero_acceptances_suppress_the_ratio(self):
        scoring = runpy.run_path(str(Path(__file__).with_name("gaia-official.py")))
        usage = dict(calls=1, measuredCalls=1, inputTokens=10, outputTokens=3)
        row = dict(correct=True, browser_verified=True, **scoring["token_cost"](usage))
        self.assertIsNone(scoring["efficiency"]([row])["weighted_tokens_per_accepted"])
        row.update(scoring["token_cost"](dict(usage, cachedInputTokens=0)))
        self.assertEqual(scoring["efficiency"]([row])["weighted_tokens_per_accepted"], 19)
        row["browser_verified"] = False
        self.assertIsNone(scoring["efficiency"]([row])["weighted_tokens_per_accepted"])

    def test_failed_observations_use_a_rolling_minute_and_require_complete_coverage(self):
        window = runpy.run_path(str(Path(__file__).with_name("gaia-official.py")))["failure_timing"]
        self.assertEqual(window([]), {"timed": 0, "peak_60s": 0})
        self.assertEqual(window([60_001, 1, 1]), {"timed": 3, "peak_60s": 2})
        self.assertEqual(window([60_001, 59_999, 2]), {"timed": 3, "peak_60s": 3})
        self.assertEqual(window([900_000 + i * 61_000 for i in range(66)])["peak_60s"], 1)
        self.assertEqual(window([900_000 + i * 500 for i in range(66)])["peak_60s"], 66)
        for bad in [None, True, -1, 1.5, "private"]:
            self.assertEqual(window([101, bad]), {"timed": 1, "peak_60s": None})

    def test_step_diagnostics_count_only_observed_durations_and_bounded_delivery_reasons(self):
        diagnostics = runpy.run_path(str(Path(__file__).with_name("gaia-official.py")))["StepDiagnostics"]()
        private = "PRIVATE_REFERENCE_AND_QUESTION"
        start = 1797351200123

        def row(kind, end):
            return dict(kind=kind, step_id=private, started_ms=start, finished_ms=end)

        diagnostics.observe(dict(state="succeeded", browserVerified=False, browserDelivery="mismatch",
                                 elapsedMs=1000, timings=[
                                     row("model", start + 300), row("model", start + 500),
                                     row("tool", start + 200), row("worker_reconnect", start),
                                     row("model", None), row("tool", start - 1), row("tool", start + 1001),
                                     row("tool", True), row(private, start), row([], start), private]))
        for reason in [private, ["missing"], None]:
            diagnostics.observe(dict(state="succeeded", browserVerified=False, browserDelivery=reason))
        diagnostics.observe(dict(state="failed", browserDelivery="missing", timings=private))
        diagnostics.observe(dict(state="succeeded", browserVerified=True, browserDelivery="missing"))
        summary = diagnostics.summary()
        self.assertEqual(summary["unverified_replies"], {"mismatch": 1, "unknown": 3})
        self.assertEqual(summary["step_timing"]["model"], dict(timed=2, incomplete=1, p50_ms=300, p95_ms=500))
        self.assertEqual(summary["step_timing"]["tool"], dict(timed=1, incomplete=3, p50_ms=200, p95_ms=200))
        self.assertEqual(summary["step_timing"]["worker_reconnect"]["p50_ms"], 0)
        self.assertNotIn(private, json.dumps(summary))
        self.assertNotIn(str(start), json.dumps(summary))

    def test_partial_retry_cannot_replace_the_first_pass_or_disclose_private_values(self):
        private = "PRIVATE_REFERENCE_AND_QUESTION"
        with TemporaryDirectory() as directory:
            root = Path(directory)
            questions = [{"id": str(UUID(int=index)), "level": level, "question": private, "file": private}
                         for index, level in enumerate([1] * 53 + [2] * 86 + [3] * 26)]
            (root / "questions.json").write_text(json.dumps(questions))
            (root / "answer-key.json").write_text(json.dumps({entry["id"]: private for entry in questions}))
            (root / "scorer.py").write_text(
                f"print({private!r})\n"
                "def question_scorer(answer, reference):\n"
                "    print(reference)\n"
                "    return answer == reference\n"
            )
            retry = root / "attempts" / "2"
            (retry / "outcomes").mkdir(parents=True)
            (root / "outcomes").mkdir()

            def receipt(destination, index, state, answer):
                entry = questions[index]
                result = {"id": entry["id"], "level": entry["level"], "state": state,
                          "answer": answer, "elapsedMs": 1000, "browserVerified": state == "succeeded",
                          "usage": {"calls": 1, "measuredCalls": 1, "inputTokens": 20,
                                    "cachedInputTokens": 10, "outputTokens": 3},
                          "error": private, "recording": private, "timings": [private],
                          "failureObservedMs": 1797351200123}
                if index == 0:
                    result["windowEvidence"] = dict(agentRequests=1, measuredRequests=1, peakInputTokens=20,
                                                    windowSwitches=2, repeatedToolCalls=3, extra=private)
                    result["timings"] = [dict(kind="model", step_id=private, started_ms=1797351200123,
                                              finished_ms=1797351200154)]
                    result["inputCoverage"] = dict(documents=2, gaps=1, truncated=0, indexes=1, extra=private)
                    result["researchUse"] = dict(batchReads=0, batchStages=0, batchUnused=0, progressive=0,
                                                 continued=0, uploadOk=1, uploadError=1, extra=private)
                    result["agentTail"] = dict(calls=0, measuredCalls=0, inputTokens=0, cachedInputTokens=0,
                                               outputTokens=0, extra=private)
                    result["batchErrors"] = dict(tool_arguments_invalid=1, tool_arguments_shape=0,
                                                 tool_call_id=0, tool_batch_limit=0, extra=private)
                    result["lastAgentCall"] = "model_http_402"
                    result["lastAgentEvent"] = "execution.paused"
                    result["failureStage"] = "worker"
                    purpose = "agent" if destination == root else "context_compaction"
                    result["usageByPurpose"] = [dict(result["usage"], key=purpose, extra=private)]
                    result["tools"] = [{"name": "read_artifact", "status": status}
                                       for status in ["complete"] * 6 + ["failed"]]
                    result["tools"] += [{"name": "web_search", "status": status} for status in ["complete"] * 3 + ["failed"]]
                    result["tools"] += [dict(name=name, status="complete") for name in
                                        ("sandbox_python", "sandbox_python_file", "sandbox_bash")]
                    result["tools"].append(dict(name="sandbox_python", status="denied"))
                    result["evidence"] = {"delivery": "verified" if state == "succeeded" else "not_reached",
                                          "lastSandboxOutcome": "ok", "unfollowedAttachmentOffsets": 1,
                                          "sandboxOutcomes": dict(ok=1, unstaged=1, input_path=0, image_import=1,
                                                                  sheet_import=0, other_import=0, nonzero=0, timed_out=0,
                                                                  install_failed=0, tool_error=0, unknown=0, extra=private),
                                          "searchOutcomes": dict(distinct=1, repeated=1, partial=1, empty=0, unavailable=0,
                                                                 missing_credentials=0, budget_exhausted=0, unknown=0, extra=private),
                                          "webReads": {"fetch_webpage": {"ok": 7, "unavailable": 3}},
                                          "pageFailures": dict(cached=1, timeout=1, transport_error=1, http_status=0,
                                                               invalid_source=0, parse_failed=0, unsupported=0, other=0, extra=private),
                                          "pageRetries": dict(fresh=1, other=0, failed=0, extra=private),
                                          "pageExtracts": dict(inline=1, inline_clipped=2, batch=1, batch_clipped=0,
                                                               extended=1, extended_clipped=1, cached=1, unknown=0, extra=private),
                                          "pageEvidence": dict(fresh=1, repeated=2, empty=0, unknown=4, extra=private),
                                          "attachmentReads": dict(distinct=3, repeated=2, unclassified=1, extra=private)}
                (destination / "outcomes" / f'{entry["id"]}.json').write_text(json.dumps(result))

            def score(*options):
                tool = Path(__file__).with_name("gaia-official.py")
                return subprocess.run([sys.executable, str(tool), "score", directory, *options],
                                      text=True, capture_output=True)

            receipt(root, 0, "failed", None)
            first = root / "outcomes" / f'{questions[0]["id"]}.json'
            receipt_data = json.loads(first.read_text())
            first.write_text(json.dumps({**receipt_data, "lastAgentCall": "model_http_402 " + private,
                                         "failureObservedMs": None}))
            partial = score("--partial")
            self.assertEqual(json.loads(partial.stdout)["failure_timing"], {"timed": 0, "peak_60s": None})
            self.assertEqual(json.loads(partial.stdout)["failed_run_last_agent_call"], {"unknown": 1})
            self.assertNotIn(private, partial.stdout)
            for stage, label in [("sign_in", "sign_in"), ("dispatch_message", "dispatch_message"), (private, "unknown")]:
                first.write_text(json.dumps({**receipt_data, "state": "harness_error", "stage": stage}))
                partial = score("--partial")
                self.assertEqual(json.loads(partial.stdout)["harness_error_stages"], {label: 1})
                self.assertNotIn(private, partial.stdout)
            for reason, label in [("empty_response", "empty_response"), ("empty_response " + private, "unknown")]:
                first.write_text(json.dumps({**receipt_data, "lastAgentCall": reason}))
                partial = score("--partial")
                self.assertEqual(json.loads(partial.stdout)["failed_run_last_agent_call"], {label: 1})
                self.assertNotIn(private, partial.stdout)
            first.write_text(json.dumps(receipt_data))
            self.assertNotEqual(score().returncode, 0)
            self.assertEqual(score("--partial").returncode, 0)
            self.assertFalse((root / "summary.json").exists())
            for index in range(1, len(questions)):
                receipt(root, index, "succeeded", private)
            receipt(retry, 0, "succeeded", private)
            receipt(retry, 1, "timed_out", None)
            for options, output, correct, attempt, finished in [
                ((), root, 164, 1, 165), (("--attempt", "2"), retry, 1, 2, 2),
            ]:
                scored = score(*options)
                self.assertEqual(scored.returncode, 0, scored.stderr)
                summary = json.loads(scored.stdout)
                self.assertEqual(summary["failed_run_last_agent_call"], {"model_http_402": 1} if attempt == 1 else {})
                expected = int(attempt == 1)
                self.assertEqual(summary["failure_timing"], {"timed": expected, "peak_60s": expected})
                self.assertNotIn("1797351200123", scored.stdout)
                self.assertEqual(summary["performance"]["timed"], 165 if attempt == 1 else 1)
                self.assertEqual(summary["step_timing"]["model"]["p95_ms"], 31)
                self.assertEqual(summary["step_timing"]["model"]["timed"], 1)
                self.assertIsNone(summary["step_timing"]["tool"]["p50_ms"])
                self.assertEqual(summary["unverified_replies"], {})
                self.assertEqual(summary["performance"]["cached_input_share"], 0.5)
                self.assertAlmostEqual(summary["efficiency"]["weighted_tokens_per_accepted"],
                                       20 * 165 / 164 if attempt == 1 else 20)
                self.assertEqual(summary["infrastructure"]["tasks"], attempt - 1)
                self.assertEqual((summary["correct"], summary["attempt"], summary["finished"]),
                                 (correct, attempt, finished))
                for path in [output / "summary.json", output / "scores.csv"]:
                    self.assertNotIn(private, path.read_text())
                    self.assertNotIn("1797351200123", path.read_text())
                with (output / "scores.csv").open(newline="") as stream:
                    rows = list(csv.DictReader(stream))
                self.assertEqual(len(rows), finished)
                self.assertEqual(rows[0]["correct"], str(attempt == 2))
                self.assertEqual(rows[0]["input_gaps"], "1")
                self.assertEqual(rows[0]["input_indexes"], "1")
                self.assertEqual(rows[0]["upload_script_ok"], "1")
                self.assertEqual(rows[0]["after_32_cached_input"], "0")
                self.assertEqual(summary["cases_with_batch_data"], 1)
                self.assertEqual(summary["invalid_tool_batches"]["tool_arguments_invalid"], 1)
                self.assertEqual(rows[0]["peak_agent_input_tokens"], "20")
                self.assertEqual(rows[0]["sandbox_recovery"], "success_after_error")
                self.assertEqual(rows[0]["unfollowed_attachment_offsets"], "1")
                self.assertEqual(rows[0]["last_step_kind"], "model")
                self.assertEqual(rows[0]["failure_stage"], "worker" if attempt == 1 else "")
                self.assertEqual(rows[0]["failed_agent_event"], "execution.paused" if attempt == 1 else "")
                self.assertEqual(summary["sandbox_recovery"], {"success_after_error": 1})
                self.assertEqual(summary["failed_agent_events"], {"execution.paused": 1} if attempt == 1 else {})
                self.assertEqual(rows[1]["sandbox_recovery"], "")
                self.assertEqual(rows[1]["unfollowed_attachment_offsets"], "")
                self.assertEqual(rows[1]["window_switches"], "")
                self.assertEqual(summary["window_diagnostics"], dict(cases_with_data=1, cases_with_peak=1,
                    peak_agent_input_tokens=20, cases_with_switches=1, window_switches=2, repeated_tool_calls=3))
                self.assertEqual(rows[0]["inline_clipped_page_extracts"], "2")
                self.assertEqual(rows[1]["extended_page_extracts"], "")
                self.assertEqual(summary["page_diagnostics"]["extended_clipped_page_extracts"], 1)
                self.assertEqual(summary["page_diagnostics"]["cases_with_extract_data"], 1)
                self.assertEqual(rows[0]["fresh_page_retries"], "1")
                self.assertEqual(rows[0]["cached_page_failures"], "1")
                self.assertEqual(rows[1]["timeout_page_failures"], "")
                self.assertEqual(summary["page_diagnostics"]["fresh_page_retries"], 1)
                self.assertEqual(summary["page_diagnostics"]["cases_with_failures_data"], 1)
                self.assertEqual(summary["page_diagnostics"]["cases_with_retries_data"], 1)
                self.assertEqual([rows[0][k] for k in ("requests", "uncached_input", "cached_input", "output_tokens")],
                                 ["1", "10", "10", "3"])
                self.assertEqual(rows[0]["recorded"], "False")
                purpose = "agent" if attempt == 1 else "context_compaction"
                self.assertEqual(rows[0][purpose + "_calls"], "1")
                self.assertEqual(float(rows[0][purpose + "_weighted_tokens"]), 20)
                self.assertEqual(rows[0]["memory_capture_calls"], "0")
                self.assertEqual(rows[1]["agent_calls"], "")
                self.assertEqual(rows[1]["context_compaction_weighted_tokens"], "")
                self.assertEqual(summary["search_diagnostics"]["cases_with_data"], 1)
                self.assertEqual(summary["search_diagnostics"]["partial_web_searches"], 1)
                self.assertEqual(summary["sandbox_diagnostics"]["cases_with_data"], 1)
                self.assertEqual(summary["sandbox_diagnostics"]["image_import_sandbox_calls"], 1)
                self.assertEqual(rows[0]["sandbox_calls"], "3")
                self.assertEqual(rows[0]["unstaged_sandbox_calls"], "1")
                self.assertEqual(rows[0]["nonzero_sandbox_calls"], "0")
                self.assertEqual(rows[1]["ok_sandbox_calls"], "")
                self.assertEqual(rows[0]["web_search_calls"], "3")
                self.assertEqual(rows[0]["repeated_web_searches"], "1")
                self.assertEqual(rows[1]["partial_web_searches"], "")
                pages = ("fresh_web_pages", "repeated_web_pages", "empty_web_pages", "unknown_web_pages")
                self.assertEqual([rows[0][k] for k in pages], ["1", "2", "0", "4"])
                self.assertEqual([rows[1][k] for k in pages], [""] * 4)
                columns = ("distinct_attachment_reads", "repeated_attachment_reads", "unclassified_attachment_reads")
                self.assertEqual(rows[0]["attachment_read_calls"], "6")
                self.assertEqual([rows[0][k] for k in columns], ["3", "2", "1"])
                self.assertEqual([rows[1][k] for k in columns], ["", "", ""])
            self.assertEqual(json.loads((root / "summary.json").read_text())["correct"], 164)
            self.assertNotEqual(score("--attempt", "3").returncode, 0)

            # A delivered answer can have incomplete usage. Keep its score and reject partial costs.
            path = root / "outcomes" / f'{questions[1]["id"]}.json'
            delivered = json.loads(path.read_text())
            delivered["usage"].update(calls=13, measuredCalls=12, unknownCalls=1,
                                      unreportedCalls=0, cachedInputTokens=None, reason=private)
            delivered["unknownAgentReasons"] = ["model_http_524"]
            path.write_text(json.dumps(delivered))
            partial = json.loads(score().stdout)
            self.assertEqual(partial["successful_run_unknown_agent_calls"], {"model_http_524": 1})
            delivered["unknownAgentReasons"] = [private]
            path.write_text(json.dumps(delivered))
            self.assertEqual(json.loads(score().stdout)["successful_run_unknown_agent_calls"], {"unknown": 1})
            self.assertEqual(partial["correct"], 164)
            self.assertEqual(partial["usage_gaps"], {"unknown": 1})
            self.assertEqual(partial["efficiency"]["incomplete_usage"], 1)
            self.assertIsNone(partial["efficiency"]["weighted_tokens_per_accepted"])
            with (root / "scores.csv").open(newline="") as stream:
                rows = list(csv.DictReader(stream))
            self.assertEqual((rows[0]["usage_gap"], rows[1]["usage_gap"]), ("", "unknown"))
            self.assertEqual(rows[1]["weighted_tokens"], "")
            self.assertNotIn(private, (root / "summary.json").read_text())
            self.assertNotIn(private, (root / "scores.csv").read_text())
            self.assertEqual(json.loads((retry / "summary.json").read_text())["usage_gaps"], {})


if __name__ == "__main__":
    unittest.main()
