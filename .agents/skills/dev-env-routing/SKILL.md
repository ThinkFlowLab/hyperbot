---
name: dev-env-routing
description: Choose an environment for Hyperbot development, CI and platform verification.
---

1. Use Cursor for the team development workflow. Edit the local checkout,
   run the focused [checks](../../../AGENTS.md#verifying-a-change) and
   record the current commit and any uncommitted changes.
2. Use GitHub Actions for CI. Match all required jobs to the PR head. Report
   real desktop and live provider results separately from fixture results.
3. Use hk2 for dedicated Linux or GPU verification when access is available.
   Check the revision and runtime versions before testing. For GPU cases
   record the device and driver. Use an isolated test directory and synthetic
   inputs. Keep credentials and private data in the authorized environment.
4. If a target is unavailable, report the missing prerequisite. A local
   simulation cannot establish a result on a different machine.
