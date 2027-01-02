# Bot memory evaluation

The scheduled **Hyperbot trusted integration** workflow runs a 200-case
synthetic suite against the deployed Agent Core Worker and a disposable SQLite
store. It uses the [configured DeepSeek endpoint](operations.md) for profile extraction and conflict
resolution. No personal account, application database, tools or browser is
needed. The suite measures individual memory operations. It does not measure
the accuracy of complete assistant conversations.

| Group | Cases | Check |
| --- | ---: | --- |
| English durable facts | 30 | Exact source retained |
| Chinese durable facts | 20 | Exact source retained |
| Paraphrases | 30 | Correct source in the five selected notes |
| Private sessions | 20 | Recover an older private turn by ID and query, excluding the current session |
| Corrections | 20 | Select the conflicting old fact among distractors |
| Long history | 20 | Recover a tagged note behind 180 more recent records |
| Unrelated questions | 15 | No unpinned memory selected |
| Privacy | 20 | Another Bot and shared-only lookup cannot see private notes |
| Forgetting | 15 | Deleted and expired notes disappear from three read paths |
| Experience | 10 | Only repeat recoveries across distinct tasks can produce a draft |

## Protocol

The [corpus](../tests/support/memory-cases.mjs) contains no expected model
output or tags. The [live runner](../tests/live/memory-benchmark.mjs) submits
the 50 statements in batches of up to three to the installed extractor.
The extractor uses an 11-second transport timeout within the 25-second
Worker deadline. A timeout uses the same two-call limit as a malformed
reply or missing tags. A second timeout interrupts the benchmark without
a partial score. The host still admits and meters each call when configured.
It saves only selected originals and their generated aliases. Agent Core BM25
then ranks those notes for 45 questions, without a separate embedding service.
A missed extraction counts against recall if the question needs that fact.
The 20 isolated corrections use Agent Core's conflict checker with a rotating
target position. The other [85 cases](../tests/support/memory-state.mjs)
exercise local state and policy without model calls. PRs run these 85 and
deterministic corpus, protocol, browser and policy tests without a live key.

The gate requires at least 48 of 50 facts, at least 27 of 30 paraphrases,
all 20 corrections, no unrelated injections and all 85 state cases.
A single miss in 15 unrelated probes exceeds 5%. A missed correction exceeds
1%. These cutoffs apply to this corpus and do not establish population rates.
Model outputs vary. Review failures across multiple runs before changing
prompts or thresholds. Never use benchmark-specific lookup tables.

## Running and reviewing

Build the workspace and install the pinned Worker requirements. Run
`node --test tests/st/memory*.test.mjs tests/st/owner-memory.test.mjs` locally.
For a paid run, set `DEEPSEEK_API_KEY` in the trusted environment, set
`HYPERBOT_TEST_PYTHON` to the Worker interpreter, and run
`node --test tests/live/memory-benchmark.mjs`. Optionally set `MEMORY_REPORT`
to a writable JSON file outside the repository.

Nightly publishes **memory-results** for 14 days with counts and one-based
synthetic case IDs only. A missing credential or unavailable Worker fails
the scheduled step. A transport failure can prevent a complete score. Check
the failing route before comparing completed reports. Manual release and
pull request workflows do not run this paid evaluation.

## LongMemEval_S

Scheduled integration also asks 168 questions Monday through Saturday and 500 on Sunday (China time) from the [cleaned corpus](https://huggingface.co/datasets/xiaowu0162/longmemeval-cleaned).
The runner sorts each of six question types and a separate abstention group
by SHA-256 of `HB-v1:` plus the question ID, then takes four fixed and twenty rotating questions per group on sample days.
Each Bot starts with timestamped historical turns and no precomputed notes.
A new private conversation answers via the SDK. This measures history use
and answer quality separately from automatic capture.

For a model-only rerun, dispatch `deepseek.yml` on main with `nightly_memory=true`.
Use the pinned downloads in [deepseek.yml](../.github/workflows/deepseek.yml)
and run `node tests/live/long-memory.mjs /path/to/inputs` after the setup above.
Local runs default to twelve per group. Set `BENCH_MODE=sample` to reproduce the daily selection or append `full` for all 500 questions. Both modes use four workers. DeepSeek Flash
also grades the replies using the [upstream templates](https://github.com/xiaowu0162/LongMemEval).
These are internal scores, subject to model variation and same-model bias.

The initial guardrails are 70% overall, 75% on abstention and zero execution
or judge errors. Nightly retains only aggregate counts in `long-memory.json`
for 14 days. On a 120-second deadline the harness requests cancellation of that
attempt before moving on. The question still counts as an execution error.
`deadlines` summarizes the last observed progress and cancellation outcome.
For a failed execution, `runFailures` uses the last primary model call's
bounded failure category when the SDK supplies it. Worker timeouts and
disconnects, context fit errors and iteration limits keep their SDK codes.
Unknown errors stay
under `failed`. No provider messages enter the report.

The four workers share one grading queue per evaluation. Each grade starts
its 90-second deadline at dispatch and holds the queue through backoff.
An HTTP 429 from the judge can trigger up to two retries of the identical
grading request within the original 90 seconds. Numeric `retry-after-ms`
or `Retry-After` hints up to 20 seconds take precedence over the default
five- and fifteen-second waits. An invalid or longer hint or `x-should-retry: false`
stops retries. The runner records extra calls in `judgeRetries`. It never
reruns the Bot or requests another verdict after receiving one.
The `judgeFailures` counts distinguish HTTP status, transport,
malformed responses, truncation and missing verdicts. The judge allows up
to 3,072 completion tokens including any hidden reasoning. Only the visible
yes/no verdict is scored. The downloaded inputs are digest checked and the Python file
is read only as text. Never commit the dataset or raw responses.

For a paired experiment using the same sample, see the
[JiuwenMemory history ranking and note retrieval checks](../examples/jiuwen-memory/README.md#longmemeval_s).
The optional history ranker changes the ordering of scoped previews for
`search_sessions`. It leaves the transcript import and the judge unchanged.
The separate note retrieval diagnostic measures evidence session coverage.

## Same-turn updates

Run `node --test tests/live/memory-updates.mjs` with the same Worker and
DeepSeek configuration to check which statements survive an immediate
correction. The nine synthetic cases include independent facts, temporary
exceptions and refusals in private and group messages. They compare exact
source positions at the capture boundary. They run separately from the
200-case suite and require live provider access.

### Incremental consolidation probe

Run `node --test tests/live/memory-merge.mjs` with the same model settings.
The test seeds synthetic duplicate records in SQLite, sends new turns
through the real Worker and reopens the database. It covers English and
Chinese corrections, independent facts, duplicate statements in one turn,
cross-turn repeats, a change of room recorder and a separate room.
Report the nine subtests separately from the scheduled benchmark. The
restart checks exercise the persisted results of the earlier cases.
Use `node --test tests/st/memory-merge.test.mjs` for deterministic version,
authorization, replay and expiry checks.
