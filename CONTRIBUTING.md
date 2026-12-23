# Contributing to Hyperbot

Start with the [issue and review workflow](docs/development/workflow.md). See
[AGENTS.md](AGENTS.md) for package boundaries, setup and test commands.

- Keep each PR below 1,000 changed lines, counting additions and deletions.
  Report lockfiles and generated files separately if excluded.
- Make each change verifiable in isolation. For a stack, target the preceding
  branch and write `Depends on #N` in the PR body.
- Check the open PRs for the affected package before starting another.
  Keep at most five in review for the same package.
- Write documentation in English and update it alongside behavior changes.
- When a failure recurs, add a structural check. Record the trigger, both
  occurrences and the check in [lessons](docs/development/lessons.md).

## Optional development tools

If using pstack, follow the project's house rules first. Use only the
skills listed in the [evolution guide](https://github.com/ThinkFlowLab/hyperbot/issues/116).

| When | Skill |
| --- | --- |
| Before splitting work or reviewing overlapping packages | `blast-radius` |
| Before requesting review, to collect reproducible evidence | `show-me-your-work` |
| Before interpreting a performance or GAIA change | `benchmark-checklist` |
| While checking pending reviews and CI | `babysit` in check mode only |
| When a problem recurs | `correct` |

Use [hyperbot-review](.agents/skills/hyperbot-review/SKILL.md) for review.
