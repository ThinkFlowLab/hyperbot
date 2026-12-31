# D-006 • Keep adopted decisions with their group

Date 2026-12-23 · Status implemented

## Context

A team can replace its recording Bot. A shared convention must remain
available after that change. Existing publisher grants can be withdrawn
by removing a Bot. Upgrading must preserve that expectation.

## Decision

Use an immutable ownership marker and group ID on the original journal
revision. Only an authorized human group owner addressing their opted-in
Bot can adopt or supersede a room decision. The recording Bot ID remains
the provenance key for the existing SQLite row and backup format. A later
confirmation through another Bot updates the same record, subject to a
scoped review, version check and message ordering. The group owner may
revoke it by room and version. Keep eligibility, evidence and authority
checks on the host. Extractors and retrieval providers remain replaceable.

## Consequences

The group can retain a decision after recorder removal. This is logical
ownership within the existing Bot journal. Physical deletion of a Bot row
would still require preserving its historical references. There is no
second source of truth or mandatory embedding service. Old notes and other
members' grants retain their prior lifetimes. Unresolved disagreements
and general meeting summaries are outside automatic adoption.

## Evidence

See [room ownership tests](../../tests/st/memory-group.test.mjs) and the
[restart comparison](../../examples/jiuwen-memory/README.md#verify-the-full-profile).
