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

## CI tiers (current L1–L4 and target L0–L5 alignment)

Hyperbot is aligning its CI tier numbering to the `L0–L5` model (modeled on `openJiuwen-ai/DigitalMate#8581`) while keeping the repository ruleset's required merge gate (`Hyperbot required checks`) intact.

| Target tier | Current lane(s) | Trigger | Purpose |
| --- | --- | --- | --- |
| `L0` (Static & catalog) | `L1-static` (`L1 · Static checks`) | PR, merge queue, push | Build, SDK reference check, doc link check, test catalog governance. |
| `L1` (Fast red-lines & UT) | `L2-redlines` (`L2 · Red-line cases`) | PR, merge queue, push | Mandatory security/correctness red-lines; future fast UT gate. |
| `L2` (Headless ST & packaging) | `L3-base` (`L3 · Headless base`) | PR, merge queue, push | Full Node unit/system suite, Worker reader UT, bundle and minimal install checks. |
| `L3` (Sandbox, apps & desktops) | `L3-sandbox`, `L3-reference`, `L3-desktops` | PR, merge queue, push | Docker sandbox ST, Python boundary UTs, performance baseline, reference apps, Linux desktop ST/E2E. |
| `L4` (Nightly trusted integration) | `L4-deepseek`, `L4-composio`, `L4-live-group`, `L4-advanced-e2e`, `L4-desktops-live` | Nightly / dispatch on `main` | Live DeepSeek, live Composio, multi-Bot group briefing, advanced Chromium E2E, live browser basics. |
| `L5` (Heavy benchmarks & release) | `L4-gaia-nightly`, `L4-execution-nightly`, `release-candidate`, `dashboard` | Nightly / release / path-filtered | Official GAIA 2023 validation, 58-task execution & repository benchmarks, packaged v1-DB release gate, dashboard collectors. |

### Merge-gate invariant

The `main` branch ruleset (`Hyperbot main merge queue`) requires the single aggregate check `Hyperbot required checks`. Refactoring phases must never drop cases, weaken required checks, or rename `Hyperbot required checks` without an atomic ruleset update.

## Test catalog rules

[`tests/support/test-catalog.json`](../../tests/support/test-catalog.json) is the authoritative registry of every test file:

- **Full coverage**: Every discovered test file under `tests/`, `apps/chat/test/`, and `examples/**/test/` must be listed once, and every listed path must exist.
- **Verified lanes**: Every listed `lane` must be declared in `lanes` and match the actual workflow or composite action that executes that file.
- **Explicit unwired reason**: A test file with `"lanes": []` (manual-only live probe) must include a non-empty `unwiredReason`.
- **Cross-manifest parity**: Every suite in [`tests/support/redlines.py`](../../tests/support/redlines.py) must carry `L2-redlines`, every `source` in [`tests/support/gaia-capability-cases.json`](../../tests/support/gaia-capability-cases.json) must map to a matching CI lane, and every report in [`tests/support/release-acceptance.json`](../../tests/support/release-acceptance.json) must be produced by an active lane.

## Refactoring invariants

1. **Keep the merge gate intact**: `Hyperbot required checks` remains the required gate across all phases.
2. **Parity before switching**: Any runner or directory change must verify identical JUnit test case ID sets before removing old paths or loops.
3. **P0 coverage before moves**: Unwired tests and nightly regressions are triaged before physically moving files into `tests/{unit,st,e2e,dfx}`.
4. **Small PRs**: Keep each refactoring PR under 1,000 changed lines per [`CONTRIBUTING.md`](../../CONTRIBUTING.md).
