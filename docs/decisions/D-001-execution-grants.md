# D-001 • Verify permissions at execution

Recorded 2026-12-13. Status accepted. This documents existing host behavior.

## Context

A Worker may retain a tool declaration while a conversation is active.
The owner can revoke a grant during that interval.

## Decision

The host checks the current grant and approval requirements when a tool
runs. The receiving Bot supplies the identity for a group handoff. A stored
declaration alone cannot authorize a call.

## Consequences

A previously advertised tool can fail safely at dispatch. The client must
handle a refusal. Exercise the boundary with the [prefix stability test](../../tests/st/prefix-stability.test.mjs)
and the [bounded read program test](../../tests/st/read-program.test.mjs).
