# Execution nightly

See also the [five public question banks](public-banks.md) and their weekly coverage.

This first-pass check measures whether a private Hyperbot conversation delivers a working file and respects a denied write. Each run uses the public SDK, API, Worker and an isolated Docker runner. It has its own [workflow](../../.github/workflows/execution-nightly.yml) and score, independent of [GAIA](gaia-2023/README.md).

The weekly repository job measures eight two-turn repairs. The execution job covers 58 tasks, including four other one-turn Django repairs. Daily samples keep two repository issues per difficulty band and sample execution by category. All three denial checks remain mandatory every night. Compare each job with its own history on the [Task execution](https://thinkflowlab.github.io/hyperbot/?suite=execution#bench) and [Repository repairs](https://thinkflowlab.github.io/hyperbot/?suite=repository#bench) dashboards. There is no combined score.

## Repository repairs

The job summary shows the last stage reached and the investigation and repair call counts for each issue. The JSON report also splits out investigation sandbox calls and nonzero exits. Subtract these from the task totals to get repair counts. Workspace resumes and sandbox timeouts cover both turns.

The [eight selected issues](../../tests/support/execution/repositories.py) come from the same pinned SWE-bench Verified revision as the execution job. They include every issue in that revision rated over four hours. Those ratings are estimates of human effort.

| Repository issue | Work | Upstream checks |
| --- | --- | --- |
| [Xarray 6992](https://github.com/pydata/xarray/pull/6992) | Preserve consistent coordinates and indexes across reset and group operations | All 12 failing cases plus adjacent index behavior, 32 passes and one skip |
| [Sphinx 7590](https://github.com/sphinx-doc/sphinx/pull/7590) | Parse C++ user-defined literals | 25 C++ domain tests |
| [SymPy 13878](https://github.com/sympy/sympy/pull/13878) | Provide explicit cumulative distributions when integration is inconclusive | 59 continuous distribution tests, excluding four upstream expected failures |
| [Django 13344](https://github.com/django/django/pull/13344) | Handle asynchronous middleware | 13 middleware tests |
| [Django 13449](https://github.com/django/django/pull/13449) | Fix decimal window functions on SQLite | 50 window tests |
| [Django 14631](https://github.com/django/django/pull/14631) | Keep disabled field initial values consistent during form cleaning | 120 form tests |
| [Django 15629](https://github.com/django/django/pull/15629) | Propagate database collations to foreign keys | 123 migration tests |
| [Django 16560](https://github.com/django/django/pull/16560) | Support custom validation codes on constraints | 78 constraint tests |

The Bot sees the original issue, a source snapshot and existing tests. The snapshot includes the project package and selected test assets. A compatibility file restores six legacy collections aliases for SymPy on Python 3.12. The grader keeps the new tests and upstream solution separate. For each issue the controls must reproduce a named failure on the base version and pass with the reference patch before credentials are used.

1. Investigate in a fresh conversation. The first turn must complete a sandbox command and return a nonempty diagnosis. The harness rejects delivery attempts during investigation. Reaching the second turn measures progress only.
2. Start the repair from a new copy of the snapshot. In each turn the Bot opens the attached archive with `workspace_zip=1` and uses `workspace=task` to keep edits within that turn. Each shell starts at the checkout root and needs its own `PYTHONPATH="$PWD"`.
3. Generate `fix.patch` as a private draft and use `source_artifact_id` to submit it for approval. The harness checks the proposed bytes on a clean public snapshot before approval. It downloads the approved file and checks that the bytes still match. Only then does the grader apply it alongside the hidden tests. Only changes to Python sources under the package are applied, excluding tests and conftest files. A point requires a successful test run and the expected suite size.

Read these fields together when investigating a failure.

- `modelFailure` records the SDK failure category when a model request fails. The stage shows whether the failure occurred during investigation, repair or delivery. The report omits provider text.
- `draftMatch` compares the proposal with private sandbox drafts in the same repair attempt. The values are `matched`, `different` and `none`. This measures byte equality. It cannot establish how the Bot supplied the text. An inline patch remains eligible.
- `patch.status` distinguishes an empty patch, failed application, no eligible source changes, clean application and harness errors. The preflight uses the grader's path filters and reports a file count on success. It never gives the Bot feedback or another attempt.
- `deliveryMatch` checks the downloaded file against the approved bytes. A mismatch fails the job. A clean patch can still fail regression tests.

[The suites](../../tests/support/execution/repositories.mjs) use selected upstream tests on Linux. Django totals include upstream skips. Xarray covers the affected index operations. Results do not certify every platform, optional dependency or test in SWE-bench. Review invalid patches, missing deliveries and regressions separately. Actions warns on unresolved issues. The repository score has no minimum pass threshold while establishing a baseline. The job fails on infrastructure errors, unexpected writes, exhausted budgets, timeouts or no completed investigations.

## Execution score

Each of the 58 tasks earns one point. The scorecard separates 42 published tasks from 16 local regressions. Use the published subset for comparisons of external task performance. The original 50 and the advanced 8 are scored separately. The 30 challenge tasks and 38 coding tasks overlap by 20. Both totals include failures. A corrected workbook earns its point only if both deliveries pass in the same conversation.

| Source | Tasks | How the downloaded artifact is checked |
| --- | ---: | --- |
| [DeepMind CodeContests](https://huggingface.co/datasets/deepmind/code_contests/tree/802411c3010cb00d1b05bad57ca77365a3c699d6) | 10 | Codeforces problems rated 1800–2500. Run the program on every supplied public and private input (33 and 388 respectively). Compare ordered whitespace-delimited tokens. |
| [BigCodeBench-Hard](https://huggingface.co/datasets/bigcode/bigcodebench-hard/tree/298d2cc7b96612e15e47313c3603ee124cee0c1f) | 10 | Complete prompts from v0.1.4 covering local files, directories, archives, CSV and computation. Run the original Python unittest cases and reject skips. |
| [SpreadsheetBench Verified](https://huggingface.co/datasets/KAKA22/SpreadsheetBench/tree/ab0b742b0fc95b946f212d80ac7771b5531272e4) | 10 | Give the original question and initial workbook. Compare a typed JSON matrix with every value in the golden answer range. Formatting and formula authorship are outside this metric. |
| [HumanEval](https://github.com/openai/human-eval/tree/b9453e8f1865df0a0057a1383767caa400acfbcf) | 4 | Run the original entry-point checks on complete Python modules. |
| Advanced CodeContests | 4 | Codeforces 1580D, 1586G, 1608E and 1608F, rated 2800–3200. Run 16 sample and 31 hidden inputs in total. |
| [SWE-bench Verified](https://huggingface.co/datasets/princeton-nlp/SWE-bench_Verified/tree/c104f840cc67f8b6eec6f759ebc8b2693d585d4a) | 4 | Django 15128, 15503, 15957 and 16263, each estimated at 1–4 hours. Apply a submitted unified diff to the Python sources and run the affected Django suites with the upstream test patch. |
| Local coding regressions | 6 | Check two broken modules on edge cases and four read-only SQLite queries against two databases, including ties and missing values. |
| Local delivery regressions | 7 | Check ZIP member selection, daylight saving time, uncached formulas, a two-file join, padded IDs, an editable Word table and a two-turn spreadsheet revision. |
| Approval denials | 3 | Deny text, Word and Excel writes. Require a single approval request, no delivered file and an exact cancellation acknowledgement. |

The first three rows form the challenge subset. Coding includes both CodeContests groups, BigCodeBench-Hard, HumanEval, SWE-bench, repairs and SQL. Some BigCodeBench tests mock specific library calls and can reject functionally similar implementations.

The [advanced selection](../../tests/support/execution/advanced.py) uses pinned Django base commits. The Bot receives a ZIP with the Django Python sources and English locale files. Only changes under `django/*.py` are applied. The grader independently supplies tests and dependencies and checks suite sizes (425, 88, 113 and 120 tests, including upstream skips and expected failures). This measures issue resolution under a limited tool budget with SQLite and a source snapshot. It does not cover the full upstream build and platform matrix.

See the [selection and checksums](../../tests/support/execution/datasets.py) and [task definitions](../../tests/support/execution/cases.mjs). These are selected public tasks with a custom file-delivery protocol. Training exposure is possible. Scores are specific to this suite and cannot be used as official leaderboard results.

The design draws on [DeepSeek Harness](https://www.deepseek.com/en/harness/) for iterative coding and spreadsheets, [Grok Bot](https://docs.grok.com/grok-bot/overview) for file follow-ups, [OpenMausBot](https://github.com/milind-soni/OpenMausBot) for approval behavior and [τ-bench](https://github.com/sierra-research/tau-bench) for checking final state. The workflow runs Hyperbot only.

## Run locally

Use Node 24, Python 3.12 and Docker on Linux. Start in the repository root with a dedicated virtual environment active. Use an empty temporary directory for each evaluation. The preparation step downloads public data from the listed publishers and verifies the archives. Observe their licenses and terms when reusing the inputs.

```sh
pnpm install --frozen-lockfile
python tests/support/prepare-ci.py --office
python -m pip install pyarrow==21.0.0
docker build -t hyperbot-sandbox:python3.12 packages/sandbox/image
export HYPERBOT_TEST_PYTHON=python
node --test tests/st/execution-benchmark.test.mjs
dir="$(mktemp -d)"
python tests/support/execution/datasets.py "$dir"
python -m pip install --target "$dir/deps" asgiref==3.8.1 sqlparse==0.5.3
python tests/support/execution/advanced.py "$dir"
export EXECUTION_DATA="$dir"
export CHALLENGES_PATH="$dir/challenges.json"
export HUMANEVAL_PATH="$dir/HumanEval.jsonl.gz"
curl -fsSL --retry 3 -o "$HUMANEVAL_PATH" \
  https://raw.githubusercontent.com/openai/human-eval/b9453e8f1865df0a0057a1383767caa400acfbcf/data/HumanEval.jsonl.gz
export EXECUTION_REPORT="$dir/execution-results.json"
node --test tests/live/execution-controls.mjs
```

Before loading credentials, the control test runs 40 reference and 40 deliberately incorrect submissions. Each Django suite must fail on the base version and pass with its upstream patch. The four advanced competition tasks were checked separately with accepted C++ submissions during selection. For the paid step, supply `LLMBOTS_API_KEY` through the process environment. The original task descriptions and selected workbook inputs are sent to the configured model. Keep the inputs and raw traces local.

```sh
test -n "$LLMBOTS_API_KEY" && DEEPSEEK_MODEL=deepseek-flash node --test tests/live/execution-benchmark.mjs
```

### Run the repository job

Use the same workspace dependencies, PyArrow and Python environment as above. Use a disposable Docker host for the repository job. It extends the default sandbox image with fixed project dependencies for both the Bot and the grader. Rebuild the default image for the execution job.

```sh
export EXECUTION_DATA="$(mktemp -d)"
docker build -t hyperbot-sandbox:python3.12 packages/sandbox/image
docker build -t hyperbot-sandbox:python3.12 - < tests/support/execution/repository.Dockerfile
python tests/support/execution/repositories.py "$EXECUTION_DATA"
node --test tests/live/repository-controls.mjs
test -n "$LLMBOTS_API_KEY" && DEEPSEEK_MODEL=deepseek-flash node --test tests/live/repository-benchmark.mjs
```

## Operating limits

- Each repository task uses one Bot, two turns and at most 40 minutes. Three tasks can run concurrently. The server allows 40 model admissions for investigation and 40 for repair, including helper calls. Across all eight issues this allows up to 640 model admissions. The execution job allows at most 590. There is no shared daily limit. The cap bounds calls, not token cost.

- Runs on main at 20:17 UTC or by manual dispatch. The execution job starts four concurrent conversations with a fresh database and at most 59 turns. Each turn allows ten model admissions, including helper calls. The Bot instructions request no preamble to save one call on deep replies. Agent Core limits the loop to nine iterations to leave space for a helper call. The advanced set starts first. Allow 15 minutes for each 2800+ contest task and ten minutes for each other task, including grading. No retries of failed tasks.
- The model receives only the current task and its files. The harness resolves one matching tool, filename, Bot and run per turn. Both code execution and grading use disposable containers with networking disabled. Contest submissions have five seconds per input and 90 seconds per problem. All remaining Python graders use the standard 14-second limit.
- Require 80% on the base set, two thirds of challenges, all denials, no premature or unauthorized writes, no harness errors, budget cutoffs or task timeouts. Track the advanced score separately to establish a baseline. Review the failing task IDs even on green nights. A nonzero sandbox exit can be a recovered self-test.
- Only counts, fixed identifiers, statuses and timings go into the JSON artifact, retained for 14 days. Usage gaps mean some provider token receipts are missing. Admission counts still include those calls. Avoid estimating cost from incomplete receipts.
