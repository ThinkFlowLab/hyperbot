"""Prepare and score the official GAIA validation split in a private directory."""

import argparse
import os
import time
from collections import Counter
from contextlib import redirect_stdout
import csv
from hashlib import sha256
import importlib.util
import io
import json
from pathlib import Path
import re
import warnings


LEVEL_COUNTS = {1: 53, 2: 86, 3: 26}
STATES = {"succeeded", "failed", "cancelled", "interrupted", "timed_out", "harness_error"}
ERROR_CODES = {"run_deadline", "run_cancelled", "waiting_user", "waiting_computer",
               "execution_failed", "agent_context_unfit", "agent_iteration_limit", "model_budget_exceeded",
               "continuation_unavailable", "worker_timeout", "worker_disconnected", "tool_outcome_unknown",
               "TimeoutError", "attachment_over_upload_limit", "invalid_attachment_path",
               "unexpected_dispatch_count"}
HARNESS_STAGES = {"open_chat", "sign_in", "wait_for_composer", "upload_attachment", "fill_message",
                  "dispatch_message", "wait_for_run"}
BATCH_ERRORS = ("tool_arguments_invalid", "tool_arguments_shape", "tool_call_id", "tool_batch_limit")
LAST_CALL = re.compile("|".join(BATCH_ERRORS) + r"|model_(?:(?:http|provider)_[45][0-9]{2}|timeout|transport|context_overflow|api_error)|output_truncated|empty_response|no_call|denied|unreported|measured|missing_usage")


SAMPLE_LEVELS = {1: 32, 2: 52, 3: 15}


def selected_levels():
    return SAMPLE_LEVELS if os.getenv("BENCH_MODE") == "sample" else LEVEL_COUNTS


def daily_questions(questions, day):
    selected = []
    for level, count in SAMPLE_LEVELS.items():
        group = sorted((q for q in questions if q["level"] == level), key=lambda q: q["id"])
        fixed = {1: 3, 2: 5, 3: 2}[level]
        selected.extend(group[:fixed])
        pool = group[fixed:]
        width = count - fixed
        selected.extend(pool[(day * width + i) % len(pool)] for i in range(width))
    return selected


