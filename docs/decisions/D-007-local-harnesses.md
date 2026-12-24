# D-007 • Bind a local Bot to an acpx agent

Date 2026-12-24 · Status proposed

## Context

A local operator can use several agent CLIs. Bots in one process need independent
agent choices and conversation histories, including after a server restart.

## Decision

Store the acpx registry ID on the Bot at creation. The optional execution plugin
resolves the selected adapter locally and rechecks authorization at dispatch.
The queue sends a bounded snapshot of recent messages to a one-shot acpx session.
Hyperbot owns message delivery, cancellation and history. No CLI session ID or
provider credential is part of the Bot profile.

## Consequences

The default runtime keeps working without acpx. Adapter removal fails closed.
A fresh process per turn adds startup time and discards agent-specific session
state. Only trusted local adapters are suitable because they run as the server user.

An acpx one-shot session alone does not isolate a CLI's own cross-chat memories.
The Codex ACP adapter can create a second thread to generate a title without the
session configuration. Pass its ephemeral flag on `session/new` to skip this step,
and disable memory generation and recall for the main thread. Disable auto memory
for Claude Code. Other adapters and global configuration can still share local state.
Keep long-term Hyperbot memory out of the prompt until an operator can explicitly
control which facts a local adapter may receive.

## Evidence

See the [SDK tests](../../tests/local-harness.test.mjs) and
[Chat journey](../../apps/chat/test/local-harness.test.mjs).
