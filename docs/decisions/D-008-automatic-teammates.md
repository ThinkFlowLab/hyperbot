# D-008 • Resolve automatic teammates during handoff

2026-12-26 · Proposed

## Context

A personal application may need an independent reviewer without knowing a Bot ID. Adding every owned Bot to the room would expose unrelated conversations to a larger set of participants. A separate routing call adds work to simple turns.

## Decision

An owner opts a dedicated group into automatic teammates. For an eligible Home turn the host advertises the eligible managed role descriptions through the delegate tool. It checks the current owner, features, membership, tool attempt, selected files and handoff policy. SQLite commits the new Bot, membership and child Run together. The model supplies a durable role name, description, capabilities and instructions separately from the task. Search ranks the eligible roster. The model compares the roles by meaning. The optional ensure step stages a role on the current attempt, allowing the final delegate call to commit it atomically. For implicit deduplication the host requires matching normalized duties and either a matching name or the same set of multiple capabilities. Different occupations can share generic skills and project names. Home can choose an eligible ID explicitly when equivalent duties are expressed differently. The host checks eligibility again inside the transaction.

A mapping belongs to one owner, Home Bot and role. Different groups can reuse that Bot while keeping conversation histories separate. Removing a member prevents automatic rejoining in that group. A private Bot with a similar name has no effect on selection.

## Consequences

The application profile can use this mechanism. Private chats, ordinary groups, unattended Runs and service principals have no provisioning path through this tool. At most 32 active managed roles are allowed per Home to bound growth and discovery cost. New Bots can request the Home Bot's enabled time, clarification and text artifact tools. Other requests confer no grants. Reuse never changes a profile or expands privileges. Personal capture is disabled initially. Active room members can read public room content.

## Project sessions

The owner-visible group remains the delivery address. Managed child Runs use a native Bot session per group, Bot and normalized project label. A stable Run binding survives retries. Unmanaged and private conversations keep the original default session. Only previous delegated instructions and published answers from that project enter the child history. Project labels guide context selection within one shared group and do not narrow its membership or file grants.

## Evidence

See [automatic teammate tests](../../tests/st/automatic-teams.test.mjs) and [schema migration tests](../../tests/st/sqlite-baseline.test.mjs).

For first-turn acceptance, dispatch DeepSeek API acceptance on main with
`team_checks`. The [live probe](../../tests/live/project-revisions.mjs)
starts three independent teams. A simple answer leaves the roster empty.
The next request asks for a decision under constraints without mentioning
a teammate. Check for one delegate call, one successful child and a public
answer by that child. Score corrected calls separately from first passes.
The probe also checks interleaved revisions in English and Chinese.