def prepare(directory):
    import pyarrow.parquet as parquet

    dataset = directory / "dataset"
    split = dataset / "2023/validation"
    rows = parquet.read_table(split / "metadata.parquet").to_pylist()
    if Counter(int(row["Level"]) for row in rows) != LEVEL_COUNTS:
        raise ValueError("Unexpected official validation split")
    questions, answers = [], {}
    for row in rows:
        identifier = row["task_id"]
        if identifier in answers or not isinstance(row["Final answer"], str):
            raise ValueError("Duplicate case or missing answer")
        filename = row.get("file_path") or row.get("file_name")
        if filename:
            path = (dataset / filename if filename.startswith("2023/") else split / filename).resolve()
            filename = path.relative_to(split.resolve())
            if not path.is_file():
                raise ValueError(f"Missing attachment: {identifier}")
            filename = str(Path("2023/validation") / filename)
        questions.append({"id": identifier, "level": int(row["Level"]), "question": row["Question"], "file": filename or None})
        answers[identifier] = row["Final answer"]
    if selected_levels() == SAMPLE_LEVELS:
        day = int(time.time() // 86400)
        questions = daily_questions(questions, day - (day + 4) // 7)
        answers = {q["id"]: answers[q["id"]] for q in questions}
    (directory / "questions.json").write_text(json.dumps(questions, ensure_ascii=False))
    (directory / "answer-key.json").write_text(json.dumps(answers, ensure_ascii=False))
    print(f"Prepared {len(questions)} questions and {sum(bool(question['file']) for question in questions)} attachments.")


def token_cost(usage):
    def counter(key):
        value = usage.get(key)
        return value if type(value) is int and value >= 0 else None

    requests = counter("calls")
    measured = requests is not None and requests == counter("measuredCalls")
    inputs = counter("inputTokens") if measured else None
    outputs = counter("outputTokens") if measured else None
    cached = counter("cachedInputTokens") if measured else None
    if inputs is None or cached is None or cached > inputs:
        cached = uncached = None
    else:
        uncached = inputs - cached
    weighted = None if uncached is None or outputs is None else uncached + cached / 10 + outputs * 3
    return {"requests": requests, "uncached_input": uncached, "cached_input": cached,
            "output_tokens": outputs, "weighted_tokens": weighted}


def usage_gap(usage, cost):
    """Explain a missing task cost with existing SDK counters, even after successful delivery."""
    if cost["weighted_tokens"] is not None:
        return ""
    if not usage:
        return "missing_report"
    calls, measured = cost["requests"], usage.get("measuredCalls")
    if calls is None or type(measured) is not int or not 0 <= measured <= calls:
        return "inconsistent"
    if measured < calls:
        if "unknownCalls" not in usage or "unreportedCalls" not in usage:
            return "unclassified"
        unknown, unreported = usage["unknownCalls"], usage["unreportedCalls"]
        if (any(type(n) is not int or n < 0 for n in (unknown, unreported))
                or measured + unknown + unreported != calls):
            return "inconsistent"
        if unknown and unreported:
            return "mixed"
        return "unknown" if unknown else "unreported"
    if (usage.get("cachedInputTokens") is None and type(usage.get("inputTokens")) is int
            and usage["inputTokens"] >= 0 and cost["output_tokens"] is not None):
        return "missing_cache"
    return "inconsistent"


def purpose_costs(usage, buckets):
    purposes = ("agent", "context_compaction", "memory_capture", "memory_consolidation", "reply_opening")
    missing = {f"{key}_{metric}": None for key in purposes for metric in ("calls", "weighted_tokens")}
    if not isinstance(buckets, list) or not buckets or len(buckets) > len(purposes):
        return missing
    total = token_cost(usage)
    if total["weighted_tokens"] is None:
        return missing
    breakdown = {}
    for bucket in buckets:
        if not isinstance(bucket, dict):
            return missing
        key = bucket.get("key")
        if key not in purposes or key in breakdown:
            return missing
        cost = token_cost(bucket)
        if cost["weighted_tokens"] is None:
            return missing
        breakdown[key] = cost
    # Compare integer counters before applying fractional cache weights.
    for field in ("requests", "uncached_input", "cached_input", "output_tokens"):
        if sum(item[field] for item in breakdown.values()) != total[field]:
            return missing
    return {f"{key}_{metric}": breakdown.get(key, {}).get(field, 0)
            for key in purposes for metric, field in (("calls", "requests"), ("weighted_tokens", "weighted_tokens"))}


def latency(rows):
    elapsed = [row.get("elapsed_ms") for row in rows]
    timed = sorted(ms for ms in elapsed if type(ms) is int and ms >= 0)
    complete = bool(timed) and len(timed) == len(rows)
    return {"timed": len(timed),
            "p50_ms": timed[(len(timed) - 1) // 2] if complete else None,
            "p95_ms": timed[(95 * len(timed) - 1) // 100] if complete else None}


class StepDiagnostics:
    """Aggregate observed operations without exporting IDs, timestamps or text."""

    def __init__(self):
        self.steps = {kind: [] for kind in ("model", "tool", "worker_reconnect")}
        self.incomplete = Counter()
        self.unverified = Counter()

    def observe(self, result):
        if result["state"] == "succeeded" and not result.get("browserVerified"):
            reason = result.get("browserDelivery")
            allowed = ("empty", "missing", "ambiguous", "mismatch", "unavailable")
            self.unverified[reason if reason in allowed else "unknown"] += 1
        timings = result.get("timings")
        if not isinstance(timings, list):
            return
        elapsed = result.get("elapsedMs")
        for step in timings:
            kind = step.get("kind") if isinstance(step, dict) else None
            if not isinstance(kind, str) or kind not in self.steps:
                continue
            start, end = step.get("started_ms"), step.get("finished_ms")
            if (type(start) is int and type(end) is int and type(elapsed) is int
                    and 0 <= start <= end and end - start <= elapsed):
                self.steps[kind].append({"elapsed_ms": end - start})
            else:
                self.incomplete[kind] += 1

    def summary(self):
        return {"step_timing": {kind: {**latency(rows), "incomplete": self.incomplete[kind]}
                                for kind, rows in self.steps.items()},
                "unverified_replies": self.unverified}


def performance(rows):
    cached = total = 0
    for row in rows:
        if row["cached_input"] is None or row["uncached_input"] is None:
            cached = total = None
            break
        cached += row["cached_input"]
        total += row["cached_input"] + row["uncached_input"]
    return {**latency(rows), "cached_input": cached, "input_tokens": total,
            "cached_input_share": cached / total if total else None}


def efficiency(rows):
    accepted = sum(row["correct"] and row["browser_verified"] for row in rows)
    missing = sum(row["weighted_tokens"] is None for row in rows)
    total = None if missing else sum(row["weighted_tokens"] for row in rows)
    return {"tasks": len(rows), "accepted": accepted, "incomplete_usage": missing,
            "weighted_tokens": total,
            "weighted_tokens_per_accepted": total / accepted if accepted and total is not None else None}


def acceptance(directory):
    rows = []
    for entry in json.loads((directory / "case-plan.json").read_text()):
        identifier = entry["id"]
        if not re.fullmatch(r"HB-[0-9]{3}", identifier):
            raise ValueError("Invalid acceptance ID")
        path = directory / identifier / "result.json"
        case = json.loads(path.read_text()) if path.exists() else {}
        evidence = case.get("evidence", {})
        passed = case.get("status") == "passed"
        costs = [token_cost(evidence.get("modelUsage") or {})]
        if "reviewer" in evidence or entry.get("kind") == "handoff":
            costs.append(token_cost(evidence.get("reviewer", {}).get("usage") or {}))
        totals = {key: sum(cost[key] for cost in costs) if all(c[key] is not None for c in costs) else None
                  for key in costs[0]}
        rows.append(dict(task_id=identifier, correct=passed, browser_verified=passed, **totals))
    report = {"efficiency": efficiency(rows), "cases": rows}
    (directory / "cost.json").write_text(json.dumps(report, indent=2) + "\n")
    print(json.dumps(report["efficiency"]))


def reconciled_counts(counts, keys, total, suffix):
    valid = (isinstance(counts, dict) and type(total) is int
             and all(type(counts.get(key)) is int and counts[key] >= 0 for key in keys)
             and sum(counts[key] for key in keys) == total)
    return {f"{key}_{suffix}": counts[key] if valid else None for key in keys}


def window_counts(result):
    # A missing receipt is not a zero. Partial usage cannot establish a peak.
    fields = ("peak_agent_input_tokens", "window_switches", "repeated_tool_calls")
    unknown = dict.fromkeys(fields)
    data = result.get("windowEvidence")
    if not isinstance(data, dict):
        return unknown
    requests, measured, switches, repeats = (data.get(key) for key in
                                              ("agentRequests", "measuredRequests", "windowSwitches", "repeatedToolCalls"))
    if any(type(n) is not int or n < 0 for n in (requests, measured, switches, repeats)) or measured > requests:
        return unknown
    peak = data.get("peakInputTokens")
    if not measured or measured != requests or type(peak) is not int or peak < 0:
        peak = None
    return dict(zip(fields, (peak, switches, repeats)))


def window_diagnostics(rows):
    observed = [row for row in rows if row["window_switches"] is not None]
    peaks = [row["peak_agent_input_tokens"] for row in observed if row["peak_agent_input_tokens"] is not None]
    return {"cases_with_data": len(observed), "cases_with_peak": len(peaks),
            "peak_agent_input_tokens": max(peaks, default=None),
            "cases_with_switches": sum(row["window_switches"] > 0 for row in observed),
            "window_switches": sum(row["window_switches"] for row in observed),
            "repeated_tool_calls": sum(row["repeated_tool_calls"] for row in observed)}


def attachment_counts(evidence, completed):
    return reconciled_counts(evidence.get("attachmentReads"), ("distinct", "repeated", "unclassified"),
                             completed, "attachment_reads")


def search_counts(evidence, completed):
    fields = ("distinct", "repeated", "partial", "empty", "unavailable", "missing_credentials", "budget_exhausted", "unknown")
    return reconciled_counts(evidence.get("searchOutcomes"), fields, completed, "web_searches")


SANDBOX_OUTCOMES = ("ok", "unstaged", "input_path", "image_import", "sheet_import", "other_import",
                    "nonzero", "timed_out", "install_failed", "tool_error", "unknown")


def sandbox_counts(evidence, completed):
    return reconciled_counts(evidence.get("sandboxOutcomes"), SANDBOX_OUTCOMES, completed, "sandbox_calls")


def research_path(result):
    tools = result.get("tools")
    window = result.get("windowEvidence")
    count = window.get("agentRequests") if isinstance(window, dict) else None
    if result["state"] != "succeeded" or not isinstance(tools, list) or type(count) is not int or count < 1:
        return None
    if not tools:
        return "direct" if count == 1 else "multiple_calls_no_tools"
    names = {tool["name"] for tool in tools}
    if "fetch_webpage" in names:
        return "page_requested"
    return "search_without_page" if "web_search" in names else "other_tools"


def evidence_fields(result, reads):
    data = result.get("inputCoverage")
    fields = ("documents", "gaps", "truncated")
    valid = (isinstance(data, dict) and all(type(data.get(k)) is int and 0 <= data[k] <= reads for k in fields)
             and max(data["gaps"], data["truncated"]) <= data["documents"])
    row = {f"input_{k}": data[k] if valid else None for k in fields}
    indexes = data.get("indexes") if valid else None
    row["input_indexes"] = indexes if type(indexes) is int and 0 <= indexes <= reads - data["documents"] else None
    batch = result.get("batchErrors")
    window = result.get("windowEvidence")
    count = window.get("agentRequests") if isinstance(window, dict) else None
    valid = (isinstance(batch, dict) and type(count) is int
             and all(type(batch.get(k)) is int and batch[k] >= 0 for k in BATCH_ERRORS)
             and sum(batch[k] for k in BATCH_ERRORS) <= count)
    row.update({k: batch[k] if valid else None for k in BATCH_ERRORS})
    row["research_path"] = research_path(result)
    return row


def research_fields(result, calls, sandbox_calls, cost):
    data = result.get("researchUse")
    batches = ("batchReads", "batchStages", "batchUnused")
    fields = {**dict(zip(batches, ("batch_first_read", "batch_first_staged", "batch_no_access"))),
              "progressive": "long_page_previews", "continued": "long_pages_reopened"}
    valid = (isinstance(data, dict) and all(type(data.get(k)) is int and data[k] >= 0 for k in fields)
             and sum(data[k] for k in batches) + data["progressive"] <= calls["fetch_webpage"]
             and data["continued"] <= min(data["progressive"], calls["read_tool_result"])
             and data["batchReads"] <= calls["read_artifact"] and data["batchStages"] <= 8 * sandbox_calls)
    row = {name: data[key] if valid else None for key, name in fields.items()}
    staged = ("uploadOk", "uploadError")
    valid = (isinstance(data, dict) and all(type(data.get(k)) is int and data[k] >= 0 for k in staged)
             and sum(data[k] for k in staged) <= sandbox_calls)
    row["upload_script_ok"] = data["uploadOk"] if valid else None
    row["upload_script_error"] = data["uploadError"] if valid else None

    window = result.get("windowEvidence")
    count = window.get("agentRequests") if isinstance(window, dict) else None
    raw = result.get("agentTail")
    tail = token_cost(raw if isinstance(raw, dict) else {})
    valid = (type(count) is int and cost["weighted_tokens"] is not None and 0 <= count <= cost["requests"]
             and tail["requests"] == max(0, count - 32) and tail["weighted_tokens"] is not None
             and all(tail[k] <= cost[k] for k in ("uncached_input", "cached_input", "output_tokens"))
             and (tail["requests"] or tail["weighted_tokens"] == 0))
    row["after_32_weighted_tokens"] = tail["weighted_tokens"] if valid else None
    row["after_32_cached_input"] = tail["cached_input"] if valid else None
    return row


def recovery_fields(result, sandbox, reads):
    evidence = result.get("evidence", {})
    last = evidence.get("lastSandboxOutcome")
    recovery = None
    if last in SANDBOX_OUTCOMES and sandbox[f"{last}_sandbox_calls"]:
        if sandbox["unknown_sandbox_calls"]:
            recovery = "unknown"
        elif last != "ok":
            recovery = "ended_in_error"
        elif any(sandbox[f"{key}_sandbox_calls"] for key in SANDBOX_OUTCOMES if key != "ok"):
            recovery = "success_after_error"
        else:
            recovery = "all_ok"
    remaining = evidence.get("unfollowedAttachmentOffsets")
    if type(remaining) is not int or not 0 <= remaining <= reads:
        remaining = None
    steps = result.get("timings")
    step = steps[-1] if isinstance(steps, list) and steps else None
    kind = step.get("kind") if isinstance(step, dict) else None
    stage = result.get("failureStage")
    stages = ("authorization", "configuration", "context", "execution", "human_input", "tool", "handoff", "worker")
    event = result.get("lastAgentEvent")
    events = ("execution.started", "model.completed", "tool.intent", "tool.completed", "execution.paused",
              "execution.final", "window.switched", "progress.updated", "reply.delta", "none", "unknown")
    error = result.get("error")
    answer = result.get("answer")
    shape = None
    if isinstance(answer, str):
        text = answer.strip()
        if not text:
            shape = "empty"
        elif re.search(r"\*\*|`|\[[^\[\]\n]+\]\(|^(?:#{1,6}|[-*]|[0-9]+\.)\s", text, re.MULTILINE):
            shape = "markdown_like"
        else:
            shape = "multiline" if len(text.splitlines()) > 1 else "single_line"
    return {"sandbox_recovery": recovery, "unfollowed_attachment_offsets": remaining,
            "last_step_kind": kind if kind in ("model", "tool", "worker_reconnect") else None,
            "failure_stage": stage if result["state"] == "failed" and stage in stages else None,
            "failed_agent_event": event if result["state"] == "failed" and event in events else None,
            "failure_code": error if result["state"] != "succeeded" and isinstance(error, str) and error in ERROR_CODES else None,
            "answer_shape": shape}


def page_counts(evidence):
    outcomes = evidence.get("webReads")
    successful = outcomes.get("fetch_webpage", {}).get("ok", 0) if isinstance(outcomes, dict) else None
    return reconciled_counts(evidence.get("pageEvidence"), ("fresh", "repeated", "empty", "unknown"),
                             successful, "web_pages")


def page_diagnostics(evidence):
    outcomes = evidence.get("webReads")
    pages = outcomes.get("fetch_webpage", {}) if isinstance(outcomes, dict) else {}
    complete = isinstance(outcomes, dict) and isinstance(pages, dict) and not pages.get("unclassified")
    unavailable = pages.get("unavailable", 0) if complete else None
    fields = ("cached", "timeout", "transport_error", "http_status", "invalid_source", "parse_failed", "unsupported", "other")
    counts = reconciled_counts(evidence.get("pageFailures"), fields, unavailable, "page_failures")
    keys = ("inline", "inline_clipped", "batch", "batch_clipped", "extended", "extended_clipped", "cached", "unknown")
    extracts = reconciled_counts(evidence.get("pageExtracts"), keys, pages.get("ok", 0) if complete else None,
                                 "page_extracts")
    if (extracts["inline_clipped_page_extracts"] is not None and
            extracts["extended_page_extracts"] + extracts["extended_clipped_page_extracts"] >
            extracts["inline_clipped_page_extracts"]):
        extracts = dict.fromkeys(extracts)
    counts.update(extracts)
    retries = evidence.get("pageRetries")
    keys = ("fresh", "other", "failed")
    fresh = page_counts(evidence)["fresh_web_pages"] if complete else None
    valid = (counts["cached_page_failures"] is not None and isinstance(retries, dict)
             and all(type(retries.get(k)) is int and retries[k] >= 0 for k in keys)
             and sum(retries[k] for k in keys) <= counts["timeout_page_failures"] + counts["transport_error_page_failures"]
             and retries["failed"] <= unavailable - counts["cached_page_failures"]
             and fresh is not None and retries["fresh"] <= fresh
             and retries["other"] <= pages.get("ok", 0) - fresh)
    counts.update({f"{k}_page_retries": retries[k] if valid else None for k in keys})
    return counts


def failure_timing(observations):
    """Only publish counts. Concurrent tasks may finish out of manifest order."""
    times = sorted(t for t in observations if type(t) is int and t > 0)
    if len(times) != len(observations):
        return {"timed": len(times), "peak_60s": None}
    start = peak = 0
    for end, time in enumerate(times):
        while time - times[start] >= 60_000:
            start += 1
        peak = max(peak, end - start + 1)
    return {"timed": len(times), "peak_60s": peak}


def score(directory, partial=False, attempt=1):
    results = directory if attempt == 1 else directory / "attempts" / str(attempt)
    provenance_path = results / "provenance.json"
    if provenance_path.is_file():
        provenance = json.loads(provenance_path.read_text())
        for key, name in (("scorer_sha256", "scorer.py"), ("questions_sha256", "questions.json")):
            if key in provenance and sha256((directory / name).read_bytes()).hexdigest() != provenance[key]:
                raise ValueError(f"{name} changed after the evaluation")
    spec = importlib.util.spec_from_file_location("leaderboard_scorer", directory / "scorer.py")
    scorer = importlib.util.module_from_spec(spec)
    questions = json.loads((directory / "questions.json").read_text())
    answers = json.loads((directory / "answer-key.json").read_text())
    if (Counter(q["level"] for q in questions) != selected_levels() or len(answers) != len(questions)
            or {question["id"] for question in questions} != set(answers)):
        raise ValueError("Question IDs and answer IDs do not match the official validation split")
    levels = {level: {"correct": 0, "total": total, "finished": 0} for level, total in selected_levels().items()}
    states, errors, tools = Counter(), Counter(), Counter()
    harness_stages = Counter()
    failed_calls, unknown_on_success = Counter(), Counter()
    steps = StepDiagnostics()
    failed_at = []
    research, tool_failures, delivery = Counter(), Counter(), Counter()
    web_reads = {}
    diagnostics = Counter(cases_with_failures_data=0, cases_with_retries_data=0, cases_with_extract_data=0)
    search_diagnostics = Counter(cases_with_data=0)
    sandbox_diagnostics = Counter(cases_with_data=0)
    measured_read_cases = 0
    rows = []
    with warnings.catch_warnings(), redirect_stdout(io.StringIO()):
        warnings.simplefilter("ignore", UserWarning)
        spec.loader.exec_module(scorer)
        for question in questions:
            identifier, level = question["id"], question["level"]
            if not re.fullmatch(r"[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}", identifier):
                raise ValueError("Invalid GAIA task ID")
            path = results / "outcomes" / f"{identifier}.json"
            if not path.exists():
                continue
            result = json.loads(path.read_text())
            state = result["state"]
            if result["id"] != identifier or result["level"] != level or state not in STATES:
                raise ValueError(f"Invalid result receipt: {identifier}")
            answer = result["answer"]
            correct = state == "succeeded" and bool(answer and answer.strip()) and scorer.question_scorer(answer, answers[identifier])
            levels[level]["correct"] += int(correct)
            levels[level]["finished"] += 1
            states[state] += 1
            steps.observe(result)
            if state == "harness_error":
                stage = result.get("stage")
                harness_stages[stage if isinstance(stage, str) and stage in HARNESS_STAGES else "unknown"] += 1
            if state != "succeeded":
                error = result.get("error")
                errors[error if error in ERROR_CODES else state] += 1
            reasons = result.get("unknownAgentReasons")
            if state == "succeeded" and isinstance(reasons, list):
                for reason in reasons:
                    safe = isinstance(reason, str) and LAST_CALL.fullmatch(reason)
                    unknown_on_success[reason if safe and (reason.startswith("model_") or reason == "missing_usage") else "unknown"] += 1
            if state == "failed":
                failed_at.append(result.get("failureObservedMs"))
                call = result.get("lastAgentCall")
                failed_calls[call if isinstance(call, str) and LAST_CALL.fullmatch(call) else "unknown"] += 1
            calls = Counter(tool["name"] for tool in result.get("tools", []) if tool["status"] == "complete")
            tools.update(calls)
            evidence = result.get("evidence", {})
            research.update(evidence.get("research", {}))
            if "webReads" in evidence:
                measured_read_cases += 1
                for name, counts in evidence["webReads"].items():
                    web_reads.setdefault(name, Counter()).update(counts)
            tool_failures.update(evidence.get("toolFailures", {}))
            if evidence:
                delivery[evidence["delivery"]] += 1
            page_data = page_diagnostics(evidence)
            search_data = search_counts(evidence, calls["web_search"])
            sandbox_calls = sum(calls[k] for k in ("sandbox_python", "sandbox_bash", "sandbox_python_file"))
            sandbox_data = sandbox_counts(evidence, sandbox_calls)
            if sandbox_data["ok_sandbox_calls"] is not None:
                sandbox_diagnostics.update(sandbox_data)
                sandbox_diagnostics["cases_with_data"] += 1
            if search_data["distinct_web_searches"] is not None:
                search_diagnostics.update(search_data)
                search_diagnostics["cases_with_data"] += 1
            diagnostics.update({k: v for k, v in page_data.items() if v is not None})
            diagnostics["cases_with_extract_data"] += int(page_data["inline_page_extracts"] is not None)
            diagnostics["cases_with_failures_data"] += int(page_data["cached_page_failures"] is not None)
            diagnostics["cases_with_retries_data"] += int(page_data["failed_page_retries"] is not None)
            usage = result.get("usage") or {}
            cost = token_cost(usage)
            video = Path("browser") / identifier / "browser.webm"
            rows.append({"task_id": identifier, "level": level, "correct": bool(correct), "state": state,
                         "attachment": bool(question["file"]), "elapsed_ms": result.get("elapsedMs"),
                         "web_search_calls": calls["web_search"], "attachment_read_calls": calls["read_artifact"],
                         **window_counts(result), **search_data,
                         "sandbox_calls": sandbox_calls, **sandbox_data,
                         **recovery_fields(result, sandbox_data, calls["read_artifact"]),
                         **evidence_fields(result, calls["read_artifact"]),
                         **research_fields(result, calls, sandbox_calls, cost),
                         **page_counts(evidence),
                         **page_data,
                         **attachment_counts(evidence, calls["read_artifact"]),
                         **cost,
                         **purpose_costs(usage, result.get("usageByPurpose")),
                         "model_calls": usage.get("calls", 0), "browser_verified": result.get("browserVerified", False),
                         "recorded": (results / video).is_file(), "usage_gap": usage_gap(usage, cost)})
    if not partial and attempt == 1 and len(rows) != len(questions):
        raise ValueError(f"Missing {len(questions) - len(rows)} result receipts")
    if not partial and not rows:
        raise ValueError("No GAIA result receipts for this attempt")
    correct = sum(level["correct"] for level in levels.values())
    infrastructure = {"harness_error", "interrupted", "cancelled", "timed_out"}
    scored = [row for row in rows if row["state"] not in infrastructure]
    summary = {**steps.summary(), "efficiency": efficiency(scored), "performance": performance(scored),
               "infrastructure": efficiency([row for row in rows if row["state"] in infrastructure]),
               "attempt": attempt, "total": len(questions), "finished": len(rows), "correct": correct, "levels": levels,
               "usage_gaps": Counter(row["usage_gap"] for row in scored if row["usage_gap"]),
               "failure_timing": failure_timing(failed_at), "harness_error_stages": harness_stages,
               "successful_run_unknown_agent_calls": unknown_on_success,
               "states": states, "errors": errors, "failed_run_last_agent_call": failed_calls, "completed_tools": tools,
               "web_read_outcomes": web_reads, "cases_with_web_read_telemetry": measured_read_cases,
               "page_diagnostics": diagnostics, "window_diagnostics": window_diagnostics(rows),
               "search_diagnostics": search_diagnostics,
               "sandbox_diagnostics": sandbox_diagnostics,
               "research_paths": Counter(row["research_path"] for row in rows if row["research_path"]),
               "invalid_tool_batches": {k: sum(row[k] or 0 for row in rows) for k in BATCH_ERRORS},
               "cases_with_batch_data": sum(row[BATCH_ERRORS[0]] is not None for row in rows),
               "sandbox_recovery": Counter(row["sandbox_recovery"] for row in rows if row["sandbox_recovery"]),
               "failed_agent_events": Counter(row["failed_agent_event"] for row in rows if row["failed_agent_event"]),
               "research_evidence": research, "tool_failures": tool_failures, "chat_delivery": delivery,
               "with_model_calls": sum(row["model_calls"] > 0 for row in rows),
               "browser_verified": sum(row["browser_verified"] for row in rows),
               "recordings": sum(row["recorded"] for row in rows)}
    if not partial:
        with (results / "scores.csv").open("w", newline="") as stream:
            writer = csv.DictWriter(stream, fieldnames=rows[0].keys(), lineterminator="\n")
            writer.writeheader()
            writer.writerows(rows)
        (results / "summary.json").write_text(json.dumps(summary, indent=2) + "\n")
    print(json.dumps(summary))


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("command", choices=["prepare", "score", "acceptance"])
    parser.add_argument("directory", type=Path)
    parser.add_argument("--partial", action="store_true")
    parser.add_argument("--attempt", type=int, default=1)
    args = parser.parse_args()
    if not 1 <= args.attempt < 2**53:
        parser.error("--attempt must be a positive safe integer")
    if args.command == "acceptance":
        acceptance(args.directory)
    elif args.command == "prepare":
        prepare(args.directory)
    else:
        score(args.directory, partial=args.partial, attempt=args.attempt)
