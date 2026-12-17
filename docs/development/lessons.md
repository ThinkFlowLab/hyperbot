# Recurring failures

On the second occurrence of the same failure, add a check at the earliest
boundary that can prevent it. Prefer a type or contract, then an automated
test or lint check, then a review rule or skill, then documentation.

Append an entry for each fix with the trigger, evidence from both occurrences,
and a link to the check and the command that exercises it.

## Skill fixtures on systems with indirect temporary directories

The Skill size tests and the Python plan recovery test both failed on
macOS when the temporary directory used `/var` and the physical path used
`/private/var`. Resolve the trusted fixture root before registering a
Skill. Keep the candidate path unchanged so the catalog can reject links.
Compare the reviewed export with its canonical destination.

Run `node --test tests/skill-read-limits.test.mjs tests/python-plan.test.mjs`.
Both tests create explicit aliases to exercise the boundary on Linux too.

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

## Active search in HX-73

- **Trigger.** Automatic recall can retrieve indexed notes outside the recent
  window. The original archive let the model see the signature before search.
- **Evidence.** Both trusted runs linked above failed the search receipt check.
  A local Chromium run with a scripted model reproduced the missing receipt.
- **Check.** Run `node --test tests/agent-capabilities.test.mjs` to check the
  shared archive against SQLite recall and focused search. The live case still
  requires the exact signature and completed search receipts in Chat and the SDK.
- **Repeat.** The [December 16 run](https://github.com/ThinkFlowLab/hyperbot/actions/runs/49872291324/job/153685471048)
  delivered the expected value on the SDK follow-up but its note search
  did not return the saved value. A historical turn was read. The fixture
  above now also checks focused retrieval after the owner edits a note.
  The live check reports search counts and result sizes without note text.

## Live code delivery and follow-up instructions

The final code delivery receipt ended with a full-width period in
[HB-080](https://github.com/ThinkFlowLab/hyperbot/actions/runs/48848932288/job/150208793165)
and [HB-078](https://github.com/ThinkFlowLab/hyperbot/actions/runs/49010799206/job/150749296031).
The second run also recorded a follow-up in HB-083 but omitted it from
the final reply. Preserve both the steering receipt and the output check.

The [live instructions](../../apps/chat/test/gaia-100-cases.mjs) specify
the ASCII terminator and both reply formats before the user chooses.
Run `node --test tests/browser-prompts.test.mjs` to check the formats and
keep future input out of the prompt. After building Chat, run
`HYPERBOT_GAIA_CASE='^HB-(078|080|083)$' pnpm test:chat:gaia100` with the
fixture model. Confirm live behavior in the next trusted integration run.
These browser cases retain their original scoring rules.

## Result pages that exceed the inline limit

A 3,000-unit page under a 1,024-unit inline limit and a control-heavy report
under a 24,576-unit limit both produced a new result ID on continuation.
Check the serialized page size and reconstruct the original report with
`node --test tests/skill-read-limits.test.mjs tests/host-attachment-tools.test.mjs`.
The [host scenario](../../tests/host-attachment-tools.test.mjs) follows the
offsets through Agent Core after a single claim.

## Failed model calls in GAIA

[December 15](https://github.com/ThinkFlowLab/hyperbot/actions/runs/49619181369)
and [December 16](https://github.com/ThinkFlowLab/hyperbot/actions/runs/49875153759)
UTC both reported only `failed` for failed runs. Their underlying causes remain
unknown. Run `node --test tests/usage.test.mjs` for the [local HTTP rejection
fixture](../../tests/usage.test.mjs) and `python tests/support/gaia-official.test.py`
for the redacted last-call aggregate.

## Temporary webpage failures

### Distinguish missing text from a failed request

The first article alone reached the downloaded batch on a shipping page.
An inline notice that exactly filled the preview also hid a later amendment
without a truncation flag. Exercise the [reader limits](../../tests/support/worker-readers.test.py)
and [SDK delivery](../../tests/gaia-capability-system.test.mjs) together with
`node --test tests/gaia-capability-system.test.mjs`.

### Keep merged cells in their columns

A shipping notice lost its mass unit and shifted a port under the region
header. A sales report lost the second month under a merged heading.
Check the [HTML grid](../../tests/support/worker-readers.test.py) and
[SDK batch and inline reads](../../tests/gaia-capability-system.test.mjs)
with `node --test tests/gaia-capability-system.test.mjs`.

### Recover after a failed transport

Both a simulated timeout and a dropped HTTP body left a failed page cached
for the rest of the run. A second request could not collect evidence. Keep
retry eligibility separate from page admission and DNS policy. Run
`node --test tests/web-search.test.mjs tests/gaia-capability-system.test.mjs`
for [deduplication and retry limits](../../tests/web-search.test.mjs) and
[end-to-end transport recovery](../../tests/gaia-capability-system.test.mjs).
