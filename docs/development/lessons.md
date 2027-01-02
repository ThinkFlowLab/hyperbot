# Recurring failures

On the second occurrence of the same failure, add a check at the earliest
boundary that can prevent it. Prefer a type or contract, then an automated
test or lint check, then a review rule or skill, then documentation.

Append an entry for each fix with the trigger, evidence from both occurrences,
and a link to the check and the command that exercises it.

## Separate preference recall from applying it

In HX-61 on [December 28](https://github.com/ThinkFlowLab/hyperbot/actions/runs/52354668264)
and [December 29](https://github.com/ThinkFlowLab/hyperbot/actions/runs/52582321591)
the reply repeated the example spelling after a one-turn exception.
Verify the [private turn guidance](../../tests/support/worker-stream.test.py)
with `.venv/bin/python tests/support/worker-stream.test.py -k private_note_guidance`.
With a configured model, run
`HYPERBOT_GAIA_MODEL_MODE=live HYPERBOT_BASICS_CASE='^HX-61$' node --test apps/chat/test/bot-basics-live.browser.mjs`
to check the stored version, the note sent after restart and the delivered spelling.

When automatic discovery defers tools, keep the notes and omit the extra
guidance. The [small-window correction](https://github.com/ThinkFlowLab/hyperbot/pull/1041)
regressed in [CI](https://github.com/ThinkFlowLab/hyperbot/actions/runs/52790572860)
when the hint consumed the remaining space. Check [both rollovers](../../tests/st/model-history-window.test.mjs)
with `node --test --test-name-pattern="two native rollovers" tests/st/model-history-window.test.mjs`.

## Expose the source boundary on the first result page

A long inline webpage hid its truncation flag after the text. Reading the
cached preview again suggested changing sources even when a longer read
was available. Exercise both paths and a complete paged control with the
[web reader regression](../../tests/st/web-search.test.mjs) using
`node --test tests/st/web-search.test.mjs`. A second issue appeared when
a later notice required reading every preceding record. Verify that
the [SDK](../../tests/st/gaia-capability-system.test.mjs) can reach the end
of the second entry in one native read, including escaped Unicode text.

## Keep usage coverage separate from execution status

[Dec 15](https://github.com/ThinkFlowLab/hyperbot/actions/runs/49619181369)
had 66 incomplete measurements, while the [Dec 17 first pass](https://github.com/ThinkFlowLab/hyperbot/actions/runs/50129211995)
had one on a correct, delivered task. A failed-run diagnostic cannot cover
both. Exercise the [usage gap checks](../../tests/support/gaia-official.test.py)
with `python3 tests/support/gaia-official.test.py` and the unchanged
comparison gate with `python3 tests/support/check-gaia-gate.test.py`.
The archived counters cannot identify which receipt was missing. A local
[fault test](../../tests/st/usage.test.mjs) independently reproduces a lost
report before commit and a lost acknowledgement after commit. Check both
cases and a persistent outage with `node --test tests/st/usage.test.mjs`.

## State the expected shape of a document reply

HB-076 previously returned a paraphrase after a successful save.
[HB-026](https://github.com/ThinkFlowLab/hyperbot/actions/runs/50126457881/job/154561989178)
returned the document label along with the correct value. Keep both output
requirements in the user requests and keep the acceptance checks independent.
Run [the prompt tests](../../tests/unit/browser-prompts.test.mjs) with
`node --test tests/unit/browser-prompts.test.mjs` before the next scheduled run.

## Advanced fixtures after contract changes

[The scheduled run](https://github.com/ThinkFlowLab/hyperbot/actions/runs/50126457881/job/154561988695)
caught two stale assumptions. HX-50 expected a clean end after an incomplete
frame. HX-36 relied on file padding to force pagination after the reader began
returning complete short extracts. The [reference job](../../.github/workflows/reference-e2e.yml)
now checks both on pull requests and main pushes. After building Chat, run
`node --test --test-name-pattern='^HX-(36|50) ' apps/chat/test/advanced-sdk.e2e.mjs apps/chat/test/advanced-product-office.e2e.mjs`.
Verify both cursors against uninterrupted streams and the exported page against
the original PDF.

## Links and cells without text

The native HTML reader dropped a download link whose only label was an
image and marked an icon-only status cell as missing. Exercise both
[reader controls](../../tests/support/worker-readers.test.py) and the
[SDK round trip](../../tests/st/gaia-capability-system.test.mjs) with
`node --test tests/st/gaia-capability-system.test.mjs`. Check the link target,
adjacent labels, visible text, hidden images and source request count.

## Download names and file readers

An extensionless API path lost the server's JSON type. A long CSV export
lost its extension when the Worker shortened its name. Both downloads
returned valid file IDs but yielded no text on a subsequent read. Check
the [Worker names](../../tests/support/worker-readers.test.py) and the
[SDK round trip](../../tests/st/gaia-capability-system.test.mjs) together.
Verify the returned cell values and keep the binary controls in
[web search](../../tests/st/web-search.test.mjs).

## Headless job timeout

The [#333 PR job](https://github.com/ThinkFlowLab/hyperbot/actions/runs/50070986643/job/154366141183)
ran out of time during coverage. The [#325 push job](https://github.com/ThinkFlowLab/hyperbot/actions/runs/50071866624/job/154369196209)
completed coverage and timed out during latency measurement. Both passed
on retry. Keep the Python boundary suites and local history comparison on
a separate required runner from coverage. Overlap Worker installation
and TypeScript compilation, then wait for both to pass before starting
the tests. Run the [workflow check](../../tests/support/ci-workloads.test.py)
with `python tests/support/ci-workloads.test.py` in the Worker environment.

## Numbered sandbox inputs

Python scripts opened an original filename even though the staged copy
had a numeric prefix. Other calls looked in an empty input directory after
omitting the IDs. Check the input schema and both failure receipts in
[sandbox tests](../../tests/st/sandbox.test.mjs). The Docker job reads a staged
CSV by prefix, verifies an XLSX and PNG round trip offline and checks that
the SDK exposes the path convention to the model before file delivery.

## Image inspection with a binary receipt

A public image download and a previously stored input can both have a
binary media type. In both cases an explicit read could return a binary
hint even for a small PNG. Check [attachment handling](../../tests/st/uploads.test.mjs)
with `node --test tests/st/uploads.test.mjs`. Verify the model request before
and after the read, the stored type, task authorization, filename and
signature mismatches, oversized data and custom reader precedence.

## Short PDF evidence

The first tool result could show a page preview alongside only the first
1,000 characters of a longer report. A synthetic attachment split the
final marker into a second read, and a multi-page control required five
reads to obtain an extract that fit in a single PDF reply. Verify the
[model-facing receipt](../../tests/st/pdf-visual-reader.test.mjs) with
`node --test tests/st/pdf-visual-reader.test.mjs tests/st/gaia-capability-system.test.mjs`.
Keep older hosts, cached reads and saved offsets in the same check.

## Skill fixtures on systems with indirect temporary directories

The Skill size tests and the Python plan recovery test both failed on
macOS when the temporary directory used `/var` and the physical path used
`/private/var`. Resolve the trusted fixture root before registering a
Skill. Keep the candidate path unchanged so the catalog can reject links.
Compare the reviewed export with its canonical destination.

Run `node --test tests/st/skill-read-limits.test.mjs tests/st/python-plan.test.mjs`.
Both tests create explicit aliases to exercise the boundary on Linux too.

## First Worker launch in the local quickstart

The local minimal check timed out at 60 seconds on a fresh macOS install.
Delaying the same Worker by 61 seconds reproduced the failure. Time setup,
Worker readiness and the verified reply separately. Keep the extra startup
time specific to the local fixture with a new virtual environment.

Run `node --test tests/st/headless.test.mjs` for the two bounded deadlines,
then `pnpm try:minimal` for the actual fresh installation.

## Scheduled job ownership

- **Trigger.** Dashboard could not check out the upstream dashboard repository
  in [run 48848146091](https://github.com/ThinkFlowLab/hyperbot/actions/runs/48848146091)
  and [run 48836244578](https://github.com/ThinkFlowLab/hyperbot/actions/runs/48836244578).
  Both logs reported repository not found. Subsequent jobs succeeded.
  Check upstream availability and access before changing the pinned revision.
- **Separate failure.** Trusted integration failed live cases HX-67 and HX-73
  in [run 48848932288](https://github.com/ThinkFlowLab/hyperbot/actions/runs/48848932288)
  and [run 49010799206](https://github.com/ThinkFlowLab/hyperbot/actions/runs/49010799206).
  Keep the expected answers and acceptance thresholds intact. Inspect the
  affected cases in the protected environment before classifying the cause.
- **Check.** [Scheduled failure tracking](../../.github/workflows/scheduled-failure.yml)
  records failed scheduled runs in a single open issue per workflow. Inspect
  the linked run, assign an owner and verify a subsequent scheduled run before
  closure. Cancelled runs, manual reruns of other event types and pull request
  runs do not create incidents. No provider output is copied into an issue.

## Verify the specialist result before crediting a handoff

The RA-27 prompt gives the parent the same code it asks a reviewer to
repeat. In separate local controls the parent skipped the wait or waited
for an unknown name. In both cases the child succeeded and both replies
contained the code. An unknown name even produced a completed tool call.

Run `node --test tests/st/subagents.test.mjs`. The [handoff check](../../tests/support/specialist-receipt.mjs)
uses the SDK and the test's read-only database connection to match the
wait result to the child, parent and attempt. It also checks the assignment
and reply. A matching receipt proves that the result was returned to the
parent task. It cannot establish how the model chose its final text.
Keep codes, tool payloads and private replies out of the diagnostics.

## Chromium setup on hosted Ubuntu runners

- **Trigger.** Playwright refreshed all system package indexes on every job,
  including jobs where Chromium already had its runtime libraries.
- **Evidence.** The Microsoft package feed returned HTTP 403 during
  [reference Chat setup](https://github.com/ThinkFlowLab/hyperbot/actions/runs/49100187942/job/151036291365)
  and [desktop setup](https://github.com/ThinkFlowLab/hyperbot/actions/runs/49101069032/job/151039085186).
  Both jobs stopped before the first browser test.
- **Check.** The [Chromium setup action](../../.github/actions/chromium/action.yml)
  installs the pinned browser and opens a headless page. If this fails, it
  installs the system dependencies and requires a successful second launch.
  Exercise it in the reference and desktop CI jobs. Leave the full browser
  test suite enabled.

## Partial search results

One provider rejection cancelled independent DSH searches. Both a local
HTTP 503 and a structured unavailable result hid valid sources from the
same batch. Isolate individual lookup failures at the provider boundary
and report their original positions. Run `node --test tests/st/web-search.test.mjs`
to verify [successful siblings, explicit recovery, cancellation and Bot
grants](../../tests/st/web-search.test.mjs).

## Active search in HX-73

- **Trigger.** Automatic recall can retrieve indexed notes outside the recent
  window. The original archive let the model see the signature before search.
- **Evidence.** Both trusted runs linked above failed the search receipt check.
  A local Chromium run with a scripted model reproduced the missing receipt.
- **Check.** Run `node --test tests/st/agent-capabilities.test.mjs` to check the
  shared archive against SQLite recall and focused search. The live case still
  requires the exact signature and completed search receipts in Chat and the SDK.
- **Repeat.** The [December 16 run](https://github.com/ThinkFlowLab/hyperbot/actions/runs/49872291324/job/153685471048)
  delivered the expected value on the SDK follow-up but its note search
  did not return the saved value. A historical turn was read. The fixture
  above now also checks focused retrieval after the owner edits a note.
  The live check reports search counts and result sizes without note text.
- **Full request regression.** In a local replay, submitting the entire
  request to Agent Core ranked the corrected note sixth after five similar
  receipts. The focused keyword ranked it first. The historical trace omits
  query text, so this is a reproducible failure mode only. Run
  `node --test tests/st/agent-capabilities.test.mjs tests/st/memory.test.mjs`
  to check both queries, shared visibility, provider exclusions and the
  original ordering for automatic recall.
- **Missing value.** In a December 30 live replay the SDK follow-up only
  called the by-ID reader. The private turn now directs the Bot to search
  by topic when the requested preference is absent. Check the first input
  and completed search in both clients with
  `HYPERBOT_GAIA_MODEL_MODE=live HYPERBOT_BASICS_CASE='^HX-73$' node --test apps/chat/test/bot-basics-live.browser.mjs`.

## Locating a passage in a stored result

A long report hid its final receipt behind multiple pages. A second fixture
placed similar station labels far apart with punctuation in both labels.
Verify that a literal search finds the intended passage while ordinary
pagination stays intact. Run
`node --test tests/unit/tool-results.test.mjs tests/st/tool-discovery.test.mjs`
for [offset and size controls](../../tests/unit/tool-results.test.mjs) and
[approval and run isolation](../../tests/st/tool-discovery.test.mjs).

## Live code delivery and follow-up instructions

The final code delivery receipt ended with a full-width period in
[HB-080](https://github.com/ThinkFlowLab/hyperbot/actions/runs/48848932288/job/150208793165)
and [HB-078](https://github.com/ThinkFlowLab/hyperbot/actions/runs/49010799206/job/150749296031).
The second run also recorded a follow-up in HB-083 but omitted it from
the final reply. Preserve both the steering receipt and the output check.

The [live instructions](../../apps/chat/test/gaia-100-cases.mjs) specify
the ASCII terminator and both reply formats before the user chooses.
Run `node --test tests/unit/browser-prompts.test.mjs` to check the formats and
keep future input out of the prompt. After building Chat, run
`HYPERBOT_GAIA_CASE='^HB-(078|080|083)$' pnpm test:chat:gaia100` with the
fixture model. Confirm live behavior in the next trusted integration run.
These browser cases retain their original scoring rules.

## Workbook rows with missing labels

The East and West fixtures both lost their station codes when the native
reader kept row documents and discarded column summaries. A whitespace
header also hid zero and false values. Check the actual rows delivered to
the model, including cell coordinates and sheet scope. Run
`node --test tests/st/attachment-reader.test.mjs tests/st/gaia-capability-system.test.mjs`
for the [SDK fixture](../../tests/st/attachment-reader.test.mjs) and the
[fill limit control](../../tests/support/worker-readers.test.py).

## Result pages that exceed the inline limit

A 3,000-unit page under a 1,024-unit inline limit and a control-heavy report
under a 24,576-unit limit both produced a new result ID on continuation.
Check the serialized page size and reconstruct the original report with
`node --test tests/st/skill-read-limits.test.mjs tests/st/host-attachment-tools.test.mjs`.
The [host scenario](../../tests/st/host-attachment-tools.test.mjs) follows the
offsets through Agent Core after a single claim.

## Paged webpage evidence

Repeated long reads received fresh result IDs. A cached preview of a batch
body also had a different digest from the original text. Both cases reset
the progress reminder. Decide whether evidence changed before slicing it.
Run `node --test tests/st/web-read-progress.test.mjs tests/st/web-search.test.mjs`
to check duplicate reads against [changes outside the first
slice](../../tests/st/web-read-progress.test.mjs) and cached previews.

## Scores in release notes

A first pass with 66 execution failures and a later one with a single
execution failure both failed the Nightly gate. The release formatter
showed only scores. Check the [same-commit evidence](../../tests/support/ci-evidence.test.py)
with `python tests/support/ci-evidence.test.py`. Keep incomplete usage
and unmatched settings separate from measured cost regressions.

## Keep LongMemEval failures attributable

The [December 28](https://github.com/ThinkFlowLab/hyperbot/actions/runs/52354668264)
and [December 29](https://github.com/ThinkFlowLab/hyperbot/actions/runs/52582321591)
reports grouped four and one execution errors respectively under `failed`.
The first also lost a verdict to HTTP 429. Check the SDK's last model
failure against the [provider fixtures](../../tests/st/usage.test.mjs) and
exercise the [judge retry limits](../../tests/st/memory-cases.test.mjs) with
`node --test tests/st/{memory-cases,usage}.test.mjs`. Preserve the original
answer and deadline, count extra judge calls and keep the zero-error gate.

## Failed model calls in GAIA

Local HTTP 401 and 402 responses produced usage records but left users with
only a generic execution error. Check [owner and application scope](../../tests/st/usage.test.mjs)
and [Chat after refresh](../../apps/chat/test/chat.test.mjs) with
`node --test tests/st/usage.test.mjs apps/chat/test/chat.test.mjs` after building Chat.

[December 15](https://github.com/ThinkFlowLab/hyperbot/actions/runs/49619181369)
and [December 16](https://github.com/ThinkFlowLab/hyperbot/actions/runs/49875153759)
UTC both reported only `failed` for failed runs. Their underlying causes remain
unknown.

All 165 tasks had model admissions in each run, yet 66 failed on
December 15 and one failed the next day. Both reports lacked failure observation times.
The [scoring tests](../../tests/support/gaia-official.test.py) distinguish
clustered and scattered failures with identical totals. Run
`python3 tests/support/check-gaia-gate.test.py` to verify that the job
summary separates model admission from complete usage measurement.

Run `node --test tests/st/usage.test.mjs` for the [local HTTP rejection
fixture](../../tests/st/usage.test.mjs) and `python tests/support/gaia-official.test.py`
for the redacted last-call aggregate.

## Search coverage in GAIA exports

The research counters parsed JSON, so the DSH text for both successful
and empty searches disappeared from the breakdown. Compare completed
search calls with the new per-task totals. Run
`node --test tests/st/gaia-run-evidence.test.mjs` for the
[renderer control](../../tests/st/gaia-run-evidence.test.mjs) and
`python3 tests/support/gaia-official.test.py` for missing and inconsistent
telemetry in first-pass and retry exports.

## Temporary webpage failures

### Distinguish missing text from a failed request

The first article alone reached the downloaded batch on a shipping page.
An inline notice that exactly filled the preview also hid a later amendment
without a truncation flag. Exercise the [reader limits](../../tests/support/worker-readers.test.py)
and [SDK delivery](../../tests/st/gaia-capability-system.test.mjs) together with
`node --test tests/st/gaia-capability-system.test.mjs`.

### Keep merged cells in their columns

A shipping notice lost its mass unit and shifted a port under the region
header. A sales report lost the second month under a merged heading.
Check the [HTML grid](../../tests/support/worker-readers.test.py) and
[SDK batch and inline reads](../../tests/st/gaia-capability-system.test.mjs)
with `node --test tests/st/gaia-capability-system.test.mjs`.

### Recover after a failed transport

Both a simulated timeout and a dropped HTTP body left a failed page cached
for the rest of the run. A second request could not collect evidence. Keep
retry eligibility separate from page admission and DNS policy. Run
`node --test tests/st/web-search.test.mjs tests/st/gaia-capability-system.test.mjs`
for [deduplication and retry limits](../../tests/st/web-search.test.mjs) and
[end-to-end transport recovery](../../tests/st/gaia-capability-system.test.mjs).

## Recovering a file decision in a separate SDK process

Both a normal denial followed by a resume and a disconnect after an accepted
denial produced an unexpected missing-file error in the example. Resuming
after an accepted approval downloaded the original file. Check the saved
run's current attempt before interpreting an empty file list. An omitted
tool call must still fail verification.

Run the [external client check](../../tests/support/reviewed-file.mjs) via
`node --test tests/release/package-bundle.test.mjs` with the release archive
directory specified in [CI](../../.github/workflows/ci.yml).

## Reading files produced during web research

An ordinary run with no initial upload could save a page batch or a public
download and then lack the reader in its frozen tools. Both failures
reproduced with one web grant and no sandbox or desktop. Exercise the
[SDK flow](../../tests/st/gaia-capability-system.test.mjs) and
[hosted name collision](../../tests/st/host-attachment-tools.test.mjs) with
`node --test tests/st/gaia-capability-system.test.mjs tests/st/host-attachment-tools.test.mjs`.
Check that the model receives the reader before the file exists and can use
the returned ID to answer without fetching the source again.

## Missing Docker exit codes

A [GC-48 failure](https://github.com/ThinkFlowLab/hyperbot/actions/runs/50176521731/job/154737962749)
and simulated container startup and receipt failures all lacked an exit
code. The original Docker operation remains unknown. Confirm the
[stage diagnostics](../sandbox.md#diagnose-an-unavailable-docker-sandbox)
with `node --test tests/st/sandbox.test.mjs`. GC-48 reports the stage on
failure. Keep command text and raw host diagnostics out of this report.

## Collecting independent CI results

[PR CI](https://github.com/ThinkFlowLab/hyperbot/actions/runs/50176521731)
and [main CI](https://github.com/ThinkFlowLab/hyperbot/actions/runs/50179435570)
spent 679 and 686 seconds of the 720-second headless budget. Both ran
latency after coverage. On the first PR attempt, a failed sandbox test
also prevented SDK delivery testing. Run latency on the parallel Linux
runner before the image build and gate both Docker tests on that image.
Verify the [workflow checks](../../tests/support/ci-workloads.test.py)
with `python tests/support/ci-workloads.test.py`.

## Joining an existing Chat event stream

The five-tab Chromium test timed out both in the full Chat suite and
on its own. Two tabs subscribing to the same open channel in one
debounce window reproduced the failure. Only the first received a
connection status. Exercise the [shared-channel regression](../../tests/st/local-app-events.test.mjs)
and browser failover with
`node --test tests/st/local-app-events.test.mjs apps/chat/test/sse-multiplexing.test.mjs`.

## Verify summary inputs before attributing sources

Both a 128K-to-8K route change and a single oversized assistant reply
produced successful runs while earlier user inputs were missing from
the summary request. Checking only the saved source IDs missed the loss.
The [history window tests](../../tests/st/model-history-window.test.mjs)
compare the actual helper inputs with the saved sources and reject an
unexpected fallback. Run `node --test tests/st/model-history-window.test.mjs`
after building. The [pressure test](../../tests/live/prefix-pressure.test.mjs)
also checks that the first reference survives multiple summary calls.

## Exercise reasoning overhead during history compaction

Both mixed-language and Chinese 8K histories lost early facts when a
rolling checkpoint failed. One gateway receipt showed all 682 completion
tokens spent on reasoning. A larger allowance alone still allowed a
truncated checkpoint after restart. Run the [checkpoint regressions](../../tests/st/history-checkpoint.test.mjs)
with `node --test tests/st/history-checkpoint.test.mjs` to verify a metered
retry, complete source coverage and bounded fallback after repeated
truncation. A successful main reply alone cannot establish recall.

## Separate a public turn from an invitation

In two browser runs a Bot copied an address from a quoted example. The
copy woke the named Bot and changed the default speaker for the next turn.
The [room tests](../../tests/unit/room-turns.test.mjs) exercise quoted prose,
code, block quotes and a genuine invitation with
`node --test tests/unit/room-turns.test.mjs`.

In a separate pair of exchanges, the router identified the right Bot but
lost the human's acceptance when it returned that Bot's name. Choosing a
speaker and accepting an offer are independent decisions. Run
`python tests/support/worker-stream.test.py` for the
[identity and routing checks](../../tests/support/worker-stream.test.py).

## Register room decision routes only when the memory adapter supports them

The Chat approval rules and website login tests start embedded hosts without
a memory adapter. Both failed during startup in #730 and again in #735 when
route registration read an absent adapter. The
[embedded host regression](../../tests/st/memory-group.test.mjs) checks startup
and the absence of both decision routes. Run
`node --test tests/st/memory-group.test.mjs` after building.

## Measure the visible history anchor before paging

A late initial scroll can move the first message between layout and the
first prepend. [PR #700](https://github.com/ThinkFlowLab/hyperbot/actions/runs/51241553596/job/158280231215)
reported drift after that prepend. [Main](https://github.com/ThinkFlowLab/hyperbot/actions/runs/51252053206/job/158314788144)
later failed the precondition even after waiting for fonts and two frames.
[Scenario 82](../../apps/chat/test/scenarios.mjs) forces a late scroll and
requires three stable frames at the top. It reports the viewport, scroll
offset and message position on failure. After paging, the original 4px
tolerance applies immediately. Run
`HYPERBOT_BROWSER_CASE=82-history-anchor node --test apps/chat/test/scenarios.test.mjs`.

## Preserve dialogue roles across follow-ups

A private follow-up could reopen an older topic after a task stopped.
A later group regression repeated a question even though both the question
and the answer were visible in a background transcript. A successful run
and a matching speaker failed to detect either problem.

Inspect the messages at the provider boundary. Exercise acceptance, refusal,
a changed topic and an interrupted request. In a group, switch speakers
and verify that only the active Bot's own turns use the assistant role.
Force a host tool pause and check the same exchange again after resumption.
Agent Core drops temporary group background when it tidies the checkpoint.
Run the [private context](../../tests/st/context.test.mjs) and
[group identity](../../tests/st/group-identity.test.mjs) checks together.

## Bind memory capture to the original turn

A private request sent while capture was off could finish after opt-in and
enter the queue. A group approval could also adopt a proposal from a pause.
Check both [turn timing](../../tests/st/memory-idle.test.mjs) and
[proposal history](../../tests/st/memory-group.test.mjs) with
`node --test tests/st/memory-idle.test.mjs tests/st/memory-group.test.mjs`.
Include a valid new message after resumption and a repeated enable request.

## Check the effective Nightly tool set

[GAIA run 34](https://github.com/ThinkFlowLab/hyperbot/actions/runs/51986986784)
and [run 35](https://github.com/ThinkFlowLab/hyperbot/actions/runs/52149513656)
each missed one model admission after a browser timeout. Both also recorded
over 120 sandbox timeouts, up from two in run 32. Check the
[provider request](../../tests/st/gaia-run-evidence.test.mjs) with
`node --test tests/st/gaia-run-evidence.test.mjs`. The profile hash alone
misses changes to default plugins and the Docker network. Check
`harness_error_stages` separately when a model admission is missing.
Run `python3 tests/support/gaia-official.test.py` to verify that stage
counts exclude arbitrary receipt text.

## Count unreadable batches even when no artifact is saved

Two batches of distinct unavailable sources reset read progress because the
Worker expected an artifact header. The diagnostics also counted the inline
summary as one unclassified receipt, hiding the individual failures. Keep
the original summary intact and check both the next model request and the
stored per-source counts in the [batch regression](../../tests/st/gaia-run-evidence.test.mjs)
with `node --test --test-name-pattern="unreadable batches" tests/st/gaia-run-evidence.test.mjs`.

## Keep page text when link resolution fails

A malformed bracketed hostname and an invalid Unicode delimiter each
caused native extraction to discard an entire page. Exercise both in the
[reader tests](../../tests/support/worker-readers.test.py) with
`python tests/support/worker-readers.test.py`. Check the valid relative
link, preserved labels, one request and the continued rejection of empty
pages and challenges.

## Separate empty model turns from usage coverage

A provider can return two whitespace-only responses with complete token
counts. Both calls originally appeared as measured even when the run
failed. Check the last main call after Agent Core handles recovery.
Run `node --test --test-name-pattern="empty model turns" tests/st/gaia-run-evidence.test.mjs`
to verify the failed, recovered and missing-usage paths with a local model.
Keep earlier summaries unchanged because token counts cannot reveal the
content of a past response.

## Test scratch paths used by real programs

Two separate module repairs tried to stage Python sources under `/tmp` and hit
the read-only root. Both eventually passed after extra model calls. Check the
first write and cleanup across calls with the [Docker regression](../../tests/st/sandbox.test.mjs)
using `HYPERBOT_TEST_REAL_SANDBOX=1 node --test --test-name-pattern='private, non-executable' tests/st/sandbox.test.mjs`.

## Separate authorized private capture from later isolation checks

[The scheduled integration run](https://github.com/ThinkFlowLab/hyperbot/actions/runs/52149925176)
and a live replay on 4c3384dc both counted one extraction before the first
group model request in HX-63. The test enabled capture in the preceding
private turn. Wait for that turn's job to finish before checking the other
entry points. Check for pending work as well as recorded extractions and
private markers in model inputs and delivered replies.
Run the [live regression](../../apps/chat/test/bot-basics-live.browser.mjs)
with the trusted provider configured and
`HYPERBOT_GAIA_MODEL_MODE=live HYPERBOT_BASICS_CASE=^HX-63$ node --test apps/chat/test/bot-basics-live.browser.mjs`.

## Distinguish an unanswered question from a slow memory write

RA-33 timed out on [attempt one](https://github.com/ThinkFlowLab/hyperbot/actions/runs/52730662822/attempts/1)
and [attempt two](https://github.com/ThinkFlowLab/hyperbot/actions/runs/52730662822/attempts/2).
Those reports did not record the phase. Live replays reproduced a source
turn waiting for clarification or a Bot proposal before capture could begin.
A standalone preference needs no new assignment. Keep interactive tools
available for real requests. In unattended tests, fail on `waiting_user`
and report the stage and action type without logging private inputs or
approving anything. Exercise both [pending actions](../../tests/st/memory.test.mjs)
with `node --test tests/st/memory.test.mjs`. For [live RA-33](../../tests/live/deepseek.test.mjs),
run `node --test --test-name-pattern="DeepSeek captures a grounded" tests/live/deepseek.test.mjs`
with the default tools and retain first-attempt results.

## Verify the next speaker's run after a compact invitation

A one-line reply can mention a teammate without starting their turn.
A field after a vertical bar stopped a three-speaker relay. A later live
replay stopped after a comma when the Bot omitted the space before the
Chinese handoff verb. Check the persisted invitation and the next speaker's
identity, then compare the receipt with the text shown in Chat. Keep quotes,
examples and unrequested names inert. Run
`node --test tests/unit/room-turns.test.mjs tests/st/group-identity.test.mjs` and the Chat group
journey. For live checks, compare the code generated by the first speaker
with the final answer as well as checking the publication order.

## Allow the complete reader suite to finish

Both the [main run](https://github.com/ThinkFlowLab/hyperbot/actions/runs/52867828799)
and the [merge group](https://github.com/ThinkFlowLab/hyperbot/actions/runs/52871438722)
killed the Python reader suite at 50 seconds. Its isolated parser test alone
allows up to 60 seconds. Keep the aggregate deadline above that limit and
check the slowest cases with
`node --test --test-name-pattern="GAIA Python reader" tests/st/gaia-capability-system.test.mjs`.
The [wrapper](../../tests/st/gaia-capability-system.test.mjs) reports timings
and keeps the parser, cancellation and restart assertions intact.

## Inspect the boundary between model completion and tool dispatch

Two failures in the [GAIA rerun](https://github.com/ThinkFlowLab/hyperbot/actions/runs/52882293221)
ended after a measured model response. That event alone cannot identify the
failure. Several malformed batches reproduce the same sequence. Validate
the entire batch before dispatch and count rejected batches even if a later
request succeeds. Run `node --test --test-name-pattern="invalid mixed batches" tests/st/gaia-run-evidence.test.mjs`
to check that no call from a rejected batch ran.

## Check the result inside a successful dispatch

The [December 29](https://github.com/ThinkFlowLab/hyperbot/actions/runs/52581739726)
and [December 30](https://github.com/ThinkFlowLab/hyperbot/actions/runs/52809007850)
GAIA runs both recorded unsuccessful scripts in completed sandbox calls.
Different error text can make each failed call appear to supply new evidence.
Check [exit codes and recovery](../../tests/support/tool-effect-policy.test.py)
with `.venv/bin/python tests/support/tool-effect-policy.test.py -k sandbox`
and [the next model request](../../tests/st/gaia-run-evidence.test.mjs)
with `node --test --test-name-pattern="sandbox errors" tests/st/gaia-run-evidence.test.mjs`.

## Count model calls separately from visible replies

A one-line group relay paid for an opening before each answer. After the
format check was extended, a reverse relay and a quoted follow-up still
paid for the same previews. The opening model receives neither the quoted
text nor upstream answers. Use the host schedule and quote metadata to
decide when to skip it. The [group identity test](../../tests/st/group-identity.test.mjs)
checks call order, reasoning mode, replay and the preview controls with
`node --test tests/st/group-identity.test.mjs`.

## Check progress across different successful reads

One attachment task took 73 model requests in the [first rerun](https://github.com/ThinkFlowLab/hyperbot/actions/runs/52882293221)
and 146 in the [second](https://github.com/ThinkFlowLab/hyperbot/actions/runs/52898739572).
Both missed the answer. Distinct searches interleaved with fresh page reads
can reset a duplicate detector indefinitely. Use the [mixed lookup fixture](../../tests/st/web-read-progress.test.mjs)
and [large page check](../../tests/st/web-search.test.mjs) with
`node --test tests/st/web-read-progress.test.mjs tests/st/web-search.test.mjs`.
Verify access to omitted text and allow further research.

## Measure messages in one timeline frame

Live updates can replace a message between a visibility check and a layout read.
The [group invitation check](https://github.com/ThinkFlowLab/hyperbot/pull/749)
already measures both elements together. The
[mobile receipt check](https://github.com/ThinkFlowLab/hyperbot/actions/runs/52993783255/job/164083832044)
read the two boxes separately and got a detached element. Resolve the visible
replies under their original run anchors in one frame. Assert order and counts
outside the wait so an incorrect layout fails immediately. Run the
[Chat regression](../../apps/chat/test/chat.test.mjs) with
`node --test --test-name-pattern="Chat keeps the submission" apps/chat/test/chat.test.mjs`.

## Verify repository patches before approval

The SymPy task reported an invalid patch on [December 31](https://github.com/ThinkFlowLab/hyperbot/actions/runs/52832392352)
and [January 1](https://github.com/ThinkFlowLab/hyperbot/actions/runs/53032345667).
The result did not distinguish an empty submission from an application failure.
Check the proposed bytes on a fresh public snapshot before approval and compare the
download with the approved content before grading. Run the
[approval tests](../../tests/st/execution-benchmark.test.mjs) with
`node --test tests/st/execution-benchmark.test.mjs` and the
[Verified controls](../benchmarks/execution.md#run-swe-bench-verified)
with `node --test tests/live/repository-controls.mjs` after preparing the fixtures.

## Trace Bot proposal decisions before checking the card

In [queue run 53019591256](https://github.com/ThinkFlowLab/hyperbot/actions/runs/53019591256)
and [queue run 53026428797](https://github.com/ThinkFlowLab/hyperbot/actions/runs/53026428797)
the proposal card stayed visible after Create Bot. The timeout alone could
not distinguish a missed submission from a rejected request or a stale view.
The [Chat test](../../apps/chat/test/propose-bot.test.mjs) now checks the
decision and HTTP response for the matching action before requiring the card
to disappear. Run `node --test apps/chat/test/propose-bot.test.mjs` after
building Chat and installing Chromium. Keep the final Bot and tool assertions.

## Keep concurrent answers out of a throttled grading window

The judge returned HTTP 429 on [December 28](https://github.com/ThinkFlowLab/hyperbot/actions/runs/52354668264)
and exhausted two retries on each of two grades on [December 31](https://github.com/ThinkFlowLab/hyperbot/actions/runs/53014152027).
Run `node --test tests/st/memory-cases.test.mjs` to check that a second
answer waits for the [first grade and its retry](../../tests/st/memory-cases.test.mjs)
and that a failed grade releases the queue. Preserve the zero-error gate.

## Verify ownership before solving a comparison

[The emulator](https://github.com/ThinkFlowLab/hyperbot/issues/913)
and the [first SDK probe](https://github.com/ThinkFlowLab/hyperbot/actions/runs/53099027081)
both recorded a direct answer on an implicit comparison. Check the actual
provider input for the inline role, task fields and solo path with
`node --test tests/st/automatic-routing.test.mjs`. Dispatch DeepSeek API
acceptance with `team_checks` to verify real child runs. A corrected second
call counts as a failed first pass, even when it selects the right session.

## Verify page extraction independently of search

The first four local AssistantBench cases produced 17 sourced searches and no
successful page reads. A follow-up on the next four still had three cases
with no usable page despite successful searches. The Worker needs its own
egress path. Run `node tests/support/search-preflight.mjs` with authorized
configuration and check the per-case page counts. The [offline preflight
tests](../../tests/st/web-search.test.mjs) run with
`node --test --test-name-pattern=preflight tests/st/web-search.test.mjs`.

## Keep verified results and visible updates separate across rounds

In two independent private-task evaluations, the Worker repeated checks with
unchanged results after resuming. In a separate trace the first round ended
with multiple tool receipts but no finding shared with the user. A completed
tool call proves neither that the task is done nor that the user has seen an
update.

The [native continuation test](../../tests/st/run-continuation.test.mjs)
checks both a reported first round and a silent one. It verifies that the
existing tool-free final call carries the summary, then pairs an update with
an independent read in the resumed run. Run
`node --test tests/st/run-continuation.test.mjs` and
`.venv/bin/python tests/support/worker-stream.test.py` to check the final
round, missing progress tools and denied capabilities as well.

## Keep evidence accessible when a task continues

Two independent AppWorld trajectories repeated unchanged operations after
the first checkpoint. The checkpoint retained a short summary but lacked a
way to revisit the rest of an inline result. Exercise the
[restart path](../../tests/st/run-continuation.test.mjs) and
[page reader](../../tests/unit/tool-results.test.mjs) with
`node --test tests/st/run-continuation.test.mjs tests/unit/tool-results.test.mjs`.
Retrieve a detail beyond the summary without replaying the operation.
Reject a reference without a current attempt receipt or a matching checkpoint
when the original result fit inline.

## Leave the last action available before native finalization

Two isolated AppWorld tasks reached the final continuation round without
satisfying the simulator. The budget notice reserved an answer slot even
though Agent Core already supplies a separate tool-free call at the limit.
Exercise [the native continuation test](../../tests/st/run-continuation.test.mjs)
with `node --test tests/st/run-continuation.test.mjs`. Require the final
verification result to reach the answer and keep the same iteration cap.

## Keep evidence useful after a partial read

A continued task can spend its remaining turns reconstructing a result
that previously fit inline. A cursor after the excerpt disappears when the
checkpoint clips it. Check the prefix and reconstruct the original across
a Unicode boundary with `node --test tests/unit/tool-results.test.mjs`.
Keep explicit host limits and targeted reads intact.

A private history search can return the same excerpts in a different
order. Test reordered pages, subsets and changed excerpts with
`.venv/bin/python tests/support/tool-effect-policy.test.py`. Check access
again on a follow-up page with
`node --test tests/unit/memory-history-search.test.mjs`.

## Keep discovery receipts small when the schema is already loaded

Adding a private history option exposed a duplicate description on a
4,096-token route. The search receipt repeated text that Agent Core already
sent in the next tool declaration. Run
`node --test tests/st/model-history-window.test.mjs` and check that the
loaded tool retains its description and parameters, the receipt stays
compact, and the original tool completes after a cold restart.

## Keep the evidence needed to diagnose incomplete runs

A simulator dropped response tails before the execution host could page
them. Send a marker beyond the inline limit through the real bridge and
retrieve it by result ID without repeating the action. Check both the
first page and a later targeted read.

Concurrent jobs also exhausted retries during a shared throttle window.
Test a sibling Bot on the same Worker, an isolated model and a cancelled
wait. Preserve provider hints and explicit retry opt-outs. A cache experiment
that permits only one call should stop on rejection before its relay can
replace the upstream status with a local access error.

## Check recall before and after paging

Taking the first hit from every chat can bury several relevant turns from
one conversation. Mix the ranked and cross-session lists before applying
offsets. Check that changing the page size preserves every authorized hit.
Import each session in one transaction so a bad transcript cannot leave
half its turns in the full-text index.

## Distinguish tool discovery from a provider failure

The search fixture expected a public download tool in every initial menu.
When a conversation deferred it, the fake model failed before exercising
the intended provider error. Check the initial tools and request the exact
schema through Agent Core when needed. Run
`node --test tests/st/web-search.test.mjs` to verify both paths.

## Keep evidence when a research run times out

Timeouts can be the most expensive attempts in a paired comparison. Capture completed search and page receipts after cancellation using the same scoped counters as a finished attempt. Keep the timeout ungraded. Compare quality only on paired grades and report resource use across all attempts, including timeouts.

## Build independently of shard order

Run the headless package build in a clean checkout before testing shared UI libraries. The event tests import the local app library directly. A different shard can build Chat on demand, so a warm checkout or a particular shard assignment can hide a missing reference in the root build.

## Verify the tool menu when measuring proactive reports

The Verified profile requested updates but disabled both features that register
the private progress tool. Replays of Django 11265 and 12273 showed automatic
check-ins without a milestone. The [repair system test](../../tests/st/execution-benchmark.test.mjs)
checks the model-visible tools, records an actual milestone and requires a
separate patch submission. Run `node --test tests/st/execution-benchmark.test.mjs`.

## Align the simulator bridge and host deadlines

A 27.5-second simulator write outlasted the host default of 25 seconds.
The host correctly stopped with an unknown outcome before the bridge could
deliver the reply. Give only the simulator action time for the configured
reply window plus transport overhead. Preserve the command and task budgets
and never replay a write to hide an unknown outcome. Check the scoped timeout
with `node --test tests/st/long-horizon-benchmark.test.mjs`.

## Separate retrieval, progress and task completion

When exact phrases miss, share the bounded lookup window across alternate phrases using the same index terms as Agent Core. Recheck access after ranking, including when a turn disappeared. Test both a long primary phrase and a phrase without spaces.

A successful action receipt can leave the requested state incomplete. Verify affected items and totals before declaring completion. Exercise a slow pair of distinct actions separately from repeated identical calls. Replaying a receipt must neither create nor postpone the reminder. In live comparisons, keep the short reminder as a control before adding more instructions to verify work. Count accepted progress reports separately from automatic check-ins and from grader outcomes.

## Check the grader before adding an issue to a bank

A runnable source tree can still skip upstream test IDs or fail to build
a submitted program. Exercise the official negative and positive controls
in the actual runtime. Keep missing grades visible. For compiled tasks,
run a small executable in the task directory before trusting compiler tests.

## Preserve cadence when the daily sample covers the pool

Both Terminal-Bench and MCP-Atlas lost daily results when their daily selection
grew to the entire eligible pool. The collector rejected both 20-of-20 sample
archives. Validate weekly coverage separately from the reported mode. Run
`PYTHONPATH=dashboard-upstream/single-repo python tests/support/gaia-bench.test.py`
after applying the patches in [Dashboard CI](../../.github/workflows/dashboard.yml).
The [collector tests](../../tests/support/gaia-bench.test.py) cover both banks.

## Keep the fallback speaker out of the audience decision

In two independent runs with the intended speaker second in the roster,
the first Bot answered a request that named one teammate and excluded
another. In one case it even announced that it would leave the reply to
that teammate. Ask the selector for the intended member's ID and let the
host handle an uncertain or unassigned turn. Check the selection input
and the visible reply in the [Worker](../../tests/st/group-identity.test.mjs)
and [local CLI](../../tests/st/local-harness-room.test.mjs) with
`node --test tests/st/group-identity.test.mjs tests/st/local-harness-room.test.mjs`.

The same initial speaker also answered both a request for another member
and a request for silence when the sender disabled tools. The native host
had skipped freezing the eligible roster. The text-only test in the same
Worker suite checks both outcomes and the absence of tools after selection.

## Check protocol delimiters at every stream split

Two text-only replies contained a tool envelope with doubled full-width
bars around DSML. One followed ordinary prose and the other had no usable
answer. Check the [chunk filter](../../tests/support/worker-stream.test.py)
with `.venv/bin/python tests/support/worker-stream.test.py -k split_markers`.
Verify the recorded preview, final answer and host rejection of unfiltered
envelopes with `node --test tests/st/streaming.test.mjs tests/unit/room-turns.test.mjs`.

## Use the roster ID to distinguish speakers

In two rooms with identical display names and opposite first speakers, the
selector saw an empty list of silent members both times. Once it chose the
correct Bot, that Bot could still attribute the previous message to itself.
Check the routing history and the selected Bot's view separately. The
[Worker test](../../tests/st/group-identity.test.mjs) swaps processes before
the follow-up. The [local CLI tests](../../tests/st/local-harness-room.test.mjs)
rotate the first speaker and cover the 500-code-point boundary with emoji.
Run `node --test tests/st/{group-identity,local-harness-room}.test.mjs`.

## Keep preview limits independent of command success

Large writes from both a shell utility and a Python process exited early
when the preview reader closed the pipe. Drain the rest of the stream and
preserve the command status. The [simulator regression](../../tests/support/official/test_schedule.py)
checks a later file write and a deliberate nonzero exit on both sides of
the byte limit. Run `python tests/support/official/test_schedule.py`.

## Explain state that does not persist in a simulator

Two AppWorld replays repeatedly failed to read notes and groups after a
successful login. The Python interpreter retains variables, but AppWorld
builds a new request header for each call. Describe that boundary in the
adapter help. Keep task text, API arguments and scoring untouched. Run
`python tests/support/official/test_schedule.py` to check the
[adapter contract](../../tests/support/official/test_schedule.py).

## Account for the opening before reserving finalization

In local replays of SWE-bench 15128 and 15957, the model spent one admission on
an opening and nine on the task. Both runs hit the ten-call cap before the
tool-free answer. Asking the model to omit the opening left its admission
enabled. The execution runner now disables it with the SDK. The
[execution checks](../../tests/st/execution-benchmark.test.mjs) exercise the
option and verify a draft on turn eight, submission on nine and confirmation
on ten. Run `HYPERBOT_TEST_REAL_SANDBOX=1 node --test tests/st/execution-benchmark.test.mjs`
with the sandbox image available.

## Preserve operation failures across continuation

An AppWorld command returned a simulator exception through a completed tool call.
A sandbox export also failed after the command exited with zero. Keep the
original diagnostic and inspect the response envelope before clipping it.
A failed action cannot count toward a milestone. Test the
[restart path](../../tests/st/run-continuation.test.mjs) with
`node --test tests/st/run-continuation.test.mjs` and the model input and
milestone policy with `.venv/bin/python tests/support/worker-stream.test.py`
and `.venv/bin/python tests/support/tool-effect-policy.test.py`.
