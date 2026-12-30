# From issue to merge

1. **Open an issue.** Describe the problem, a proposed approach and observable
   acceptance criteria. Use synthetic examples and remove secrets from logs.
2. **Triage.** A maintainer checks duplicates, classifies the change as a bug
   or feature, assigns priority and picks a milestone when the target is known.
   Resolve open product decisions before implementing the affected part.
3. **Develop.** Follow the [contribution rules](../../CONTRIBUTING.md).
   Split broad changes along testable boundaries. Include a regression test
   for a bug and update the affected documentation.
4. **Open a PR.** Link the issue. Use `Refs #N` for partial work and
   `Closes #N` when the change completes the acceptance criteria. Include
   commands, outcomes, skipped checks and dependencies. Keep live data private.
5. **Review.** Start with [hyperbot-review](../../.agents/skills/hyperbot-review/SKILL.md).
   Address feedback, rerun affected checks and get approval for the latest push
   from someone other than the author. AI approval counts only from a separate
   reviewer bot account. Comments alone do not count.
6. **Merge.** Check the required-checks job and approval on the current head.
   After approval, add the PR to the merge queue for `main`. GitHub runs
   `Hyperbot required checks` on the merge group with the latest base and
   earlier queued changes. If a check fails, inspect the group run and fix
   the failure before requeuing. An administrator explicitly listed for
   bypass may merge directly. Merge stacks from the bottom, retarget each
   remaining PR and verify its diff. Confirm the linked issue's outcome.
