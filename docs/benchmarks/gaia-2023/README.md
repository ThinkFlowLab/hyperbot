# Hyperbot GAIA 2023 validation results

## Nightly scope

At 02:00 China time, Monday through Saturday, the workflow samples 99 validation questions across levels 1, 2 and 3 (32, 52 and 15). Ten stay fixed. All 99 require a browser receipt and a model admission. The floor is 84 correct. On Sunday the workflow replaces that sample with all 165 questions, the 137-answer floor and the pinned cost comparison. Manual runs keep the full validation contract. Use full reports for stability and baseline comparisons.

## Diagnose runs that failed before delivery

For each run in the `failed` state, `summary.json` counts the final main
Agent admission in `failed_run_last_agent_call`. A structured provider
exception can yield `model_http_402`, `model_http_429`, another HTTP 4xx
or 5xx code, `model_timeout`, or `model_transport`. An `empty_response`
means that the final call reported usage but returned only empty or
whitespace text and no tool calls. Truncation takes precedence as
`output_truncated`. Agent Core controls recovery within a run. A later
successful reply still counts as a first-pass delivery. The other buckets
are `no_call`, `denied`, `unreported`, `missing_usage`, `measured` and `unknown`.
Older receipts without this field count as unknown. A measured call can
precede a later tool or execution failure. Check the run error counts and
delivery totals separately. The score and cost gates still include failures.

Use `failure_timing.peak_60s` to compare a burst of failures with isolated
failures. It counts the largest number of failed runs observed by the
browser harness in any half-open 60-second window within this attempt.
Two observations exactly 60 seconds apart fall in separate windows.
The counter excludes incorrect replies, cancellations and harness errors.
Individual observation times stay in private receipts.

`failure_timing.timed` counts failures with valid observation times.
The peak is zero when nothing failed and null if any failure lacks a time.
Older summaries may omit the object entirely. A high peak identifies
temporal concentration. Check the last-call categories before attributing
a cause. `with_model_calls` counts tasks with at least one admitted model
call. See `efficiency.incomplete_usage` for gaps in cost measurement.

## Diagnose incomplete cost measurements

`successful_run_unknown_agent_calls` counts individual main Agent calls with
unknown usage on successful runs. The categories include provider and HTTP
errors, transport failures and missing usage. This can reveal a failed
attempt followed by a delivered answer. An empty map can also mean the
receipt predates this diagnostic. Retries still consume admission and a
missing token report still prevents a complete cost.

An accepted reply can still lack a complete cost. Check `summary.json` for
`usage_gaps`. Each affected scored task counts once. The sum equals
`efficiency.incomplete_usage`. The appended `usage_gap` column in `scores.csv`
also covers infrastructure rows. It is empty for a measured cost. Older
exports may lack both fields.

| Task classification | Evidence from the SDK usage totals |
| --- | --- |
| `missing_report` | No usage report was available. |
| `unknown` | At least one admitted call reported unknown usage. This can include a failed request. |
| `unreported` | At least one admitted call has no usage receipt. |
| `mixed` | Both unknown and unreported calls occurred. |
| `missing_cache` | All calls have measurements and token totals, but the cache count is absent. |
| `unclassified` | The report lacks the counters needed to separate the two kinds of missing usage. |
| `inconsistent` | Counts do not reconcile or required values are invalid. |

Check missing calls before cache counts. The SDK can omit the cache total
when an admitted call lacks a measurement. Denied calls are outside that
denominator. A zero cache count is valid. A missing cost still blocks the
comparison. These categories do not identify a specific provider error.

## Attribute model usage by purpose

For each task in `scores.csv`, compare `agent_calls` and
`agent_weighted_tokens` with the same two metrics for `context_compaction`,
`memory_capture`, `memory_consolidation` and `reply_opening`. Each pair comes from one purpose in
the SDK run usage report. It counts admitted model requests and applies
the same input, cache and output weights as the task total. These columns
partition that total. Adding them to it would double-count the work.

