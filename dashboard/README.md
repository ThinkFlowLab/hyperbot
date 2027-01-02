# Hyperbot CI Dashboard

Hyperbot hosts its CI dashboard on this repository's GitHub Pages site. The Actions workflow builds it from a pinned, MIT-licensed [Agent CI Dashboard](https://github.com/agent-CI-Infra/dashboard) revision. It reads public repository and Actions data with the build job's repository token.

1. In this repository, set **Settings → Pages → Build and deployment → Source** to **GitHub Actions**.
2. Run **Hyperbot Dashboard** from `main` for the first publish.
3. Use the deployment URL from that run, then open **Bench** for the latest official GAIA validation score and recent runs. The **CI** tab keeps GAIA nightly, execution nightly and trusted integration in the **Daily** lane. The quality gate also shows the score when GAIA nightly publishes a gate report.

The site refreshes after main-branch CI, trusted integration, execution nightly and GAIA nightly runs, and hourly for Issue and PR updates. The dashboard UI is in English, and the Timeline tab and the Overview 14-day lane chart have been removed; CI runs grouped by lane remain on the CI tab. The E2E tab shows Chat and Task browser test results with elapsed time measured around each suite. The ST tab shows sandbox and desktop system test results.

The third patch, `nightly-evidence.patch`, controls how the site presents recent runs. The overview reads the latest attempt for each execution job. A missing score stays unavailable even if a previous run scored. The CI page lists the latest completed scheduled integration and GAIA gate reports separately and links to both runs. A missing report is unknown. The lane chart pages through each workflow back to the first local midnight in its 30-day window, up to 40 pages per workflow. Partial collection is labeled. Workflow health uses a separate recent sample. Release validation matches the release candidate workflow by full commit SHA.

The E2E tab also shows the last seven UTC days of reported HX and HB scenarios from scheduled trusted integration runs. Product and SDK fixtures, real Linux desktops and live model checks are labeled separately. The last reported result per scenario per day counts once. Missing and skipped results do not enter the pass rate. The collector uses the joined product and SDK reports to avoid counting the same case again in Chat or local reports.

Coverage lists linked test suites separately from V8 measurements. The build checks the local checkout for colocated suites, direct workspace imports and known Python and dynamic plugin entry points. Expand a file count to inspect the evidence. This scan cannot prove that code ran or find every indirect dependency. A missing link or measurement is unknown. Measured 0% means the report included executable lines with no hits.
Coverage uses the LCOV report from successful unit and SDK system tests on `main`, scoped to the JavaScript files under `packages/**/dist/` included by V8.

The nine public banks in the daily sample cover 590 questions across three workflows. The weekly pass covers 2,961. Both counts exclude the mixed execution bank and product regression checks.

Nightly Bench separates daily samples from weekly full runs in the latest 12 scheduled workflow runs. The dashboard workflow applies the base patch first, then `benchmark-rotation.patch` against the same pinned upstream tree. After reruns only the latest attempt qualifies. Missing artifacts have no score.

| Family | Daily selection | Sunday in China |
| --- | --- | --- |
| Long tasks and tools | τ² 26, AppWorld 72, MCP-Atlas 20 | 40, 168, 20 |
| Memory and context | LongMemEval_S 168 across seven categories, LoCoMo 145 | 500, 1,986 |
| Research and reasoning | GAIA 2023 validation 99, AssistantBench 20 | 165, 33 |
| Engineering and delivery | Terminal-Bench 20, SWE-bench Verified 20, category samples from the execution bank | 20, 29, 58 |
| Product regression checks | Two adapted long-horizon fixtures per domain on each arm, 13 GAIA-inspired browser checks, 72 synthetic memory checks | 15 per arm, 90, 115 |

Public task performance and product regression checks serve different decisions. Keep the 42 published execution tasks separate from the 16 local delivery, coding and approval checks. The adapted long-horizon suite compares continuation on and off, duplicate writes, steering, recovery and progress. GAIA-inspired browser tests cover product interactions. Each daily sample rotates one case per interaction type, including clarification and denial. The ten standalone reasoning prompts remain available locally. Synthetic memory keeps all 50 capture inputs as prerequisites for recall. The 85 deterministic state cases run in unit CI only.

The six public banks show the median time to the first substantive update, the longest silent interval and the number of full-credit tasks after automatic continuation. Simulator approvals are automatic. Check-ins do not count as results. When the report also records visible timing, the dashboard displays the median first visible update and the maximum gap including check-ins.

Use the [bank guide](../docs/benchmarks/public-banks.md) for eligible splits and scoring differences. No combined score across suites is calculated.

