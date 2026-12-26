# D-008 • Resolve automatic teammates during handoff

2026-12-26 · Proposed

## Context

A personal application may need an independent reviewer without knowing a Bot ID. Adding every owned Bot to the room would expose unrelated conversations to a larger set of participants. A separate routing call adds work to simple turns.

## Decision

An owner opts a dedicated group into automatic teammates. For an eligible Home turn the host advertises bounded capability choices through the existing delegate tool. It checks the current owner, features, membership, tool attempt, selected files and handoff policy. SQLite commits the new Bot, membership and child Run together. The model supplies the task, while the host selects the persistent instructions and initial tool grants.

A mapping belongs to one owner, Home Bot and capability. Different groups can reuse that Bot while keeping conversation histories separate. Removing a member prevents automatic rejoining in that group. A private Bot with a similar name has no effect on selection.

## Consequences

The application profile can use this mechanism. Private chats, ordinary groups, unattended Runs and service principals have no provisioning path through this tool. Each catalog entry can create at most one Bot per Home. Initial profiles have no optional tools and personal capture is disabled. Active room members can read public room content.

## Evidence

See [automatic teammate tests](../../tests/automatic-teams.test.mjs) and [schema migration tests](../../tests/sqlite-baseline.test.mjs).