A zero indicates an unused purpose in a reconciled report. All ten cells
are blank for older exports or when purpose data is missing, incomplete,
duplicated, unrecognized or inconsistent with the task totals. Compare high
usage with page and attachment counts. Purpose totals alone cannot identify
the cause of a wrong answer or the order of individual calls.

## Inspect context pressure

The Nightly export includes three per-task diagnostics in `scores.csv`.

- `peak_agent_input_tokens` is the largest input reported for one admitted
  agent request, including cached input. The field stays blank if any agent
  request lacks measured usage. Helper calls are excluded.
- `window_switches` counts committed Agent Core `window.switched` events.
  It is independent of history summarization across conversation turns.
- `repeated_tool_calls` counts completed calls after the first with the
  same name and identical stored arguments within one run. Polling and
  retries also count. No arguments are exported.

The Nightly job summary and `window_diagnostics` in `summary.json` report coverage, the
largest complete peak, total switches, tasks with a switch, and repeated
calls. Check coverage before comparing old receipts. An empty field means
the data was unavailable. A task can accumulate millions of input tokens
across calls without approaching its window limit in any one request.

## Inspect search results

The eight `*_web_searches` columns in `scores.csv` partition each task's
completed `web_search_calls`. One batch is one tool call, even when it
dispatches several provider requests.

- `distinct` counts the first occurrence of a complete source list within
  the task. `repeated` counts later identical lists. The comparison uses the
  rendered DSH body or the serialized JSON source array. A different order,
  snippet or rendering can count as distinct.
- `partial` counts batches that explicitly identify failed queries alongside
  results. They stay separate from the repeat comparison.
- `empty`, `unavailable`, `missing_credentials` and `budget_exhausted` reflect
  tool reports. `unknown` covers unrecognized receipts.

Compare `search_diagnostics.cases_with_data` in `summary.json` with
`finished` before using its totals. Missing or inconsistent breakdowns
leave the task columns blank. Earlier exports cannot distinguish partial
success from an entire batch reported as unavailable. These counts contain
no search text or URLs and do not measure relevance or provider costs.

## Inspect page evidence

In `scores.csv`, compare each task's model usage with its successful
`fetch_webpage` results. A batch contributes one result per page with
status `ok`. These columns contain counts only.

- `fresh_web_pages` counts pages with at least one new body or record.
- `repeated_web_pages` counts pages with observations but no new evidence.
- `empty_web_pages` counts successful pages with zero observations.
- `unknown_web_pages` counts pages with missing or invalid evidence counts.

The four counts must add up to the number of successful pages for that
task. Blank columns indicate a missing or inconsistent breakdown. Previous
scores cannot supply it. When every source is unreadable, the tool
returns an inline summary without a file. A complete summary with
`noNewEvidence: true` contributes one outcome per source, including
invalid URLs and exhausted budgets. Older reports counted such batches
as a single unclassified receipt. Malformed batches remain unclassified
under `web_read_outcomes`. The older `research_evidence` counters recognize JSON
search receipts and omit native DSH text. They retain the URL reuse
estimate for legacy pages without an evidence field. A fresh page does
not establish relevance or correctness.

## Check whether a truncated source was read again

The `*_page_extracts` columns partition successful page receipts in each task.
A long tool result can require paging even when its source fits.

- `inline` and `inline_clipped` count new single-URL reads.
- `extended` and `extended_clipped` count the first successful uncached batch
  read of the same requested URL after a clipped inline read. Matching uses
  tool call order, ignores fragments and retains the query. A new uncached
  inline read replaces the previous observation.
- `batch` and `batch_clipped` count other new batch results. In each pair the
  second category means the reader reported truncation.
- `cached` counts reused results, including previews. `unknown` counts receipts
  without enough metadata to classify a new read.

Check `cases_with_extract_data` in `page_diagnostics` before comparing totals.
Older exports, inconsistent totals and unclassified batches leave this group
blank. Failed reads stay in the failure counters below. A successful reread
does not prove that the text grew, the Bot opened the file or the source
contained the answer. Only counts leave the run.

## Inspect failed pages and explicit retries

