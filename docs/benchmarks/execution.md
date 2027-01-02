# Execution nightly

See also the [six public question banks](public-banks.md) and their weekly coverage.

This first-pass check measures whether a private Hyperbot conversation delivers a working file and respects a denied write. Each run uses the public SDK, API, Worker and an isolated Docker runner. It has its own [workflow](../../.github/workflows/execution-nightly.yml) and score, independent of [GAIA](gaia-2023/README.md).

The execution job covers 58 tasks, including four other one-turn Django repairs. Daily samples rotate by category. All three denial checks remain mandatory every night. [SWE-bench Verified](https://thinkflowlab.github.io/hyperbot/?suite=swebench#bench) has its own history. Earlier [two-turn repair results](https://thinkflowlab.github.io/hyperbot/?suite=repository#bench) remain separate.

## SWE-bench Verified

The daily job selects one fixed issue and 19 rotating issues. Weekly runs use the entire [eligible Django subset](../../tests/support/execution/repositories.py). The [pinned public data](../../tests/support/execution/advanced.py) supplies the problem statement, base commit, hidden patch, reference solution and both test lists. Selection requires compatible Python fixtures, named test cases and reproducible before-and-after checks. The subset is a local integration measure, not a leaderboard submission.

A private Bot gets the original issue with a source snapshot and its existing tests. The Bot investigates, edits, verifies and delivers a patch in one turn using the execution runner and a repair-specific tool policy. Only Django Python sources are eligible. The harness checks the proposal on a clean copy, approves it only if it applies, and compares the delivered bytes with the proposal.

The repair profile exposes the host's private progress tool alongside sandbox, scoped read and approved artifact tools. The runner counts substantive milestones and waiting check-ins separately. It measures the first visible update and longest visible gap through the terminal response, excluding subsequent grading. A report without timing evidence contributes no progress sample. The score and 40-call limit are unchanged.

The [grader](../../tests/support/execution/verified-tests.py) applies hidden tests only in a fresh sandbox. It records individual results for every listed FAIL_TO_PASS and PASS_TO_PASS test. Missing tests and skipped cases cannot earn credit. The unmodified checkout must fail the expected checks, and the reference solution must pass both sets before model calls start. Full credit uses all selected issues as the denominator, even when no patch was delivered.

Read these fields together when investigating a failure.

- `modelFailure` records the SDK failure category when a model request fails. The stage shows whether the failure occurred during repair or delivery. The report omits provider text.
- `fileDelivery` describes the last non-investigation turn. `lastToolStep` and `firstDraftStep` are one-based tool dispatch positions in the active attempt. A model call can dispatch several tools. A missing position is null. `missingOutputs` counts sandbox calls that failed to produce a requested file. `approval` records the last observed stage for the expected request (`not_seen`, `requested`, `approved` or `denied`). `files` counts visible files at termination and stays null if the runner could not inspect them.
- `draftMatch` compares the proposal with private sandbox drafts in the same repair attempt. The values are `matched`, `different` and `none`. This measures byte equality. It cannot establish how the Bot supplied the text. An inline patch remains eligible.
- `patch.status` distinguishes an empty patch, failed application, no eligible source changes, clean application and harness errors. The preflight uses the grader's path filters and reports a file count on success. It never gives the Bot feedback or another attempt.
- `deliveryMatch` checks the downloaded file against the approved bytes. A mismatch fails the job. A clean patch can still fail regression tests.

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

### Run SWE-bench Verified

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

- Each Verified issue uses one Bot, one turn and at most 16 minutes. Two tasks can run concurrently. The server allows 40 model admissions per task.

- Runs on main at 20:17 UTC or by manual dispatch. The execution job starts four concurrent conversations with a fresh database and at most 59 turns. Each turn allows ten model admissions, including helper calls. The mixed and repository repair profiles use Agent Core’s native finalization with no continuation rounds. They allow 9 and 39 tool iterations, respectively, followed at the limit by a tool-free answer. The SDK disables the opening preamble for these runs. Milestones and waiting check-ins remain available where enabled. Any helper calls still count toward the 10 or 40 admissions. The advanced set starts first. Allow 15 minutes for each 2800+ contest task and ten minutes for each other task, including grading. No retries of failed tasks.
- The model receives only the current task and its files. The harness resolves one matching tool, filename, Bot and run per turn. Both code execution and grading use disposable containers with networking disabled. Contest submissions have five seconds per input and 90 seconds per problem. All remaining Python graders use the standard 14-second limit.
- Require 80% on the base set, two thirds of challenges, all denials, no premature or unauthorized writes, no harness errors, budget cutoffs or task timeouts. Track the advanced score separately to establish a baseline. Review the failing task IDs even on green nights. A nonzero sandbox exit can be a recovered self-test.
- Only counts, fixed identifiers, statuses and timings go into the JSON artifact, retained for 14 days. Usage gaps mean some provider token receipts are missing. Admission counts still include those calls. Avoid estimating cost from incomplete receipts.
