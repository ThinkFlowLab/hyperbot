# Feature map

Run commands at the workspace root. Use Node 24 and the Worker environment
from the [quickstart](../../../docs/quickstart.md).

| Surface | Local check | Evidence to retain |
| --- | --- | --- |
| Private shell | `node --test tests/local-bash.test.mjs` | Check sibling reads, network denial, run isolation, mode rejection and valid bounded JSON. |
| Owner settings | `node --test tests/owner-memory.test.mjs tests/location.test.mjs apps/chat/test/private-settings.test.mjs` | Check manual entry, browser denial, scoped grants, opt-out and revocation. |
| Confirmation and tool budgets | `node --test tests/rolling-compaction.test.mjs tests/agent-run-limit.test.mjs` | Check private history overflow, rejected summary growth and exact recent exchanges, preserve a draft, require one approval, and check finalization and uncapped benchmark profiles. |
| Release measurements | `python tests/support/ci-evidence.test.py` | Distinguish verified replies, incorrect answers, execution failures and workflow outcome. Check cost separately from the exact-commit score and reject unmatched baseline comparisons. |
| Recovery fault matrix | `python tests/support/recovery-matrix.test.py` and `python tests/support/recovery-matrix.py` with the Worker dependencies | All four categories pass independently three times. Missing or skipped checks, failed rounds and runner errors must fail the gate. |
| CI preparation | `python tests/support/ci-workloads.test.py` | Both commands overlap after the frozen install. Either failure blocks testing. Only the desktop job adds the Office dependencies. |
| CI latency and Docker | `python tests/support/ci-workloads.test.py` | Run latency once before the image build. Require its artifact. Collect both Docker reports even if the first test fails. |
| CI job allocation | `python tests/support/ci-workloads.test.py` in the Worker environment | Confirm both jobs gate the same SHA, compare first-attempt timings and check JUnit and coverage uploads |
| Runtime, API or SDK | `pnpm test` and `pnpm docs:sdk` | Enabled and minimal profiles, generated reference diff and client-visible result |
| Local SDK rehearsal | `node --test tests/try-sdk.test.mjs tests/try-minimal.test.mjs` and `pnpm try:sdk` in a clean checkout | Local reply, explicit approval, exact file, protected destination, denial on EOF and temporary state cleanup |
| Personal SDK tutorial | `node --test tests/personal-server.test.mjs` | Separate operator, app scope, grant cleanup on client failure and same Bot after restart |
| Browser document prompts | `node --test tests/browser-prompts.test.mjs` | Check all ten live requests for value-only instructions without answers. Verify delivery using the [document cases](../../../docs/browser-acceptance.md#document-field-values). |
| Nightly stream and PDF controls | After building Chat, run `node --test --test-name-pattern='^HX-(36\|50) ' apps/chat/test/advanced-sdk.e2e.mjs apps/chat/test/advanced-product-office.e2e.mjs` | HX-50 requires an explicit incomplete frame error and independent replay cursors. HX-36 requires continuation before the sixth page and a matching export hash. |
| Python delivery recovery | `node --test tests/result-delivery.test.mjs` and `PYTHONPATH=packages/python-sdk python tests/support/python-sdk.test.py` | Lose a publication response after restart. Check owner-only replay, message and file identity, and unchanged execution counts. |
| Resuming a run observer | `node --test tests/event-updates.test.mjs tests/steering.test.mjs tests/python-sdk.test.mjs` and `PYTHONPATH=packages/python-sdk python tests/support/python-sdk.test.py` | Truncated final replay, saved cursor, bounded retries, run identity and a pending question across a cold restart |
| Model failures | After building Chat, run `node --test tests/usage.test.mjs apps/chat/test/chat.test.mjs` | Owner and application isolation, current attempt, redacted guidance on reload without another model call |
| Worker protocol | `node --test tests/worker-protocol.test.mjs tests/usage.test.mjs` | Shared fixtures accepted in both languages and usage preserved after restart |
| Model usage receipts | `node --test tests/usage.test.mjs` and `python tests/support/worker-stream.test.py` | Interrupt before and after the write, verify single accounting and no new inference. Preserve gaps on persistent failure. |
| Binary image files | `node --test tests/uploads.test.mjs` | Check the original binary receipt, explicit vision read, custom reader priority, mismatched signatures, size limits, permission checks and restart. |
| Spreadsheet data | `node --test tests/attachment-reader.test.mjs tests/gaia-capability-system.test.mjs` | Check cells under blank headers, column-only sheets and later sheets after the fill limit. Compare direct and archived reads. |
| Docker failure receipts | `node --test tests/sandbox.test.mjs` and GC-48 in the Linux Docker job | Distinguish inspect, create, start and receipt errors. Check redaction, caller abort, cleanup and absence of duplicate starts. |
| Offline calculations | `node --test tests/sandbox.test.mjs` and the real Docker job with `HYPERBOT_TEST_REAL_SANDBOX=1` | Check numbered inputs, missing IDs, offline XLSX and image processing, approval, and the model-facing input instructions. |
| JSON attachments | `node --test tests/host-attachment-tools.test.mjs tests/attachment-reader.test.mjs tests/uploads.test.mjs` | Direct and zipped UTF-8, old binary receipts, invalid bytes, host limits and access to the original upload |
| Web attachments | `node --test tests/gaia-capability-system.test.mjs tests/host-attachment-tools.test.mjs` | Without initial files, Sandbox or Computer, read a batch and a direct download in their original SDK runs. Check revocation, hosted reader collisions and the first model call. |
| Public data exports | `python tests/support/worker-readers.test.py` and `node --test tests/gaia-capability-system.test.mjs tests/web-search.test.mjs` | Read extensionless JSON and a long CSV filename in the original task. Keep explicit names, invalid bytes and unknown formats under the existing checks. |
| Native attachments | `node --test tests/attachment-reader.test.mjs tests/gaia-capability-system.test.mjs` | Exact and clipped Unicode extracts, ZIP member scope, cached pages and legacy Worker responses |
| Private reviewer handoff | `node --test tests/subagents.test.mjs` | RA-27 assignment, role, spawn mode, exact result on the current attempt and final reply. Record only check outcomes. |
| Conversation context and delegation | `node --test tests/conversation-ledger.test.mjs tests/specialist-models.test.mjs tests/prefix-stability.test.mjs` | Identity isolation, model binding and refresh boundary |
| Saved preferences and specialist assignments | `node --test tests/agent-capabilities.test.mjs tests/memory.test.mjs tests/subagents.test.mjs` | Revision after a stale turn, full request and focused retrieval, group isolation, isolated assignment and identifier guidance |
| Web research | `node --test tests/web-read-progress.test.mjs tests/web-search.test.mjs` and `python tests/support/tool-effect-policy.test.py` | Repeated and unavailable batches trigger a reminder, fresh evidence resets it and attachment receipts stay intact |
| Truncated webpage extracts | `node --test tests/web-search.test.mjs tests/tool-results.test.mjs tests/gaia-capability-system.test.mjs` | Distinguish a paged result from a truncated source. Recover later text through a one-URL attachment at the distinct page limit. |
| Paged webpage reads | `node --test tests/web-read-progress.test.mjs tests/web-search.test.mjs tests/tool-results.test.mjs` | Cached previews and new page IDs cannot reset a stall. A change beyond the first slice does. |
| Record revisions | `node --test tests/web-read-progress.test.mjs tests/web-search.test.mjs` | Updated JSON values reset a stall even with the same ID. Reordered keys remain duplicates. |
| HTML table evidence | `node --test tests/gaia-capability-system.test.mjs` | Caption units, row groups, merged headings, zeros and invalid span warnings reach the reader. Verify the SDK reply and downloaded attachment. |
| Image labels in HTML | `node --test tests/gaia-capability-system.test.mjs` | Check the linked destination and status cell in both the inline SDK reply and batch file. Keep visible text and exclude hidden labels and image URLs. |
| HTML article collections | `node --test tests/gaia-capability-system.test.mjs` | A correction in a later article reaches both the inline answer and the downloaded batch. Preserve the main region, links, order and clipping flags. |
| Batch source positions | `node --test tests/web-search.test.mjs tests/gaia-capability-system.test.mjs tests/host-attachment-tools.test.mjs` | Jump to a later source through the native reader and hosted alias. Preserve short files, truncation, missing pages and offset bounds. |
| Webpage recovery | `node --test tests/web-search.test.mjs tests/web-read-progress.test.mjs tests/gaia-capability-system.test.mjs` | Recover a broken body once. Retain refusals, shared budgets and duplicate suppression. |
| Partial web search | `node --test tests/web-search.test.mjs` | A failed query preserves independent sources in DSH text and SDK results. Missing credentials and cancellation still stop the batch. |
| Tools | `node --test tests/read-program.test.mjs tests/tools.test.mjs` | Grant denial and safe replay with the original call ID |
| Tool result pagination | `node --test tests/skill-read-limits.test.mjs tests/host-attachment-tools.test.mjs tests/tool-discovery.test.mjs` | Follow the original result ID to the end of a large response. Bound escaped JSON and preserve Unicode across pages. |
| Short PDF reads | `node --test tests/pdf-visual-reader.test.mjs tests/gaia-capability-system.test.mjs` | Verify final text on the first read, older host pagination against the same cache, continuation offsets and escaped text limits |
| Recover compacted messages | `node --test tests/compacted-history.test.mjs` | Read the original across Unicode page boundaries and reject IDs from another chat. |
| Skills | `node --test tests/agent-capabilities.test.mjs tests/skill-read-limits.test.mjs tests/skills.test.mjs` | Discovery and native reads for long frontmatter, byte limits, explicit invocation and grant isolation |
| Chat | `pnpm build:chat && pnpm test:chat` | [Browser catalog](../../../docs/browser-acceptance.md) IDs, observed result and recording |
| Chat message rendering | `node --test tests/chat-markdown.test.mjs apps/chat/test/markdown.test.mjs apps/chat/test/message-actions.test.mjs` | Check streamed and saved Bot replies, private edits and group messages. Human text stays literal. |
| Shared Chat events | `node --test tests/local-app-events.test.mjs apps/chat/test/sse-multiplexing.test.mjs` | All tabs joining existing channels reach Connected, share one stream and survive leader changes. |
| Search within a tool result | `node --test tests/tool-results.test.mjs tests/tool-discovery.test.mjs` | Find an end marker without replaying an approved write. Preserve Unicode offsets and deny a second run access. |
| Task Workbench | `pnpm build:task && pnpm test:task` | Visible result in the reference application |
| Connectors | `node --test tests/composio-read-acceptance.test.mjs` | Fixture scope and revocation, then separate trusted `pnpm test:composio` result |
| Desktop | `pnpm test:desktops` with the Linux image | Real handback and two-Bot isolation, plus [advanced cases](../../../docs/advanced-browser-benchmark.md) |
| GAIA stability | `python3 tests/support/check-gaia-gate.test.py` | Reordered first-pass comparison, level and attachment totals, execution losses and rejected mismatches |
| GAIA webpage extracts | `node --test tests/gaia-run-evidence.test.mjs` and `python3 tests/support/gaia-official.test.py` | Match clipped inline reads to the first successful batch reread in the same run. Preserve counts only and reject impossible totals. |
| GAIA read diagnostics | `node --test tests/gaia-run-evidence.test.mjs`, `python3 tests/support/gaia-official.test.py` | Split cache reuse, source failures and explicit rereads. Omit private data and leave inconsistent counts blank. |
| GAIA search diagnostics | `node --test tests/gaia-run-evidence.test.mjs`, `python3 tests/support/gaia-official.test.py` | Reconcile DSH and JSON outcomes with completed calls. Separate partial evidence from repeats and keep private sources out of exports. |
| GAIA | `pnpm test:gaia` for deterministic fixtures | Separate [official evaluation](../../../docs/benchmarks/gaia-2023/README.md) first pass and retry reports |
| GAIA sandbox diagnostics | `node --test tests/gaia-run-evidence.test.mjs` and `python3 tests/support/gaia-official.test.py` | Reconcile completed calls with exit codes and fixed failure categories. Verify redaction and blank legacy fields. |
| GAIA failure diagnostics | `node --test tests/usage.test.mjs tests/gaia-run-evidence.test.mjs`, `python tests/support/worker-stream.test.py`, `python tests/support/gaia-official.test.py` | Provider rejection category, last Agent call scope and redacted totals |
| GAIA cost coverage | `python3 tests/support/gaia-official.test.py` and `python3 tests/support/check-gaia-gate.test.py` | Separate missing receipts, unknown usage and absent cache counts on delivered tasks. Keep missing costs unavailable and block incomplete comparisons. |
| GAIA failure timing | `python3 tests/support/gaia-official.test.py` and `python3 tests/support/check-gaia-gate.test.py` | Concurrent completions, rolling windows, unknown legacy timing, private observations and separate admission and cost counts |
| Agent Core windows | `.venv/bin/python tests/support/tool-effect-policy.test.py` and `node --test tests/persistent-agent.test.mjs` | Concurrent read and write retention, window rollover and cold resume |
| Fresh local install | `node --test tests/headless.test.mjs` and `pnpm try:minimal` | Standard and fresh readiness deadlines, setup duration, Worker startup and verified fixture reply |
| Distribution | `python3 tests/support/release-docs.test.py` | Check the [release matrix](../../../tests/support/release-acceptance.json) against CI for the exact commit |
| SDK file approval and recovery | Run `node --test tests/release/package-bundle.test.mjs` with `HYPERBOT_SDK_PACKS_DIR` as in CI | Drop create, approve and deny responses. Check the original run ID, rejected credentials, missing writes, stale decisions, file bytes and model call count. |
| Production dependencies | Follow the [packaged install job](../../../.github/workflows/release.yml) with `NODE_PATH` unset | Verify the deployed search plugin import, earlier SDK and standalone app in [headless acceptance](../../../tests/release/headless.test.mjs) |

For focused browser checks, run the [Chat journeys](features/README.md)
before the full Chat suite.