**Task execution**, **SWE-bench Verified**, and **Long-horizon tasks** (τ²-bench, AppWorld, and Terminal-Bench 2.0) show separate scores from the latest 12 scheduled `execution-nightly.yml` runs on the default branch. Each refresh reads existing `execution-first-pass`, `swebench-first-pass`, and `long-horizon-first-pass` artifacts, including runs before the dashboard integration (missing reports render as pending/dashes). Long-horizon tasks surface overall pass rate, per-track breakdown, `continuation-on` vs `continuation-off` comparison, average continuation rounds, duplicate writes, and progress quality. History shows local time and links to each run and commit. After a rerun, only reports from the latest attempt qualify. Missing or expired reports appear as dashes. The [suite guide](../docs/benchmarks/execution.md) explains the overlapping subsets.

The **CI** tab displays Hyperbot's `L0–L5` tier model and PR vs merge-queue split: ordinary pull requests run fast `L0–L1` checks (add the `full-ci` PR label for full `L0–L3` on a PR), while the **Merge Queue** (`merge_group`) and `main` pushes run the full `L0–L3` gate summarized by `Hyperbot required checks`. Nightly workflows cover `L4` trusted integration and `L5` GAIA/execution benchmarks; release runs cover `L5` release verification.

The **E2E** and **ST** tabs also surface the repository's `UT / ST / E2E-server / E2E-client / DFX` test taxonomy and `L0–L5` tier counts from `tests/support/test-catalog.json`.

Edit `board-config.json` to change how Hyperbot workflows are classified. `hyperbot-dashboard.patch` adds Hyperbot's reports and English UI to the upstream view. To update the upstream, change its pinned commit in `.github/workflows/dashboard.yml`, rebase the patch onto that revision, and check the pull request's Dashboard build before deploying.

The fourth patch, `swebench.patch`, gives the Verified Django subset a separate series. Verified reports with progress telemetry show how many timed issues had substantive updates and how long users waited with and without check-ins. Earlier artifacts omit those metrics. The old two-turn repository series remains accessible at `?suite=repository#bench`. Scheduled histories include only scheduled runs on the default branch.

The fifth patch, `dispatch.patch`, adds [Latest manual](https://thinkflowlab.github.io/hyperbot/?mode=manual&suite=swebench#bench). It shows the latest default-branch dispatch of each of `execution-nightly.yml`, `gaia-nightly.yml` and `deepseek.yml`. Each suite links to its run and commit. The first attempt can show completed artifacts while other jobs are queued. For retries, the collector waits until the run finishes and filters out stale artifacts. Dispatches can use different commits and sample sizes. They never enter scheduled trends. For a daily comparison use `full=false`, `sample=true` and `nightly_memory=true` respectively. A DeepSeek dispatch without memory checks has no memory score. The desktop browser fixture is available through scheduled integration.

The schedule defines the comparison group even when the daily selection covers every eligible task. Terminal-Bench and MCP-Atlas each select 20 of 20 tasks on both schedules. A weekly report must select the entire eligible bank.

### Group chat

The final patch, `group-chat.patch`, adds two public benchmarks to execution nightly. Both run via the group SDK. Select **Group chat** in Nightly Bench, then the daily, weekly or manual view. A failed or incomplete run with no report stays unscored. Daily samples rotate. Sunday runs cover both complete banks. These adapted scores remain separate from the other suites.

| Source | Daily | Weekly | Interpretation |
| --- | ---: | ---: | --- |
| [Social AI Ambient Bench](https://huggingface.co/datasets/text-ai/social-ai-ambient-bench/tree/5efda0b267d6bd5ecae74cbe1141a66f64495661) (text-ai, Apache 2.0) | 30 | 1,212 | Half the daily scenarios require a response somewhere. Replay each human turn with its speaker name in an isolated two-Bot room. Any delivered Bot message counts as speaking. All decisions must match to pass the scenario. The dashboard also reports macro F1, false interruptions and missed interventions. |
| [GroupMemBench](https://github.com/UCSB-NLP-Chang/GroupMemBench/tree/461f00c3e8a1a4a3a2ed5814b729014502c4702f) (UCSB-NLP-Chang, data [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/), code MIT) | 30 | 715 | Sample five questions per type daily, covering each domain and rotating the extra question across domains. Run every question weekly. Use the original BM25 top ten passages with a fresh answering Bot and a separate same-model judge in a different room. This measures retrieval-assisted QA. It does not evaluate native memory ingestion. |

Weekly evaluation splits Ambient by scenario into 24 shards and GroupMemBench by domain into four. The aggregator rejects missing shards, duplicate IDs and incomplete totals. The workflow pins both revisions and verifies the Ambient file digest. It runs one selected public case with a loopback provider before live inference. Temporary shards include public case IDs. Dashboard reports contain aggregate counts only. Scores reflect Hyperbot routing, the selected subsets and the configured model, so direct comparisons with upstream leaderboards are inappropriate.
