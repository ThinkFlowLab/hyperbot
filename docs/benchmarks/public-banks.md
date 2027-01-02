# Public question banks

[Execution Nightly](../../.github/workflows/execution-nightly.yml) runs a sample at 04:17 China time Monday through Saturday and replaces it with a full pass on Sunday. Manual runs on main default to a sample. Choose **full** for the weekly plan. A full pass covers every eligible ID in these pinned banks. The smaller environments intentionally exclude unsupported tools, domains and services. These are Hyperbot integration results on original questions, separate from leaderboard submissions and the adapted long-horizon regression fixtures.

| Bank | Daily fixed + rotating | Full | Environment and score |
| --- | ---: | ---: | --- |
| [τ²-bench](https://github.com/sierra-research/tau2-bench) | 2 + 24 | 40 | Telecom test split, solo ticket, policy and simulator tools, upstream Gym reward of 1 |
| [AppWorld](https://github.com/StonyBrookNLP/appworld) | 3 + 69 | 168 | test_normal, persistent offline Python, all AppWorld evaluator tests must pass |
| [Terminal-Bench 2.0](https://github.com/laude-institute/terminal-bench-2) | 20 | 20 | Offline Python 3.12, GCC, Git and Vim with upstream inputs and pytest checks. The task container has no network. |
| [MCP-Atlas](https://huggingface.co/datasets/ScaleAI/MCP-Atlas) | 20 | 20 | Original local CSV and graph problems. Pinned filesystem and memory MCP servers handle reads. Offline Docker supplies shell and Python in place of remote code services. DeepSeek Flash judges each published claim using binary coverage. All claims must pass. |
| [AssistantBench](https://huggingface.co/datasets/AssistantBench/AssistantBench) | 1 + 19 | 33 | Public development split, native Hyperbot web search and page reader, [BrowserGym question scorer](https://github.com/ServiceNow/BrowserGym/tree/2706238abbbb9793cd55193b3417aae207979128/browsergym/assistantbench). Report mean accuracy on graded answers and full credit separately. |
| [LoCoMo](https://github.com/snap-research/locomo) | 8 + 137 | 1,986 | All five QA categories, named text turns and available image captions in private histories, upstream token F1 including abstention. Report mean F1 separately from perfect scores. |

The schedule fixes the first IDs for regression checks and advances a circular window over the remainder. LoCoMo orders question IDs by SHA-256. Both plans split the selected IDs into disjoint shards after rotation. The daily plan runs 303 questions. Terminal-Bench and MCP-Atlas use all 20 eligible questions every day to meet the sample minimum. The weekly plan runs all 2,267. [SWE-bench Verified](execution.md) runs separately. A missing shard fails publication checks while preserving partial counts. Retry the entire workflow to regenerate a complete report in the new attempt.

The public matrix runs at most two shards concurrently. Each uses up to
two model sessions alongside the execution and SWE-bench jobs. For a manual
daily sample, dispatch execution with `full=false`, GAIA with `sample=true`
and DeepSeek acceptance with `nightly_memory=true` on main. Stagger the
workflows when they share capacity. GAIA defaults to full validation when
dispatched without inputs.

## Search availability

GAIA Nightly and each AssistantBench shard first request a public documentation source using the same native DeepSeek search provider as the benchmark. This infrastructure check has no score. The model gateway and the search service use separate credentials. Text-only model replies, empty results and failed requests stop the run before evaluation.

A GAIA run with search errors and no working searches cannot become a baseline. AssistantBench withholds scores for incomplete samples, environment or scoring failures, or a recorded search outage without a successful page fallback. Raw case outcomes remain available for diagnosis. Use the same dataset selection, provider and model configuration for comparisons.

## Reading progress and completion

The simulator profiles allow the environment bridge, progress reports and result paging. A local shell would change a different filesystem than the one the verifier checks. The harness automatically approves simulator actions only. A blocked request stays in the planned denominator. The simulator bridge waits up to 180 seconds for a reply. Its scoped host deadline includes five seconds for delivery. Individual command limits and the overall task budget still apply. An unknown write outcome must stop the run without a retry.

Terminal-Bench drains both output streams and returns the first 9,800 bytes with a truncation notice when needed. A long preview cannot close the command's pipe early. At the 40-second deadline the harness sends SIGKILL to the foreground command group. This avoids late writes by children that ignore SIGTERM. Docker init reaps orphaned children. A killed command may already have written partial state. AppWorld uses the local simulator's cell outcome. Python variables persist across commands. Each authenticated API call needs the corresponding app's access token, even after a successful login. The simulator instructions explain how to reuse the login result without printing credentials. An exception, rejected command or call after completion supplies a diagnostic and earns no action credit. The AppWorld instructions direct the agent to read the simulator clock for relative dates and submit numeric answers as numbers. The harness passes answers to AppWorld unchanged.

The runner samples the SDK every 650 ms. It keeps distinct observed timestamps for substantive updates, including replacements, and excludes check-ins from milestone coverage. The per-case artifact records automatic check-ins separately in `checkins`. Use `longestProgressGapMs` for milestones and check-ins together. The runner also reads timestamps of non-null output deltas from that run. It records distinct stream timestamps in `streamUpdates` as a count. Only `firstVisibleMs` and `longestVisibleGapMs` include all three kinds of update. Older reports without the stream count exclude streaming text. A gap between milestones can include several check-ins. Time starts at message submission and ends when the runner observes termination or stops waiting. This includes simulator latency and excludes grading. A silent run contributes its whole observed duration to the longest gap. The median first update uses only tasks that reported. Inspect coverage alongside this median. A progress event may be a blocker and does not imply success.

**Passed after continuation** counts full-credit tasks among those that entered another round without human help. Check this alongside the number that continued. A high continuation rate alone can also indicate that many tasks used the entire budget. Older reports without timestamps retain their original scores and have no timing estimates.

The simulator passes the original response to the execution host. The
host applies its normal retention limit and exposes paged results through
`read_tool_result`. A provider failure on the last tool-free call takes
precedence over a generic iteration limit in the failure counts.

## Reproduce a shard

After the usual Worker setup and build, use Python 3.12, Node 24 and Docker on Linux. Export the gateway credential as LLMBOTS_API_KEY only after installing dependencies. Review upstream dataset terms first. AppWorld downloads its data using its own installer.

```bash
export OFFICIAL_ROOT="$(mktemp -d)" TRACK=locomo
bash tests/support/official/setup.sh
# Load LLMBOTS_API_KEY from the local secret store.
COUNT=32 FIXED=8 OFFSET=0 DEEPSEEK_MODEL=deepseek-flash node tests/live/official.mjs
```

A fresh private Bot handles each question. AssistantBench needs `DEEPSEEK_API_KEY` for the search provider in addition to the inference gateway key. It uses the personal profile with web tools and no simulator. Only the original task goes to the Bot. References stay in the scorer. If all searches are unavailable and no page was successfully read, the run records a provider error and excludes the answer from mean accuracy. The dashboard withholds AssistantBench scores for incomplete samples, search provider outages, and runs where page reads were unavailable with zero successes. Before scoring, both AssistantBench and GAIA require a sourced search and a successful Worker extraction from the Python documentation or its Wikipedia fallback. In a proxy-only environment configure the Worker's trusted `HYPERBOT_WEB_PROXY` and exact `HYPERBOT_WEB_PROXY_HOSTS` for permitted HTTPS destinations, including a probe host (`docs.python.org` or `en.wikipedia.org`). The reader ignores ambient HTTP proxy variables. A passing probe does not guarantee access to every source. The blind test split is excluded. Other non-memory tasks use a scoped simulator bridge. The harness approves only that bridge, counts other requests for user input as blocked and cancels runs at the deadline (120 seconds for memory, 600 seconds for action tasks). LoCoMo uses the application profile and the existing LongMemEval history importer. Only substantive progress events count. Calls and tokens describe the tested agent and exclude MCP grading. Raw questions, answers, simulator files and traces stay out of artifacts. The public-first-pass artifact keeps numeric case indices, outcomes and bounded telemetry. Clean up the private data directory after use.

A search can return useful sources and still skip queries. `searchBudgetExhausted` counts affected calls once, including `partialBudgetCalls` where some queries were admitted. `omittedQueries` counts individual omissions. Keep these separate from provider outages.

## Compare retrieval budgets

Dispatch [AssistantBench research budgets](../../.github/workflows/research-budget.yml)
on main to compare 12 queries and 16 pages with 24 queries and 32 pages.
These are per-run limits on distinct lookups. A single tool call can request
several queries or pages. Each arm uses the same provider, reader and 33 public
development questions. Compare the first attempt by case index, including mean
accuracy, full credit, exhausted budgets, calls, tokens and latency. Check for
missing scores and service failures before interpreting differences.
If an attempt times out, the runner requests cancellation and records the
available search and page counters without assigning a score. A missing counter
means the evidence was unavailable. Do not substitute zero. Include timeouts
when reporting usage and coverage. Compare scores on indices graded in both
arms and report how many were excluded.
The two diagnostic artifacts expire after two days and do not enter Nightly
history. Dispatching the study leaves the default profile unchanged.