Use the per-task columns in `scores.csv` to separate availability from
evidence quality. Each complete batch contributes one receipt per page.

- `*_page_failures` partitions the `unavailable` receipts. A reused response
  counts once under `cached`. Other buckets are `timeout`, `transport_error`,
  `http_status`, `invalid_source`, `parse_failed`, `unsupported` (format or
  encoding) and `other` (including missing reuse flags).
- `fresh_page_retries` counts explicit rereads that added evidence.
  `other_page_retries` counts successful rereads without verified new evidence.
  `failed_page_retries` counts rereads that remained unavailable. These
  counts overlap page outcomes. They describe a retry within one task.
  A new evaluation attempt has a separate export.

The `page_diagnostics` section of `summary.json` sums each set of available
counts. Check `cases_with_failures_data` and `cases_with_retries_data` against
`finished` before comparing totals. Blank fields indicate missing or
inconsistent data, including unclassified batches. Older exports lack
these fields. No URLs, page bodies or free-form errors enter these counts.

## Inspect repeated attachment reads

For each task in `scores.csv`, compare `attachment_read_calls` with the sum
of `distinct_attachment_reads`, `repeated_attachment_reads` and
`unclassified_attachment_reads`. Only completed `read_artifact` calls count.
The first request for a file, ZIP member and offset counts once as distinct.
Later requests at the same location count as repeated. An omitted offset
means zero. Unusable request data counts as unclassified.

The evaluator compares locations in memory and exports counts only. A repeat
can be deliberate and does not establish that the tool returned identical
content. Blank columns mean the breakdown is missing or inconsistent with
the completed call count. Earlier runs cannot be classified from totals alone.

`unfollowed_attachment_offsets` counts distinct positive `next_offset` values
offered in text pages without a corresponding text page from a direct read
of the same file, member and offset in the run. Parallel reads can arrive in
either order. A literal search can skip text, so it cannot confirm coverage.
Zero means no unmatched offers were observed. The agent may have used a
sandbox, a different offset or only the relevant excerpt. A blank indicates
missing telemetry or an unclassified location.

For uploaded files, `input_documents` counts distinct file and member pairs
with direct text pages. ZIP directory listings identified by the reader
are counted separately in `input_indexes`. Earlier runs included these
listings in the document count. `input_gaps` counts pairs whose pages do not cover
the extract from offset zero to a terminal page. Pages may overlap or arrive
out of order. `input_truncated` counts pairs with an extraction limit flag,
including those read to the end of the extract. These counts exclude literal
searches, generated files and sandbox work. Zero documents means no qualifying
pages were observed. Blanks indicate unavailable or inconsistent counts.

## Check how a run reached its answer

For successful runs, `research_path` distinguishes a single agent request
without tools (`direct`), several requests without tools
(`multiple_calls_no_tools`), a page request (`page_requested`), search
without a page request (`search_without_page`) and `other_tools`. A request
may fail. A self-contained question can be answered directly. Compare the
same tasks across runs before drawing conclusions about early answers.

A malformed tool batch can stop execution before the first tool receipt.
The Worker can discard one such batch and request a fresh model call within
the existing budget, provided no reply was shown and the run is still active.
`tool_arguments_invalid`, `tool_arguments_shape`, `tool_call_id` and
`tool_batch_limit` count rejected main-agent batches, including recovered
ones. The summary reports `invalid_tool_batches` and `cases_with_batch_data`.
Blank counts indicate missing or inconsistent telemetry. These diagnostics
do not affect scoring.

## Inspect long research runs

Use `after_32_weighted_tokens` to separate the cost of main-agent requests
after the first 32 admissions. It uses the existing weights.
`after_32_cached_input` is the raw cached input in that interval. Denied
requests and helper calls do not count. Short tasks with complete telemetry
report zero. Missing or inconsistent measurements leave a blank. This
reporting boundary has no effect on execution or the score gate.

- `batch_first_read`, `batch_first_staged` and `batch_no_access` classify
  saved webpage batches by the first observed text read or explicit sandbox
  staging of that artifact. A batch summary by itself contains no body.
