# Testing taxonomy and CI tiers

Hyperbot separates **what a test verifies** (test type) from **when CI runs it** (CI tier). Directory names and job names do not redefine test types. Every test file in the repository is registered in [`tests/support/test-catalog.json`](../../tests/support/test-catalog.json) and checked in CI by [`tests/support/check-test-catalog.py`](../../tests/support/check-test-catalog.py).

## Test types

| Type | Scope and dependencies | Typical runtime |
| --- | --- | --- |
| `UT` | Pure module, policy, parser, or data-structure unit test. No HTTP server, SQLite platform, subprocess Worker, Docker, or browser. | Milliseconds to a few seconds |
| `ST` | System or integration test exercising the local HTTP API, SQLite persistence, SDK client, Python Worker subprocess, or Docker sandbox without external live APIs or a browser UI. | Seconds to ~2 minutes |
| `E2E-server` | End-to-end server, packaged distribution, or live-provider/connector backend verification (`tests/release/*`, live DeepSeek/Composio/desktop backend flows). | Tens of seconds to minutes |
| `E2E-client` | Browser end-to-end verification driving Chat or Task Workbench through Playwright Chromium. | Tens of seconds to minutes |
| `DFX` | Design-for-X verification: latency/performance baselines, prefix/context pressure, recovery fault matrices, and multi-task benchmarks. | Seconds to ~2.5 hours |

Files that currently combine pure `UT` cases and `ST` cases in one file are cataloged as `ST` with `"mixed": true` until split or migrated.

## CI tiers (L0–L5)

Hyperbot uses the `L0–L5` CI tier model (aligned with `openJiuwen-ai/DigitalMate#8581`) while keeping the repository ruleset's required merge gate (`Hyperbot required checks`) intact.

| Tier | Lane IDs & check names | Trigger | Purpose |
| --- | --- | --- | --- |
| `L0` (Static & catalog) | `L0-static` (`L0 · Static checks`) | PR, merge queue, `main` push | Build, SDK reference check, doc link check, test catalog governance. |
| `L1` (Fast red-lines & UT) | `L1-redlines`, `L1-unit` (`L1 · Red-line cases and fast units`) | PR, merge queue, `main` push | Named red-line cases and Node unit suites that run without the Python Worker. |
| `L2` (Headless ST & packaging) | `L2-base` (`L2 · Headless base`) | Merge queue, `main` push, or PR with `full-ci` label | Full Node unit/system suite, Worker reader UT, bundle and minimal install checks, V8 coverage. |
| `L3` (Sandbox, apps & desktops) | `L3-sandbox`, `L3-reference`, `L3-desktops` | Merge queue, `main` push, or PR with `full-ci` label | Docker sandbox ST, Python boundary UTs, performance baseline, reference apps, Linux desktop ST/E2E. |
| `L4` (Nightly trusted integration) | `L4-deepseek`, `L4-composio`, `L4-live-group`, `L4-advanced-e2e`, `L4-desktops-live` | Nightly / dispatch on `main` | DeepSeek, multi-Bot group briefing, advanced Chromium E2E and live browser basics. The standalone Composio read check is manual only. |
| `L5` (Heavy benchmarks & release) | `L5-gaia-nightly`, `L5-execution-nightly`, `release-candidate`, `dashboard` | Nightly / release / path-filtered | Official GAIA 2023 validation, 58-task execution & repository benchmarks, packaged v1-DB release gate, dashboard collectors. |

### Merge-gate invariant

The `main` branch ruleset (`Hyperbot main merge queue`) requires the single aggregate check `Hyperbot required checks`. Refactoring phases must never drop cases, weaken required checks, or rename `Hyperbot required checks` without an atomic ruleset update.

### PR vs merge queue split

`Hyperbot CI` splits fast pull-request feedback from full pre-merge validation so changes do not run heavy suites twice before landing on `main`:

- **Pull requests (`L0–L1` fast check)**: Ordinary `pull_request` runs execute `L0 · Static checks` and `L1 · Red-line cases and fast units`, deferring `L2–L3` to the merge queue. Add the `full-ci` label to a pull request to run all `L0–L3` jobs on the PR before enqueuing.
- **Merge queue and `main` pushes (`L0–L3` full gate)**: `merge_group`, pushes to `main`, and `workflow_call` runs require every L0–L3 job (`static`, `redlines`, all `base` shards, `base-report`, `desktops`, `reference-chat`, `sandbox`) to succeed before `Hyperbot required checks` passes.
- **Post-merge only (`L4–L5`)**: Nightly trusted integration (`L4`) and heavy benchmarks / release verification (`L5`) stay outside the merge queue because they depend on live model/connector credentials and exceed the 45-minute merge queue timeout.
- **Batching**: Multiple green PRs can enqueue together (`ALLGREEN`, up to 3 built and 3 merged per batch using merge commits). If a PR fails in the queue, only that PR is evicted and subsequent PRs re-test on the updated tree.

## Reproduce the PR checks

After a frozen install and `pnpm build`, run the two mandatory L1 commands from the repository root.

```sh
python tests/support/redlines.py
python tests/support/fast_units.py
```

The first command requires one pass for each named case. The second runs
`tests/unit/*.test.mjs` except the [Worker suites](../../tests/support/fast_units.py)
that start the Python Worker through `nativeProduct()`. A new file in this directory
joins L1 and L2 by default. Register both lanes in the catalog. Review any exception
alongside its dependency and retain L2 coverage. The full L2 run still includes
the whole directory for V8 coverage.

