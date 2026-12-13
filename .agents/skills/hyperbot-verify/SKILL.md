---
name: hyperbot-verify
description: Select and run Hyperbot checks by changed behavior and report reproducible evidence before review or release.
---

Read [AGENTS.md](../../../AGENTS.md) and the [feature map](features.md).
Inspect the actual base diff and identify which client, profile and persisted
state can observe the change. Choose every applicable row.

1. Install the pinned dependencies and run `pnpm build`. Node tests use the
   compiled packages. Build each affected reference application separately.
2. Start at the first public boundary that can reproduce the change. Capture
   the previous failure for a fix. Check both enabled and omitted capabilities.
3. Run the broader suites in the map. For persistent work, retry with the
   same key, restart the host and check the delivered result and event cursor.
4. Report the commit, environment, commands, pass/fail/skip counts and a
   sanitized link to each external job. Identify fixture, live provider and
   real desktop evidence separately. Record a missing prerequisite as blocked.
5. Before a release, use the [release checklist](../../../CHANGELOG.md).
   When a run exposes a gap, add a regression test and update the map in
   the same PR. Follow the [recurrence rule](../../../docs/development/lessons.md).

## Launch Chat

From the root, follow the [quickstart](../../../docs/quickstart.md) for
dependencies. Run `pnpm build` and `pnpm build:chat`. Install the matching
Chromium with `pnpm --filter @hyperbot/chat exec playwright install chromium`
if necessary. The [Chat journeys](features/README.md) launch their own
services on temporary loopback ports. Each starts with a fresh database,
test access key and isolated browser. No live provider account is needed.

## Doctor

Check the checkout, Python environment and default Chromium binary before
the first drive and after a failure. Use Node 24 and Python 3.12.

```sh
git rev-parse HEAD
node --version
.venv/bin/python --version
node --input-type=module -e '
  import { chromium } from "./apps/chat/node_modules/playwright/index.mjs"
  import { accessSync } from "node:fs"
  accessSync(chromium.executablePath(), 1)
  await import("./apps/chat/dist/server.js")
'
```

## Drive and evidence

Run all three journeys with the [Chat harness](../../../apps/chat/test/chat.test.mjs).
Each test signs in and waits for its Bot or inbox before acting.

```sh
mkdir -p test-results
proof=$(mktemp -d test-results/chat-proof.XXXXXX)
echo "$proof"
node --test --test-name-pattern='^(the chat composer uploads|Chat previews and approves|Chat shows private specialist)' \
  --test-reporter=spec --test-reporter-destination=stdout \
  --test-reporter=junit --test-reporter-destination="$proof/results.xml" \
  apps/chat/test/chat.test.mjs
test -s "$proof/results.xml"
```

## Cleanup

The test hooks close the browser and servers and dispose of test state.
Wait for Node to exit. Require three named passes, no skips and a nonempty
JUnit report in the printed directory. Keep that report with the tested
commit. Use a new directory on retry.