- `long_page_previews` counts inline extracts flagged for progressive paging.
  `long_pages_reopened` counts distinct flagged results with a successful
  `read_tool_result` text page. A preview request can be ignored if paging
  is unavailable.
- `upload_script_ok` and `upload_script_error` count sandbox receipts with an
  explicit uploaded ID and matching staged input count. Calls reusing an
  implicit workspace selection are excluded. A script can stage a file and
  never inspect it. A successful exit cannot verify its answer.

## Inspect sandbox results

A completed tool call can return a failed script. For each task,
`sandbox_calls` in `scores.csv` counts completed `sandbox_python`,
`sandbox_python_file` and `sandbox_bash` receipts. Each contributes to one
column ending in `_sandbox_calls`.

| Prefix | Observation |
| --- | --- |
| `ok` | The script exited with zero. Check the delivered answer separately. |
| `image_import`, `sheet_import`, `other_import` | A nonzero exit reported a missing PIL, openpyxl or other Python module. |
| `unstaged`, `input_path` | A nonzero exit reported a missing input path with zero or at least one staged file, respectively. |
| `nonzero` | Another unsuccessful script exit. |
| `timed_out`, `install_failed`, `tool_error` | The sandbox reported a timeout, package installation failure or another known tool error. |
| `unknown` | A receipt could not be classified. |

The counters use exit codes and bounded error messages as diagnostic
signals. Truncation or script-generated text can affect the classification.
The export contains no filenames, scripts, package names or stderr in these
fields. Denied and failed dispatches stay in the existing tool failure counts.
Blank breakdowns indicate missing or inconsistent data. Check
`sandbox_diagnostics.cases_with_data` in `summary.json` against `finished`
before comparing attempts. A measured task can have zero sandbox calls.

## Trace recovery and delivery

`sandbox_recovery` groups tasks with completed sandbox calls in request
order. `all_ok` means every script succeeded. `success_after_error` means
the last call succeeded after at least one error. `ended_in_error` means
the last call failed. Any unclassified result gives `unknown`. Missing or
inconsistent evidence and tasks without completed calls leave the field
blank. A later success can belong to unrelated work. Check the answer
separately. The summary counts tasks in each observed category.

Use `last_step_kind` for the last operation by start time. A failed run can
also report `failure_stage`, `failed_agent_event` and a recognized `failure_code`. The last
recorded event can precede the failure. The summary groups these events
under `failed_agent_events`. `answer_shape` distinguishes empty, single-line,
multiline and Markdown-like strings using a heuristic. The scorer receives
the original output. These columns contain no excerpts or free-form errors.

## Cost per accepted answer

For each attempt, `scores.csv` reports admitted requests, uncached input,
cached input and output tokens. `summary.json` records the ratio of totals.
One accepted task requires a correct official score and a matching reply in
Chromium. Incorrect answers and failed runs contribute their full measured
cost and zero acceptances.

For a reproducible comparison, weight uncached input by 1, cached input by
0.1 and output by 3. Sum these weighted tokens over all scored tasks, then
divide once by the number accepted. These fixed weights describe a comparison
metric. Use provider prices separately for billing. Request counts are
reported without a token weight.

Missing usage, including an unknown cache split, makes the ratio unavailable.
Zero acceptances also yield a null ratio. Harness errors, interruptions,
cancellations and timeouts have their own infrastructure totals. Inspect these
alongside the score. Keep retries in their own attempt directories.

Compare complete first passes with matching evaluation conditions. Set
`HYPERBOT_GAIA_MIN_CORRECT` to the baseline correct count for the quality
gate. Claim savings only if the gate passes, the first-pass score is at least
the baseline, both measurements are complete and the ratio decreases.

For a live GAIA-inspired browser acceptance run, use
`python tests/support/gaia-official.py acceptance test-results/gaia-100/cases`.
It writes `cost.json` with one row per planned case, including reviewer calls
on handoffs. Only passing cases earn credit. Missing receipts prevent a ratio.

## Track measurements by commit

After downloading the Nightly aggregates, supply one directory per run,
oldest first. Save the JSON array with your release evidence.

