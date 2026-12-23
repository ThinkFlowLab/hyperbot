---
name: hyperbot-review
description: Review a Hyperbot pull request for scope, compatibility, authorization and recovery.
---

Read AGENTS.md and docs/development/workflow.md. Review the diff against
the actual base. Report concrete failures with file, line and reproduction.

1. Count additions plus deletions. Require fewer than 1,000 changed lines and
   itemize any lockfile or generated-file exclusions. Check stacked PRs for
   `Depends on #N` and count open reviews for the package (maximum five).
2. Trace each change to an acceptance criterion. Check that the owning plugin
   works in its enabled profile and the minimal profile works without it.
3. Follow identity and conversation scope through discovery, tool execution,
   approval and handoff. Check grants again at execution.
4. Check transaction order, replay keys, lease and attempt bindings, event
   cursors and delivery retries. Exercise restart and partial startup cleanup.
5. Check HTTP, SDK, documentation, Worker schema and fixtures where affected.
   Verify regression evidence and distinguish live, simulated and skipped tests.
6. Flag repeated problems lacking a structural check. Confirm CI and independent
   approval on the latest push before recommending merge.
