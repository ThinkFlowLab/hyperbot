# Browser acceptance

Use independent scenarios with observable outcomes. CI runs the scripted Chromium checks and the Linux desktop checks as separate jobs. Scripted models exercise the actual Agent Core tool and resume path with predictable decisions. Use a live provider to validate the last mile for each external integration.

| Capability | Scenario and observable outcome | Runner |
| --- | --- | --- |
| Code delivery | Upload an invoice specification, approve file creation, compare the JavaScript download with its preview, and execute five checks against the downloaded file | Chat Chromium and GAIA API |
| Web search | Look up an official Python documentation answer and match its source URL | Chat Chromium and GAIA API. The API case can use the live search provider |
| Web search without a match | Use a separate conversation and verify the response reports missing evidence | Chat Chromium |
| Gmail authorization | Start from a private conversation, reject a mismatched callback, verify that linking alone leaves the task waiting, then approve exactly one lookup | Chat Chromium fixture |
| Gmail existing connection and empty results | Use a linked Gmail account and verify that an empty search yields a no-result response | Chat Chromium |
| Gmail decline and revocation | Deny inside the conversation or revoke the fixture account while a search is pending. Verify that neither action reads mail | Chat Chromium fixture |
| Composio catalog and app tools | Browse apps, connect an account, scope a tool to a Bot and revoke access | Reference Chat Chromium and Composio integration |
| Live Composio tool | Read from the configured GitHub repository through its pinned account | Live Composio smoke |
| Cross-source synthesis | Match a shipment reference from the connector to a price list attached in Chat | Chat Chromium fixture |
| Computer Use | Open a real Bot desktop from its action card, acquire control, navigate inside the desktop, type into the target page and return control to the Bot | Linux desktop Chromium |
| Computer isolation and recovery | Keep two desktop files, browser cookies, and input leases isolated and verify persistence across sleep and desktop host restart | Linux desktop integration |
| Computer browser recovery | Hide stale frames, regain a lease after disconnection and complete the same task | Reference Chat Chromium |
| Task details | Check live progress and Bot avatars, stop a single task or a chosen concurrent task, and open handoff files (scenarios 37, 83 and 89) | Reference Chat Chromium |
| Chat settings | Switch themes and send shortcuts without losing a draft, reload preferences, and open apps on mobile (scenarios 90–91) | Reference Chat Chromium |
| Attachments | Open SVG and raster attachments in Chat. Check Fit, 100%, zoom, drag, download, Escape and backdrop dismissal. Use native Agent Core readers for PDF, DOCX and XLSX | Reference Chat Chromium and attachment integration |
| Conversation and Bot memory | Replay the same conversation across restart and verify that private memory stays with the owning Bot | Reference Chat Chromium and memory tests |
| Agent context | Preserve sourced summaries beyond the raw turn window and across restart | Context tests |
| Scheduler and webhooks | Approve a follow-up in Chat, run it in the selected conversation, and verify that replaying a signed webhook creates one task | Reference Chat Chromium and automation integration |
| Groups and handoff | Add members, hand a task to another Bot, retry interrupted delivery, keep private files scoped, and show a receiver failure only once (scenario 89) | Reference Chat Chromium and native handoff tests |

Build and run the browser checks with `pnpm build`, `pnpm build:chat`, and `pnpm test:chat`. Run the real desktop coverage with `pnpm test:desktops` after installing Playwright Chromium and building the Linux desktop image `hyperbot-desktop:test`.

Run the official documentation lookup through the configured search provider with `HYPERBOT_GAIA_LIVE_BROWSER_SEARCH=1 node --test --test-name-pattern="Chromium GAIA" apps/chat/test/gaia.test.mjs` and a configured `DEEPSEEK_API_KEY`.

## Read a live GitHub delivery