```sh
python3 tests/support/gaia-history.py monday/ tuesday/ wednesday/ > history.json
```

Each row includes the commit, settings fingerprint, correct answers out
of 165, weighted tokens per accepted answer, elapsed time and cache share.
The command reads only `summary.json` and `provenance.json`. It uses the
same eligibility checks as the comparison below and fails the entire
export if a run lacks measurements or the settings differ.

The official summary's `performance` section covers the same scored tasks
as `efficiency`. It excludes infrastructure outcomes. The p50 and p95
values use nearest ranks of per-task elapsed milliseconds. Missing timing
suppresses both percentiles. Cache share divides total provider-reported
cached input by total input tokens. A missing split or zero denominator
leaves the share unknown. A shared prompt prefix alone cannot establish
a cache hit.

Use `step_timing` in `summary.json` to compare observed model calls, tool
executions and Worker reconnects across all receipts. Each row gives the
count and nearest-rank p50 and p95 in milliseconds. Incomplete or invalid
intervals count separately. A missing row in the timing store contributes
no sample. Operations can overlap. Their durations cannot be added to
obtain wall time or used alone to infer provider latency.

For a successful run without a verified final reply, `unverified_replies`
counts empty output, missing or ambiguous visible replies, text mismatch
and unavailable browser checks. Older receipts without a reason count as
unknown. Chromium checks for one visible final reply. For Chat Markdown,
it compares the entire rendered tree with Chat’s rendering of the original
output, including link targets, and rejects hidden content. Plain replies
use visible text equality.

For example, the [December 3 scores](2026-12-03-no-computer-scores.csv)
contain 164 scored timings after excluding one interruption. Sorting
`elapsed_ms` gives 60,427 ms at rank 82 and 534,658 ms at rank 156.
Those historical receipts lack a cache split and cannot establish a
cost baseline.

## Compare two first passes

Download the `gaia-validation-aggregate` artifact from each Nightly run.
Extract each into a separate directory containing `summary.json` and
`provenance.json`. Run the comparison from the repository root.

```sh
python3 tests/support/compare-gaia.py baseline/ candidate/
```

The command runs offline. It requires clean commits, matching dataset,
scorer, model endpoint, profile, tools, desktop image, Agent Core version,
concurrency and deadline. It exits with an error for missing usage, retries
or infrastructure gaps. Use both files from the same run in each directory.

