---
name: pstack-house-rules
description: Apply Hyperbot's review and verification rules when using optional pstack guides.
---

Use the [contribution rules](../../../CONTRIBUTING.md) and
[review workflow](../../../docs/development/workflow.md) first. These house
rules take precedence over upstream guidance.

Run `python3 .agents/skills/pstack-house-rules/install.py` from the root
with GitHub CLI available to install the selected MIT guides locally.
The installer fetches Markdown and the license at a pinned revision.
Read the selected guide under `upstream/skills/<name>/SKILL.md` manually.
The files stay in this checkout. No editor hooks or global settings change.

- Choose a guide from the installer list for the current task. Ignore
  references to other plugins, nested commands or additional workflows.
- For babysit, use check mode only. Inspect `gh pr checks NUMBER` and
  `gh pr view NUMBER`. Report failures and pending reviews.
- Exclude automated shipping, autopilot, automatic commits and merges.
  A guide grants no permission to publish, access services or delegate.
- Keep evidence free of private inputs. Report the tested commit and
  distinguish live, simulated and skipped checks.