After `pnpm build`, run `node --test tests/live/github-follow-up.test.mjs`
with GitHub CLI authenticated for read access to this repository and its
checks. The opt-in test uses a local model fixture and real GitHub metadata.
The fixture's granted tool reads [PR #256](https://github.com/ThinkFlowLab/hyperbot/pull/256),
its closing reference to [issue #255](https://github.com/ThinkFlowLab/hyperbot/issues/255)
and the latest checks on the pinned PR head. It verifies five distinct
GitHub Actions checks completed successfully before merge. No model input
chooses a command or destination. No GitHub write or Composio account is
required. INT-08 separately exercises the live Composio connection.

Expect one finished lookup after a cold replay, and no tool offered to
the ungranted Bot. A later rerun or expired check metadata can prevent
verification. Keep the original CI links for historical evidence.
`node --test tests/unit/github-follow-up.test.mjs` covers rejected evidence
offline and runs in the standard suite.

## Desktop reconnect during takeover

Run `pnpm build:chat` and
`node --test --test-name-pattern='^reference chat uses the base SDK' apps/chat/test/chat.test.mjs`.
The Chromium test holds a received frame while the browser goes offline.
Check that the screen and input disappear, then return with a fresh frame
before the held response settles. The late frame and a late read failure
must leave the new view intact. No input should be replayed. A second tab
then takes over and the first loses its controls.

This test uses a fixture desktop. The separate Linux desktop job covers
real browser state, file isolation and lease expiry across extended idle.

## Counting E2E cases

The v0.0.1 candidate's six product E2E reports contain 163 leaf test records. The advanced reports now reference the original executions of shared cases. Each imported JUnit record carries its source run ID and report name. Count a case by its registered test name across the reports. HX-01 and HX-05 also run in the reference Chat suite, which gives 161 distinct release E2E cases. The trusted Nightly adds 90 functional browser workflows and 13 live Bot fundamentals for 264 distinct cases across these suites. The official 165-question GAIA validation, desktop system tests, packaged-install checks and provider smoke tests are reported separately.

| Candidate E2E report | Leaf cases |
| --- | ---: |
| Reference Chat | 102 |
| Task Workbench | 1 |
| Advanced product | 40 |
| Advanced SDK | 11 |
| Advanced Linux desktop | 8 |
| SDK and browser desktop handback | 1 |

A count describes coverage, not the result of a particular run. Use the JUnit failures and skips for that run. The [candidate reports used for this inventory](https://github.com/ThinkFlowLab/hyperbot/actions/runs/47335008650) include a failure in HX-15. Count the 81 numbered UI scenarios inside the Chat report once. The GAIA-inspired catalog has 100 prompts and runs 90 functional cases by default.

## Release acceptance matrix

The [release acceptance matrix](../tests/support/release-acceptance.json) defines the stable `RA-*` IDs, setup, expected outcome and exact JUnit case for each required check. It includes independent browser scenarios, headless and packaged installations, real Linux desktops, and read-only provider acceptance. The related GitHub Actions job publishes an `acceptance-*.json` report and a summary with each case's expected behavior and observed verdict. Job failures still fail the gate. The evidence check also fails if a required case is missing, duplicated, skipped during an enabled run, or has an invalid report.

Pull requests run the Chat, headless and real desktop checks. The release candidate reuses a successful main-branch push CI for its exact commit and links that run in the release summary. With no retained source evidence it runs a fresh CI. The candidate separately tests the packaged installation, previous SDK and trusted providers. An explicitly missing live configuration is recorded as `skipped_missing_configuration`. Failed live assertions and unavailable configuration checks fail their jobs. DeepSeek uses `deepseek-flash` at the official endpoint. The separate live GitHub write acceptance remains outside the release gate.

Fixture recordings and JUnit results remain attached to their CI jobs. Public live evidence contains case metadata and verdicts from JUnit. The raw live XML and provider responses stay on the runner.

## Recorded interaction suite

The numbered browser scenarios in `apps/chat/test/scenarios.mjs` each start with a fresh browser context and an isolated Hyperbot store. They cover sign-in, narrow layouts, message and draft behavior, files, interactive actions, settings, Bot memory, groups, connector controls, schedules, and webhooks. The suite uses fixtures for external services. The GAIA and Linux desktop suites also support recording and cover the native Agent Core and real desktop paths.

After building, run:

```sh
HYPERBOT_BROWSER_RECORDINGS=test-results/chat/recorded pnpm test:chat
```

Each numbered case has a `browser.webm` and `result.json`, plus a screenshot on failure. Set `HYPERBOT_BROWSER_CASE='^65-'` to repeat an individual numbered case. The reference Chat and Linux desktop CI jobs publish their recordings as artifacts.

Pull request CI and the nightly `Hyperbot trusted integration` workflow both run the full reference Chat and Task browser suites. Chat and Task report independently so a Chat failure still produces Task results. Find each suite's JUnit counts and elapsed time under **E2E → recent runs and durations** and use the trigger column to find Nightly runs. Live-provider browser scenarios have their own reports.

## GAIA-inspired browser workflows

The trusted desktop job runs setup, desktop checks, live Bot fundamentals and the recorded GAIA suite in sequence. It reserves 65 minutes for this combined workload, including uploads. The GAIA suite retains its 2,000-second timeout and each live case retains its 150-second limit. Pull requests keep the 17-minute desktop budget.

The [case manifest](../apps/chat/test/gaia-100-cases.mjs) contains 100 original prompts. The active suite selects 90 functional workflows and excludes 10 standalone reasoning prompts. The Chromium suite covers attachments, vision, search and citations, mail, multi-source questions, code artifacts, approvals, in-flight steering, Bot memory, handoffs, scheduling, and Computer handback. It uses the actual Chat, Hyperbot API and Jiuwen Agent Core. Search and mail use isolated data fixtures in both modes. The last three cases use a real Linux desktop.

```sh
pnpm build
pnpm build:chat
pnpm test:chat:gaia100
```

For a local development pass, use `pnpm test:chat:quick`. It selects the first matching case for each of the 13 functional workflow types, including both clarification and denial. It uses the same browser entry point, assertions and recording logic as the full suite. The desktop handback requires the Linux desktop image; on a host without Docker, use `HYPERBOT_GAIA_CASE='^HB-0(?!98|99)' pnpm test:chat:quick` for the other 12 workflows. Set a separate `HYPERBOT_BROWSER_RECORDINGS` directory to keep a quick run alongside full-run evidence. The Sunday run covers all 90 functional cases.

Set `HYPERBOT_GAIA_MODEL_MODE=live` and supply `DEEPSEEK_API_KEY` for official inference. Live runs default to DeepSeek's `deepseek-flash` at `https://api.deepseek.com`. For a separate local evaluation against an explicitly configured compatible endpoint, use `HYPERBOT_GAIA_MODEL`, `HYPERBOT_GAIA_MODEL_URL`, and `HYPERBOT_GAIA_MODEL_KEY`. The default local command uses a scripted model. Live mode fails on a missing credential and uses the configured provider directly.

The `Hyperbot trusted integration` workflow runs at 18:00 UTC on `main`. Monday through Saturday in China it rotates one live case per workflow type (13 total). Sunday and manual runs cover all 90 functional workflows. Set the repository secret `DEEPSEEK_API_KEY` for the official endpoint or `LLMBOTS_API_KEY` to route these workflows through LLMBots. A failed case fails the integration check. The `gaia-100-browser-results` artifact contains only the JUnit report. The separate `gaia-100-browser-recordings` artifact contains the case plan, videos, case results with model identity and observed usage when available, and screenshots for failed cases. Regular pull request CI runs the smaller Chat and Linux desktop suites.

The default local recording directory is `test-results/gaia-100/cases`. Recordings hold prompts and action cards before clicking, and hold verified replies and previews for 1.8 seconds. Assertions wait for application state independently of the recording holds. Set `HYPERBOT_GAIA_CASE='^HB-(081|091|098)$'` to repeat selected cases. If the desktop runs through a Docker wrapper, set `HYPERBOT_DOCKER_COMMAND` to its executable.

Set `HYPERBOT_GAIA_INCLUDE_REASONING=1` to run all 100 repository cases, including HB-001 through HB-010. Unset `HYPERBOT_GAIA_CASE` for an unfiltered run. The browser runner writes a case plan for the selected cases into the recording directory.


### Document field values

HB-021 through HB-030 ask for a single value from a PDF, Word document
or spreadsheet. The live prompt names the field and asks the Bot to omit
the label and separator. The value comes from the uploaded file. A reply
that repeats the whole labeled line fails the existing comparison.

Run `node --test tests/unit/browser-prompts.test.mjs` to check that the live
prompts reveal no answers. Use `HYPERBOT_GAIA_CASE='^HB-(02[1-9]|030)$'`
with the browser runner to check the ten fixture journeys. The local fixture
tests file handling and delivery. Scheduled integration checks live compliance.

### Code delivery receipts

For HB-071 through HB-080 the live prompt asks for a verbatim receipt
after approval and a successful save. A paraphrase fails the receipt
check even if the tool ran. The browser also opens the saved JavaScript
and runs each case's independent checks.

After building the server and Chat, run
`HYPERBOT_GAIA_MODEL_MODE=fixture HYPERBOT_GAIA_CASE='^HB-0(7[1-9]|80)$' pnpm test:chat:gaia100`.
Use `node --test tests/unit/browser-prompts.test.mjs` for the live prompt
contracts. Only a live run checks whether the provider follows them.

## Scheduled reliability

With GitHub CLI read access to ThinkFlowLab/hyperbot Actions, run
`python tests/support/scheduled-reliability.py > reliability.json`.
The report reads metadata only. It lists up to 30 scheduled main runs per
workflow in descending creation order. Inspect each run at
`https://github.com/ThinkFlowLab/hyperbot/actions/runs/<id>/attempts/1`.

Use the first attempt even when a later rerun succeeded. The observed
percentage divides first-attempt successes by all listed runs, including
cancellations, skips, pending runs and unavailable first attempts. The
integration target stays null until all 30 first attempts have a result.
At least 29 must succeed to reach 95%. Manual runs do not enter the sample.
GAIA workflow success measures execution and its configured gate. Read the
official score separately to assess answer quality.

On December 13, 2026 at 18:10 UTC the available integration window had
10 failures and one cancellation. GAIA Nightly had four successes, four
failures and one cancellation. Neither window contained a rerun. Refresh
the report before using these historical counts for a release.

## Official GAIA validation

The official 2023 validation set contains 165 questions. The download script requires authorized `HF_TOKEN` access and pins the validation split and official scorer. Keep the dataset, answer key and recordings private. The [GAIA validation results](benchmarks/gaia-2023/README.md) include the December 3 no-computer evaluation and the December 1 baseline.

Build the server, Chat and the sandbox image (`docker build -t hyperbot-sandbox:python3.12 packages/sandbox/image`). Set `HYPERBOT_GAIA_OFFICIAL_DIR` to the private evaluation directory. The browser run requires `HYPERBOT_GAIA_MODEL_MODE=live` and `DEEPSEEK_API_KEY` for real web search. Set `LLMBOTS_API_KEY` for inference through the fixed LLMBots endpoint. For local runs without it, inference uses the official DeepSeek endpoint and `HYPERBOT_GAIA_MODEL_KEY` or `DEEPSEEK_API_KEY`. The nightly workflow requires both LLMBots and DeepSeek credentials and uses web research and the isolated Python/Bash sandbox. Each question starts with a fresh Bot, conversation and Chromium recording context. The runner checks that the no-computer profile exposes zero `computer_*` tools. It records granted tools in `tool-grants.json` and file approvals in the case outcome.

For the desktop comparison, build `hyperbot-gaia-desktop:local` from `apps/computer-image` and set `HYPERBOT_GAIA_OFFICIAL_EXTENSION=examples/gaia-validation-tools.mjs`. Each Bot can then use its own computer. Both profiles use the same evaluator Bot instructions, user-message formatting request and official scorer.

```bash
umask 077
# Use the Python environment that has both Worker and GAIA dependencies installed.
export HYPERBOT_TEST_PYTHON="$(command -v python)"
export HYPERBOT_GAIA_MODEL_MODE=live
export HYPERBOT_GAIA_MODEL_KEY="$DEEPSEEK_API_KEY"
export HYPERBOT_GAIA_OFFICIAL_CONCURRENCY=12
python tests/support/download-gaia.py "$HYPERBOT_GAIA_OFFICIAL_DIR"
python tests/support/gaia-official.py prepare "$HYPERBOT_GAIA_OFFICIAL_DIR"
node --test apps/chat/test/gaia-official.browser.mjs
python tests/support/gaia-official.py score "$HYPERBOT_GAIA_OFFICIAL_DIR"
```

Install `tests/support/gaia-requirements.txt` alongside the Worker requirements before running the commands. Attempt 1 is the first pass. Use `HYPERBOT_GAIA_OFFICIAL_RESUME=1` to fill missing receipts using the recorded settings. Existing receipts, including incorrect answers and timeouts, are preserved. If the runner was forcibly stopped and left an empty `.running` directory, remove that directory after verifying the runner has exited.

To re-evaluate selected cases with the same settings, set `HYPERBOT_GAIA_CASE` to a task-ID regex and put the results in attempt 2. Later retries can use 3 and above.

```bash
HYPERBOT_GAIA_OFFICIAL_ATTEMPT=2 node --test apps/chat/test/gaia-official.browser.mjs
python tests/support/gaia-official.py score "$HYPERBOT_GAIA_OFFICIAL_DIR" --attempt 2
```

Retry outcomes, recordings, `provenance.json`, `summary.json` and `scores.csv` are written under `attempts/2`. For a filtered retry the summary reports both the number scored and the 165-question corpus size. Use `score --partial` with an incomplete first pass to inspect progress without creating a score artifact. CSV rows contain task ID, outcome, counters and verification flags.

Set `HYPERBOT_GAIA_OFFICIAL_EXTENSION=examples/web-research-plugin.mjs` to compare native webpage extraction and research progress in a research-only profile. Use the same live model, task filter and time budget in both runs. Save each run in a separate evaluation directory.

Regular profiles allow 32 tool iterations per run and a final tool-free response. A profile extension can register `nativeToolIterationsPlugin(n)` to use a custom stop limit, optionally with `nativeFinalizationPlugin` for a summary. Both official GAIA profiles explicitly select `nativeToolIterationsPlugin("unlimited")`. Hosted call budgets still apply. By default each case waits for the run to finish or for cancellation. Set `HYPERBOT_GAIA_OFFICIAL_RUN_TIMEOUT_MS` to apply the same post-dispatch wait budget across comparison runs. Provider I/O timeouts, per-call limits and the CI runner's lifetime still apply. The provenance records the wait budget, concurrency, model, tools, code and profile revisions, and the fingerprints of the prepared question manifest and scorer.

## Advanced browser benchmark

The [advanced benchmark design](advanced-browser-benchmark.md) covers 73 multi-step scenarios, including 12 public SDK integration cases and 13 automated cases for memory, context compaction, and adaptive replies.

The **Advanced SDK and Chat E2E** job in `Hyperbot trusted integration` runs the following cases nightly on `main` and on manual runs of that workflow. They exercise the public SDK, HTTP API and SQLite. The suite uses deterministic runtime and loopback faults, including the native Agent Core Worker. HX-52 submits an approval from Chat in Chromium. The desktop job runs HX-55 against a real Linux desktop image.

| Case | Observable outcome |
| --- | --- |
| HX-49 | The SDK recovers a lost submission receipt after a server restart. Concurrent retries return one run and only one report. |
| HX-50 | The workbench replays interrupted conversation and inbox streams using independent cursors. A partial UTF-8 frame and a duplicate event leave the final timeline intact. |
| HX-51 | Aborting one SDK wait leaves the run active. A stale cancellation cannot stop the next automation attempt. |
| HX-52 | A browser and the SDK agree on the approval receipt, and conflicting decisions result in at most one artifact. |
| HX-53 | Two PDFs with the same name retain distinct IDs. Upload retries preserve bytes, and access ends when the application-specific share is revoked. |
| HX-54 | Two clients retry the same handoff child. After publication fails, delivery retries produce one group reply and one attachment without invoking the model again. |
| HX-55 | An SDK workbench holds the Linux desktop while Chromium reconnects. Only valid inputs reach the form, and repeating handback resumes the run once. |
| HX-56 | Two SDK clients race a Bot profile edit. Explicit and inherited models stay pinned at their recorded selection boundaries across a Worker restart. |
| HX-57 | A lost manual schedule receipt is recovered, disabling the schedule stops new occurrences, and paginated runs stay linked to their own schedule or webhook. |
| HX-58 | A workbench distinguishes disabled capabilities, revoked application credentials and a model authorization failure injected at the provider boundary. |
| HX-59 | Concurrent memory edits produce one new version and preserve source history. A stale revision and a separate application cannot change or read the private preference. |
| HX-60 | An API and Worker restart preserves a pending approval and one final artifact. Native usage accounting keeps missing provider usage separate from measured tokens. |

Install Playwright Chromium and the Python Worker dependencies, then run `pnpm build` and `pnpm build:chat`. Run the SDK and Chat E2E cases with `node --test apps/chat/test/advanced-sdk.e2e.mjs apps/chat/test/advanced-runtime.e2e.mjs apps/chat/test/advanced-native.e2e.mjs tests/st/handoff.test.mjs tests/st/bot-profiles.test.mjs`. With the Linux desktop image available, run HX-55 with `node --test --test-name-pattern='^HX-55 ' tests/live/desktops.test.mjs`.

Nightly uploads JUnit and elapsed time as `advanced-sdk-e2e-results` and `desktop-e2e-results`, shown under **E2E → recent runs and durations**. Chromium recordings are uploaded with the corresponding evidence. Live Bot fundamentals and official GAIA publish separate results.

## Advanced product E2E

The [advanced case catalog](advanced-browser-benchmark.md) defines HX-01 through HX-48. Nightly runs the following suites.

| Dashboard suite | Entries | Checks |
| --- | --- | --- |
| Advanced product E2E | HX-01–HX-08, HX-13–HX-23, HX-25–HX-32, HX-36–HX-48 | Public SDK and Chat flows, native Worker checkpoints, approval and connector receipts, editable Office files, rendered PDFs, and recalculated workbooks |
| Advanced Linux desktop E2E | HX-09–HX-12, HX-24, HX-33–HX-35 | Isolated Linux Chromium, real desktop downloads and handback, cross-desktop file hashes, capacity, and expired operator leases |

Install Node, Playwright Chromium, the Python Worker dependencies and the packages in `tests/support/nightly-office-requirements.txt`. Build the server and Chat with `pnpm build` and `pnpm build:chat`. Set `HYPERBOT_TEST_PYTHON` to the Python interpreter and install headless LibreOffice Writer, Calc, and Impress for document checks.

```sh
node --test --test-concurrency=3 --test-name-pattern='^HX-' \
  apps/chat/test/advanced-product-*.e2e.mjs apps/chat/test/gaia.test.mjs tests/st/server-extension.test.mjs

docker build -t hyperbot-desktop:test apps/computer-image
node --test tests/live/advanced-desktops.test.mjs
```

Nightly publishes separate JUnit, elapsed time, and Chromium recordings for each suite. The Dashboard lists the reports under **E2E → recent runs and durations**. Model and external service fixtures exercise deterministic responses and faults through the real application. The trusted live workflow uses the official DeepSeek API when configured.

### Verify the HX-08 release report

After building the server and Chat, run
`node --test --test-name-pattern='^HX-08 ' apps/chat/test/advanced-product-sources.e2e.mjs`.
PR CI runs this case separately. Nightly keeps it in the advanced product suite.

The scripted model sees 14 granted MCP names and no MCP schemas on
the first turn. One Agent Core `tool_search` loads the four relevant
sources. Two status reads reveal a new EU export delay. The test
checks the exact checklist before approval in Chromium and after
download. The MCP provider is a local fixture.

## Bot fundamentals with a live model

The Nightly integration runs HX-61 through HX-73 in `apps/chat/test/bot-basics-live.browser.mjs`. Build the server and Chat with `pnpm build` and `pnpm build:chat`. Set `HYPERBOT_GAIA_MODEL_MODE=live` and `HYPERBOT_GAIA_MODEL_KEY`, then run `node --test apps/chat/test/bot-basics-live.browser.mjs`. Select individual cases with `HYPERBOT_BASICS_CASE`, for example `^HX-69$`. Model and endpoint overrides use the same settings as the GAIA workflows. HX-68 selects a distinct second model from the provider's model catalog. When the default is DeepSeek, it prefers an advertised DeepSeek Pro route. An explicitly configured model must be present in the catalog. An upstream refusal still fails the case. Set `HYPERBOT_BASICS_SECOND_MODEL` locally or as a repository variable to choose a specific model from that catalog.

The model proxy forwards normal calls to the live endpoint and injects only the faults required by a case. Each case saves a result and a trace of SDK calls, run states, receipt IDs, and redacted model and tool metadata under `test-results/bot-basics-live`. HX-64 and HX-69 through HX-73 also record the browser portions of their workflows. Nightly publishes the JUnit report, recordings, traces and available failure screenshots in `bot-basics-live-results`.

HX-61 checks capture, replacement and the one-turn exception before restart.
After restart, inspect the first execution request for the updated note and
the absence of the superseded one. The final reply must apply that preference
to the supplied example. The example itself does not change the stored rule.

For a transient HTTP 429 during metered history compaction, the Worker retries the same batch up to three times within its existing 21-second deadline. Each attempt needs a separate admission and a usage receipt. Provider retry limits and the main reply reservation still apply. If recovery fails, check `fallbackFrom` in the run context before attributing a missing decision to recall or a policy difference to attachments.

HX-69 checks each submitted message at its first execution call, after
any opening or compaction. Later tool turns may contain a user-role
progress reminder. That reminder belongs to the same run. The attachment
must still reach the model after compaction, with thinking enabled.
The follow-up asks for the record number from the earlier upload. Require
the exact identifier in the delivered reply. This gives the Bot a concrete
task it can finish without waiting for the user to clarify the handover.
Run `node --test tests/st/read-evidence.test.mjs` to verify the distinction
offline with a Worker that receives repeated empty or duplicate results.

HX-73 verifies the private `Remember:` command saved a unique signature, adds 140 distractors and opens a new chat to retrieve it. It repeats retrieval through the SDK and checks the tool receipt and delivered signature.

HX-71 supplies both release records and asks for a direct answer without
lookup. The Bot retains its tools. The daily cap must admit one execution,
skip the optional opening and block the next submission before another
provider call. Run `node --test tests/st/model-caps.test.mjs` to verify
admission with a scripted answer. For live acceptance use
`HYPERBOT_BASICS_CASE='^HX-71$'` with the settings above. Check both
opening faults and the quota message in Chromium.

## Gmail acceptance with simulated authorization

The reference Chat E2E suite runs Chromium, the Hyperbot API and Agent Core with a simulated Composio Gmail transport. It covers a mismatched callback, an approved lookup that survives reloading the original conversation, an empty result, decline, and revocation before approval. The transport records reads so the suite can verify one approved lookup and zero reads for denied or revoked requests.

Run `node --test --test-name-pattern='^Composio Gmail' apps/chat/test/gaia.test.mjs` after building the server and Chat. Nightly and PR CI include these cases in the Chat browser E2E report.


## CI coverage

After [L0 and L1](operations.md#workflow-coverage) pass, the merge queue (or a `full-ci`-labeled PR) runs L2 headless unit and SDK tests in parallel with L3 Chromium Chat and reference app system tests, real Linux desktop tests, and an isolated Docker sandbox job. The merge-queue required-check gate waits for all six L0–L3 jobs. CI artifacts contain JUnit reports, the Node V8 coverage report, and synthetic browser recordings.

| Capability | Deterministic coverage | End-to-end evidence |
| --- | --- | --- |
| Native search and public webpage reading | Fixture provider, denied addresses, budget, cancellation and repeated evidence | Agent Core model/tool round trip in `tests/st/web-search.test.mjs` |
| Isolated computation and output | Missing files, invalid input, limits, timeout and no artifact on failure | Real Docker, CSV computation, non-root and network isolation, symlink rejection in `tests/st/sandbox.test.mjs` |
| Attachment reading | Invalid documents, scoped artifact IDs, bounded pages and archive traversal | SDK/Agent Core PPTX, ZIP and audio-provider contract in `tests/st/attachment-reader.test.mjs` |
| Conversation basics and recovery | Context, memory, approval, steering, failure codes and durable state | `tests/st/persistent-agent.test.mjs`, `tests/st/agent-run-limit.test.mjs`, and the numbered Chromium scenarios |
| Groups and handoff | Routing permissions, child retries and delivery receipts | `tests/st/handoff.test.mjs`, `apps/chat/test/group-routing.test.mjs` and the reference Chat suite |
| CUA, Composio and automation | Lifecycle, authorization, retries and failure handling | Real Linux desktops, reference Chat, and the trusted connection and group workflows |

The feature matrix tracks behavioral coverage. The V8 report measures exercised JavaScript lines and branches. The live GAIA benchmark measures answer accuracy independently.

## GAIA capability UT and ST evidence

The [GAIA capability matrix](../tests/support/gaia-capability-cases.json) maps each `GC-*` ID to its capability, covered outcomes, test source, exact JUnit case, and suite. Unit tests cover provider policy, research budgets and evidence accounting, sandbox validation, native reader boundaries, archive paths and cancellation. System tests use the public SDK or Chromium for native page extraction and scoped download, approval and Docker sandbox delivery, attachment authorization, long runs and recovery, and collaboration. The [Python reader suite](../tests/support/worker-readers.test.py) runs through the headless JUnit suite so its result is included in UT evidence.

The PR gate verifies headless, Chromium, Docker sandbox, and Linux desktop evidence from the existing jobs. Trusted Nightly also checks selected advanced Chat workflows. Each report shows planned, executed, and passed counts by level. A matched assertion failure counts as executed and fails the gate. A missing, skipped, or duplicate required test also fails the gate. Each case must come from its registered file. The `gaia-capabilities-*.json` artifacts contain case metadata and verdicts without raw fixture or provider output.

After installing the Worker dependencies and running `pnpm build` and `pnpm build:chat`, the CI commands and exact JUnit file names are in [CI](../.github/workflows/ci.yml), [Chromium E2E](../.github/workflows/reference-e2e.yml), [Linux desktops](../.github/workflows/desktops.yml), and [trusted Nightly](../.github/workflows/integration.yml). To validate one lane with collected reports, run:

```sh
python3 tests/support/report-gaia-capabilities.py headless \
  --reports . --output test-results/gaia-capabilities-headless.json
```

Deterministic UT/ST use local fixtures and require no provider credentials. Chromium needs its browser runtime, and the sandbox and desktop jobs need their Linux Docker images. The sandbox dependency-installation case also uses Debian and PyPI to build its dependency image, then executes the calculation offline. Official scoring uses the separate `Hyperbot GAIA nightly` workflow and its own dataset and provider credentials.

The dedicated `Hyperbot GAIA nightly` workflow runs the pinned 165-question validation split at 18:00 UTC and on manual runs from `main`. Pull requests and pushes to `main` run regular CI with model fixtures. Set repository secret `HF_TOKEN` with approved GAIA dataset access, `LLMBOTS_API_KEY` for the Nightly model gateway and `DEEPSEEK_API_KEY` for web search. For local runs with the official API, set `HYPERBOT_GAIA_MODEL_KEY` to the same DeepSeek key. The workflow fails on missing credentials, incomplete runs, missing model usage on any question, browser harness errors, or a score below 137/165. The [cost comparison](benchmarks/gaia-2023/README.md) also has to pass.

The official no-computer profile keeps code execution in an offline Docker sandbox. Public research goes through web search, the page reader and the public download tool. The profile omits bundled host Bash, local file export and Bot creation. The application and personal profiles retain their normal defaults. The evaluator records disabled features and the sandbox network in `provenance.json`. Older results may have different effective tools despite matching extension hashes.

Live browser actions have a 55-second timeout. The evaluator sends each question once and keeps its separate run deadline. Check `harness_error_stages` in `summary.json` to distinguish sign-in, composer, upload and dispatch problems from failures while awaiting a run. Unknown or missing stages count as `unknown`.

The workflow publishes first-pass `summary.json`, `scores.csv` and `provenance.json` in `gaia-validation-aggregate`, test counts in `gaia-validation-results`, and the Daily verdict in `ci-gates-reports`. When setup or browser execution fails before scoring, the Daily verdict reports an error and GAIA counts are unavailable. Gated questions, per-question answers, logs and recordings stay in the runner's private directory.