The [roadmap](https://github.com/ThinkFlowLab/hyperbot/issues/171) tracks
two targets. `accuracy_target_met` requires at least 149 correct answers.
`cost_target_met` requires at least 30% lower weighted tokens per accepted
answer with no decrease in correct answers. A positive reduction with a
lower score leaves `savings_verified` false. A successful command means
the runs were comparable. Inspect the flags to determine the outcome.

## Pin a Nightly baseline

The score gate reads [baseline.json](baseline.json). The current record
comes from the [December 13 first attempt](https://github.com/ThinkFlowLab/hyperbot/actions/runs/49148717567/job/151190392034).
The absolute score and delivery checks still apply. To reproduce the
record, extract its `gaia-validation-aggregate` into `baseline/` and run
the first two commands. Use a separate candidate for the final check.

```sh
python3 tests/support/compare-gaia.py --pin baseline/ > proposed.json
diff docs/benchmarks/gaia-2023/baseline.json proposed.json
python3 tests/support/check-gaia-gate.py candidate/summary.json proposed.json
```

When the baseline is unpinned, or a complete first pass clears the score
floor with different settings, Nightly also prints the candidate in its log
and job summary. A settings mismatch still fails the gate. Changing the
inference endpoint requires a new reviewed measurement, except
that Nightly accepts the LLMBots gateway route from `#607` against the
pinned direct DeepSeek route for the same `deepseek-flash` model. The score summary
reports mismatches even when usage is incomplete, alongside counts of
failed runs ending with HTTP 524, model timeouts or transport errors. If you cannot download the
artifact, copy the JSON block under **Baseline candidate for review**.
Check that the commit matches the workflow head, that this was the
first scheduled attempt and that the score and usage match the report.
Incomplete telemetry or missing provenance leaves the candidate unavailable.
The job never installs a baseline.

Review the source run and commit, then replace `baseline.json` in a PR.
Link the source run in the PR. The record contains a settings fingerprint,
the measured commit, correct count and total weighted tokens in tenths.
Keep the original aggregate for detailed comparisons.

Nightly requires at least 137 correct answers. It reports any drop from
the measured 143-answer baseline. Higher weighted cost per accepted
answer still fails the gate. Equal ratios pass. Missing files,
incomplete usage or unmatched settings fail the comparison. Passing this
gate alone does not establish either roadmap target.

For the 0.1.21 to 0.1.23 Agent Core upgrade, Nightly also accepts the
0.1.21 baseline, including the exact profile revision in `b6dac42` that
made the previous unlimited tool budget explicit. It also accepts the
LLMBots gateway `https://api-4-agent-ci-infra.llmbots.co/v1` in place of the
pinned `https://api.deepseek.com/`. Other settings, measured score and cost
stay pinned. Savings claims require identical settings.

When up to 16 scored tasks have incomplete usage, Nightly reads the
per-task costs in `scores.csv` beside `summary.json`. The measured tasks
give a lower bound of the run's weighted cost, because the unmeasured tasks
cannot have used negative tokens. If that lower bound already exceeds the
baseline cost per accepted answer, the cost gate fails. Otherwise the run
passes the cost comparison and the summary reports the lower bound. More
than 16 gaps, a missing or inconsistent `scores.csv`, or any other failed
check still leave the comparison unavailable. Pinning a baseline still
requires complete usage.

## Read the release evidence

The release notes use a completed first-attempt GAIA workflow on the
candidate commit. A valid score can come from a failed workflow, for
example when the first pass missed the pinned quality target. Check the
workflow outcome, verified replies, incorrect replies, execution failures
and infrastructure cases separately.

The notes show p95 when all scored tasks have timings. They report unit
cost only for a complete measurement. The comparison uses unrounded costs
and requires the pinned settings. A missing measurement or mismatched
profile leaves the comparison unavailable. The candidate's release checks
and live integration results remain separate.

## Diagnose an interrupted Nightly run

The browser step prints a receipt count, free disk space and available
runner memory at startup, every five minutes and at exit. The observer
counts finalized outcome filenames without opening them. The browser
and audio logs stay in the protected evaluation directory.

If a runner disconnects, use the last count as a lower bound on work
recorded. Receipts can include failed tasks. Even 165 receipts require
the scorer and Chromium delivery checks before reporting a result.
Resource snapshots alone cannot explain a disconnect.

## December 2026 Nightly trend

The four completed first passes below used the pinned validation split
`682dd723` and scorer `9f133d71`, live `deepseek-flash`, four concurrent
Chromium sessions and the no-computer profile with web research, Python
Sandbox and audio transcription. The harness set no per-run deadline.
All 165 cases recorded model usage on each pass. The first three runs
predate cache accounting. Only the fourth has measured weighted cost.

| Start (UTC) | Commit and run | Correct / 165 | Levels 1, 2, 3 | Verified replies | Failed runs |
| --- | --- | ---: | --- | ---: | ---: |
| Dec 10 07:53 | [`cbc34a3`](https://github.com/ThinkFlowLab/hyperbot/actions/runs/48499600285) | 142 | 50, 72, 20 | 162 | 3 |
| Dec 11 09:25 | [`7a516a4`](https://github.com/ThinkFlowLab/hyperbot/actions/runs/48753953264) | 144 | 51, 73, 20 | 165 | 0 |
| Dec 11 18:44 | [`22a5682`](https://github.com/ThinkFlowLab/hyperbot/actions/runs/48850630625) | 137 | 47, 71, 19 | 164 | 1 |
| Dec 13 18:44 | [`d0b77c0`](https://github.com/ThinkFlowLab/hyperbot/actions/runs/49148717567) | 143 | 49, 71, 23 | 163 | 2 |

Extract the four linked `gaia-validation-aggregate` archives in table
order. Compare `scores.csv` against each summary and provenance record.

```sh
python3 tests/support/gaia-stability.py dec10/ dec11-am/ dec11-pm/ dec13/
```

Each run includes separate `by_level` and `by_attachment` counts when the
exports contain both columns. Each dimension covers the same 165 tasks.
Compare each run with the immediately preceding one. Of the previously
correct tasks now missed (`lost`), `lost_failed` counts execution failures.
Subtract it from `lost` to count verified replies that changed to incorrect.
The script rejects mismatched labels, even when row order or group totals
would hide the change. Legacy exports without either column can be compared
with each other for overall totals. No task identifiers appear in the report.

| Commit | Newly correct | Newly incorrect | Median ms | p95 ms | Model calls |
| --- | ---: | ---: | ---: | ---: | ---: |
| `cbc34a3` | — | — | 44,800 | 372,373 | 2,778 |
| `7a516a4` | 10 | 8 | 45,177 | 375,341 | 3,354 |
| `22a5682` | 9 | 16 | 36,604 | 260,566 | 2,786 |
| `d0b77c0` | 18 | 12 | 34,044 | 249,515 | 3,178 |

Changes compare the same tasks to the previous row. The latest run
lost 12 previously correct answers while gaining 18. Latencies
include failed runs. Call counts omit token volume and cache usage,
so these numbers cannot establish savings.

The two-point gain came from levels 1 and 2. The subsequent seven-point
drop included four fewer correct level 1 answers and only one failed run.
These aggregates cannot isolate a code change from model or retrieval
variation. The [December 12 job](https://github.com/ThinkFlowLab/hyperbot/actions/runs/49011852978)
failed without a retained score report. Keep it out of the score series.

### December 13 cost baseline

The first attempt had two failed runs and 20 incorrect delivered answers.
All 165 tasks had complete usage. There were no infrastructure gaps.
The provider reported 123,046,016 cached input tokens out of 126,163,301
(97.53%). The other 3,117,285 input tokens and 1,099,146 output tokens
bring the weighted total to 18,719,324.6, or **130,904.37 per accepted
answer**. The two tasks with at least 100 model calls accounted for
48.43% of weighted tokens. Neither was correct. This observation does
not predict how an earlier stop would affect answers.

The quality target remains six answers away. The cost target requires
at most 70% of the unrounded baseline ratio (about 91,633.06), with
at least 143 correct. No earlier run has comparable weighted usage.

See the [v0.0.1](../../releases/v0.0.1.md#verification-results) and
[v0.0.2](../../releases/v0.0.2.md#verification-results) verification records
for exact-tag coverage. Neither release has a verified first-pass score.

### First-pass regression review for [#310](https://github.com/ThinkFlowLab/hyperbot/issues/310)

Compare each pair separately with `tests/support/gaia-stability.py`. Each
pair covers all 165 tasks. Losses include failures on previously correct tasks.

| Reference | Compared run | Correct | Gained | Lost | Failures among losses |
| --- | --- | ---: | ---: | ---: | ---: |
| [Dec 13 scheduled](https://github.com/ThinkFlowLab/hyperbot/actions/runs/49148717567) | [Dec 14](https://github.com/ThinkFlowLab/hyperbot/actions/runs/49364369403) | 143 → 135 | 11 | 19 | 0 |
| [Dec 19](https://github.com/ThinkFlowLab/hyperbot/actions/runs/50525148502) | [Dec 20](https://github.com/ThinkFlowLab/hyperbot/actions/runs/50664762903) | 143 → 139 | 8 | 12 | 1 |

Intersect the correct rows from the four passes above and the
[Dec 13 manual pass](https://github.com/ThinkFlowLab/hyperbot/actions/runs/49181078797).
Seven of these previously consistent tasks were missed on Dec 14. Two
were level 3 without attachments. Both completed and returned incorrect
answers after 9 and 21 web searches in 138.5 and 176.6 seconds respectively.
Both were correct on Dec 20 after 14 and 12 searches. Search count alone
cannot identify a loop or justify a fixed cutoff. Aggregates cannot
distinguish a missing source from a synthesis or formatting error.

Dec 20 scored 47/53, 74/86 and 18/26 by level. The run used 101,919.02
weighted tokens per accepted answer, below the December cost ceiling.
It fell four answers short of the accuracy target. These measurements
predate the search guidance change. Check both gates on a subsequent
scheduled first pass before attributing any improvement to that change.

## December 3 local no-computer run

The local run on December 3, 2026 scored **129/165 (78.18%)** between 16:27:30 and 17:27:23 China Standard Time. All 165 cases recorded real model calls. The runner recorded 160 successful runs, four failures, and one interruption. Offline rescoring reproduced the original case grades against the pinned GAIA validation split and official scorer. [Sanitized per-case scores](2026-12-03-no-computer-scores.csv)

| Level | Correct | Cases |
| --- | ---: | ---: |
| 1 | 45 | 53 |
| 2 | 65 | 86 |
| 3 | 19 | 26 |
| All | 129 | 165 |

This run used live `deepseek-flash` on the official DeepSeek endpoint, 12 concurrent Chromium sessions, web research and sandbox tools, and local `faster-whisper base.en` for audio transcription. The local profile granted zero computer tools and left the Agent Core iteration limit and per-case wait budget uncapped. The runtime checkout was [`202ac3d`](https://github.com/ThinkFlowLab/hyperbot/commit/202ac3da49f2219535085b9912141a1cf131ea6d).

This is a local development-set result. The retrieval audit found some GAIA answer fields in retrieved material. PR #49 describes the local profile and its one-case smoke on the packaged runner. [PR #49 validation](https://github.com/ThinkFlowLab/hyperbot/pull/49)

## December 1 historical baseline

The December 1, 2026 first pass scored **100/165 (60.61%)** on the official validation split. Offline rescoring reproduced all 165 case grades from the original Hyperbot Chromium receipts using the pinned official scorer.

| Level | Correct | Cases |
| --- | ---: | ---: |
| 1 | 33 | 53 |
| 2 | 50 | 86 |
| 3 | 17 | 26 |
| All | 100 | 165 |

| Run | Correct | Receipts | Measured model calls | Outcome |
| --- | ---: | ---: | ---: | --- |
| [First pass](first-pass-scores.csv) | 100 | 165 | 155 cases | 155 succeeded, 8 timed out, 2 browser harness errors |
| [Browser retry](browser-retry-scores.csv) | 1 | 2 | 2 cases | Both completed; the first-pass score stayed at 100 |

The first pass used live `deepseek-flash` at the official DeepSeek endpoint, web search, and Agent Core attachment reads. Each task had a fresh Chromium context and Hyperbot conversation. The run wait budget was 115 seconds per task. The historical records identify the profile by its capabilities. The exact Hyperbot checkout SHA and concurrency are unavailable for this run.

A separate full Chromium replay on the same dataset and scorer also scored 100/165. All 165 cases in that replay recorded model calls. It had 154 successful runs, 8 timeouts, and 3 interrupted runs.

The pinned [validation dataset revision](https://huggingface.co/datasets/gaia-benchmark/GAIA/tree/682dd723ee1e1697e00360edccf2366dc8418dd9/2023/validation) and [official scorer revision](https://huggingface.co/spaces/gaia-benchmark/leaderboard/blob/9f133d71362e77b3539f1514f31b9c101a545fec/scorer.py) were verified against the downloaded metadata and scorer digest. Use the [local runner commands](../../browser-acceptance.md#official-gaia-validation) to create a new evaluation. Future runs write the model, active tools, runtime budget, concurrency and code revision to their own provenance file.

The runner and baseline were introduced in [PR #16](https://github.com/ThinkFlowLab/hyperbot/pull/16). [PR #38](https://github.com/ThinkFlowLab/hyperbot/pull/38) records an offline replay of web-reader diagnostics. Compare candidate capabilities in separate evaluation directories with matching model, corpus, scorer, concurrency and wait budget.
