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
