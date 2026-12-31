# D-003 • Attach named capability references in the platform

Recorded 2026-12-22. Status accepted. Tracks [#494](https://github.com/ThinkFlowLab/hyperbot/issues/494).

## Context

A Bot may need both a Skill and an MCP tool. Each provider owns its
permissions and runtime protocol. Minimal installations can omit MCP.

## Decision

Use an optional in-memory configuration helper in `@hyperbot/platform`.
Each pack contains typed references to existing catalog entries. Attaching
a pack selects a subset of explicitly granted Bot IDs. Selection preserves
the exact user, application, group and automation scope on each grant.
The platform stores no credentials or tool implementations in a pack.
[D-001](D-001-execution-grants.md) still requires dispatch-time checks,
revision matching and the provider's original approval policy.

Use MCP for a server with its own tools and host-resolved secret references.
Use Composio for managed account linking and subscribed triggers. Neither
transport depends on the other or on pack configuration.

## Consequences

The host owns persistence and publishes a new configuration after edits.
Removing an entry prunes all packs. Recreating the ID does not reattach it.
Detaching one pack preserves references through other attached packs.
An empty pack loses its attachments. Previously issued tool offers must
still pass provider checks against the updated configuration.

## Evidence

`tests/st/capability-packs.test.mjs` exercises grants, Bot attachment and removal.
`tests/st/profiles.test.mjs` verifies optional-provider isolation.
