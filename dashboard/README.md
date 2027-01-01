# Hyperbot CI Dashboard

Hyperbot hosts its CI dashboard on this repository's GitHub Pages site. The Actions workflow builds it from a pinned, MIT-licensed [Agent CI Dashboard](https://github.com/agent-CI-Infra/dashboard) revision. It reads public repository and Actions data with the build job's repository token.

1. In this repository, set **Settings → Pages → Build and deployment → Source** to **GitHub Actions**.
2. Run **Hyperbot Dashboard** from `main` for the first publish.
3. Use the deployment URL from that run, then open **Bench** for the latest official GAIA validation score and recent runs. The **CI** tab keeps GAIA nightly, execution nightly and trusted integration in the **Daily** lane. The quality gate also shows the score when GAIA nightly publishes a gate report.

The site refreshes after main-branch CI, trusted integration, execution nightly and GAIA nightly runs, and hourly for Issue and PR updates. The dashboard UI is in English, and the Timeline tab and the Overview 14-day lane chart have been removed; CI runs grouped by lane remain on the CI tab. The E2E tab shows Chat and Task browser test results with elapsed time measured around each suite. The ST tab shows sandbox and desktop system test results.

The E2E tab also shows the last seven UTC days of reported HX and HB scenarios from scheduled trusted integration runs. Product and SDK fixtures, real Linux desktops and live model checks are labeled separately. The last reported result per scenario per day counts once. Missing and skipped results do not enter the pass rate. The collector uses the joined product and SDK reports to avoid counting the same case again in Chat or local reports.

Coverage lists linked test suites separately from V8 measurements. The build checks the local checkout for colocated suites, direct workspace imports and known Python and dynamic plugin entry points. Expand a file count to inspect the evidence. This scan cannot prove that code ran or find every indirect dependency. A missing link or measurement is unknown. Measured 0% means the report included executable lines with no hits.
Coverage uses the LCOV report from successful unit and SDK system tests on `main`, scoped to the JavaScript files under `packages/**/dist/` included by V8.

Nightly Bench reads the latest 12 official GAIA validation runs (`gaia-nightly.yml`) and the latest 12 scheduled LongMemEval_S / Synthetic Memory runs (`integration.yml`) on the default branch, surfacing public aggregate accuracy trends, L1–L3 / attachment / memory-category breakdowns, latency, token cache rates, and web/sandbox/judge diagnostics. Questions, answers, logs and recordings stay in the evaluation runner. The trusted integration job also publishes the advanced SDK and Chat E2E results on the **E2E** tab.

**Task execution**, **Repository repairs**, and **Long-horizon tasks** (τ²-bench, AppWorld, and Terminal-Bench 2.0) show separate scores from the latest 12 scheduled `execution-nightly.yml` runs on the default branch. Each refresh reads existing `execution-first-pass`, `repository-first-pass`, and `long-horizon-first-pass` artifacts, including runs before the dashboard integration (missing reports render as pending/dashes). Long-horizon tasks surface overall pass rate, per-track breakdown, `continuation-on` vs `continuation-off` comparison, average continuation rounds, duplicate writes, and progress quality. History shows local time and links to each run and commit. After a rerun, only reports from the latest attempt qualify. Missing or expired reports appear as dashes. The [suite guide](../docs/benchmarks/execution.md) explains the overlapping subsets.

The **CI** tab displays Hyperbot's `L0–L5` tier model and PR vs merge-queue split: ordinary pull requests run fast `L0–L1` checks (add the `full-ci` PR label for full `L0–L3` on a PR), while the **Merge Queue** (`merge_group`) and `main` pushes run the full `L0–L3` gate summarized by `Hyperbot required checks`. Nightly workflows cover `L4` trusted integration and `L5` GAIA/execution benchmarks; release runs cover `L5` release verification.

The **E2E** and **ST** tabs also surface the repository's `UT / ST / E2E-server / E2E-client / DFX` test taxonomy and `L0–L5` tier counts from `tests/support/test-catalog.json`.

Edit `board-config.json` to change how Hyperbot workflows are classified. `hyperbot-dashboard.patch` adds Hyperbot's reports and English UI to the upstream view. To update the upstream, change its pinned commit in `.github/workflows/dashboard.yml`, rebase the patch onto that revision, and check the pull request's Dashboard build before deploying.