The `redline-results` and `fast-unit-results` artifacts contain separate JUnit
reports. In L1-unit, each selected file must report named passing cases with
unique names within that file. Missing files, empty modules, skipped cases,
failures and duplicate results block the job.

L3 uploads `python-boundary-results` with `python.xml` and `python-ids.json`.
The JSON retains individual subtests. JUnit represents successful subtests
through their parent and records failing subtests explicitly. Use the suite
file and test ID together when comparing executions.

## L2 parallel execution

Three Linux runners take every third file from the sorted base list. Show the
first shard locally with the following command and use 2 or 3 for the others.

```sh
node tests/support/run-node-tests.mjs --list base | python tests/support/l2_shards.py --select 1
```

Shard 1 also checks the external package bundle and minimal install. All
shards use the same Worker, private shell and V8 coverage configuration.
The matrix keeps the remaining shards running if one fails. A failed
shard blocks the aggregate gate even when other shards pass.

The `base-report` job fetches the three `l2-part-*` artifacts from the same
workflow run. It recomputes each selection, checks the JUnit file set and
rejects missing shards, empty modules and duplicate file/name pairs.
It combines the reports into `base-test-results`, runs the private shell,
release and GAIA capability checks once, and passes the filtered V8 ranges to Node 24 in
one reporting process. Branch numbers in independently generated LCOV files
can differ across shards. The report uses the compiled sources from shard 1
to map offsets to lines and publishes a single `node-v8-coverage` artifact
on main. For timings, count from the
first shard start through report completion, including any wait for runners.

## Private shell coverage

L2 runs the DSH bubblewrap probe. If Ubuntu restricts user namespaces and the
probe fails, the temporary runner loads an AppArmor rule for `/usr/bin/bwrap`
and repeats the probe. The host-wide setting stays in place. L2 runs
`pnpm setup:local-python` before the minimal deployment to avoid pruning
workspace dependencies. Its Python 3.12 runtime includes NumPy and stays
separate from the Worker. After the Node run, `python tests/support/verify_private_shell.py` requires one
passing result per named private shell test in `base-results.xml`. A developer
machine can still skip an unavailable backend. A CI skip fails the check.

In full mode, `Hyperbot required checks` compares the merged L2 report with
the two L3 Docker reports. Each skipped L2 case must have exactly one L3 pass
under the same source file and test name. This covers the sandbox, GAIA SDK
and repository patch delivery cases. A new skip without a match blocks merge.

## L3 desktop and reference application checks

The system and advanced desktop suites need independent Docker hosts because
the backend counts active desktop containers across the daemon. Each runner
builds its image while compiling TypeScript and installing the Worker. HX-55
runs on the system runner with its own timing and JUnit report. The report job
checks the GAIA results from both runners. Both suites must pass.

Two runners share the Chat files. The longest suite runs separately from
GAIA and scenarios. The other files alternate between runners. To list the
first selection, run the following command and substitute 2 for the second.

```sh
python tests/support/chat_shards.py --select 1 apps/chat/test/*.test.mjs
```

The second runner also runs Task and the event-specific HX checks once.
The report job compares each shard's JUnit file set with the checkout,
rejects duplicate, failed or skipped cases and restores the dashboard and
release artifacts. The Chat timing records the longer of the two test
durations. For end-to-end elapsed time, measure from the first runner start
through report completion. Inspect `chat-part-1` and `chat-part-2` for
individual results and recordings.

## Test catalog rules

[`tests/support/test-catalog.json`](../../tests/support/test-catalog.json) is the authoritative registry of every test file:

- **Full coverage**: Every discovered test file under `tests/`, `apps/chat/test/`, and `examples/**/test/` must be listed once, and every listed path must exist.
- **Verified lanes**: Every listed `lane` must be declared in `lanes` and match the actual workflow or composite action that executes that file.
- **Explicit unwired reason**: A test file with `"lanes": []` (manual-only live probe) must include a non-empty `unwiredReason`.
- **Cross-manifest parity**: Every suite in [`tests/support/redlines.py`](../../tests/support/redlines.py) must carry `L1-redlines`, every `source` in [`tests/support/gaia-capability-cases.json`](../../tests/support/gaia-capability-cases.json) must map to a matching CI lane, and every report in [`tests/support/release-acceptance.json`](../../tests/support/release-acceptance.json) must be produced by an active lane.

## Refactoring invariants

1. **Keep the merge gate intact**: `Hyperbot required checks` remains the required gate across all phases.
2. **Parity before switching**: Any runner or directory change must verify identical JUnit test case ID sets before removing old paths or loops.
3. **Taxonomy layout is enforced**: Node suites live in `tests/unit/`, `tests/st/`, `tests/e2e/` or `tests/dfx/` (plus `tests/live/`, `tests/release/` and `tests/support/`). The legacy flat layout is gone: `tests/support/check-test-catalog.py` fails on any `tests/*.test.mjs` file placed directly under `tests/`, and the runners (`run-node-tests.mjs`, `redlines.py`, `recovery-matrix.py`) only look in the taxonomy directories.
4. **Small PRs**: Keep each refactoring PR under 1,000 changed lines per [`CONTRIBUTING.md`](../../CONTRIBUTING.md).
