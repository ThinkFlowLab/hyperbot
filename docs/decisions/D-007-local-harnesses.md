# D-007 • Bind a local Bot to a native CLI

Date 2026-12-24 · Status proposed

## Context

A local operator can use several agent CLIs. Bots in one process need independent
agent choices and conversation histories, including after a server restart.

## Decision

Store the native CLI ID on the Bot at creation. The optional execution plugin
resolves the selected adapter locally and rechecks authorization at dispatch.
[Paperclip](https://github.com/paperclipai/paperclip) runs each CLI in a fresh directory
and parses native events. Copilot returns plain text. Pin 2026.707.0 to avoid the ACP
dependencies added in 2026.720.0. Limit inherited variables in a worker and use stdin.
Hyperbot owns message delivery, cancellation, access checks and history. Store native
session IDs in SQLite under the application, user, Bot, chat and harness. Consume each
binding before launch and restore it only when the reply commits. Revalidate earlier
file references and note digests before reuse. Rotate after 64 attachment turns or 100
distinct notes to bound the cost of checking old grants. Archive removes the binding.

Read uploads through the scoped attachment reader. Pass approved text and images to
the CLI. Accept inline text files in the reply and register them with the existing artifact
store in the same transaction as the result. Never open a path supplied by the agent.

## Consequences

The default runtime keeps working without Paperclip. Adapter removal fails closed.
A fresh process per turn adds startup time. Recreate the same private directory for
a session and remove its contents after each turn. The CLI may retain transcripts in
its own storage. Only trusted adapters are suitable because they run as the server user.
Disable Codex memory and Claude auto memory. Global CLI state may still be shared.

Filter notes by audience before ranking. Recheck access before sending the prompt
and delivering the reply. Learning from private messages requires per-Bot opt-in.

## Evidence

See the [SDK tests](../../tests/local-harness.test.mjs),
[session and file tests](../../tests/local-harness-files.test.mjs),
[memory isolation tests](../../tests/local-harness-memory.test.mjs) and
[Chat journey](../../apps/chat/test/local-harness.test.mjs).
