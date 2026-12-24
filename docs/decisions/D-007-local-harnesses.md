# D-007 • Bind a local Bot to a native CLI

Date 2026-12-24 · Status proposed

## Context

A local operator can use several agent CLIs. Bots in one process need independent
agent choices and conversation histories, including after a server restart.

## Decision

Persist the stable harness ID on each Bot. Resolve it to an executable from a fixed
list of native CLIs. Check access and availability again at dispatch. Pass each turn
on stdin with fixed arguments and a fresh working directory. Never run discovery
commands, install packages, accept executable paths from clients or invoke a shell.
Use the final text or parse the CLI’s structured result without forwarding diagnostics.
Use [Agentex](https://www.npmjs.com/package/@agentex/agent/v/0.0.17) for execution,
cancellation and result handling. Pin the last published version before ACP support.
Use its native Codex, Claude, Cursor and OpenCode providers. Use its process provider
for Gemini, Pi and Copilot to keep prompts on stdin and avoid resuming sessions.
A worker thread limits which environment variables the SDK can forward to a CLI.

## Consequences

The default runtime has no CLI dependencies. Missing commands fail closed. Only
trusted CLIs are suitable because processes run as the server user. New commands
need explicit argument, permission and output handling. Codex uses ephemeral runs
with memory generation and recall disabled. Claude Code runs without session
persistence or automatic memory. Global configuration may still share local state.

Use the existing Hyperbot retriever and owner controls for cross-chat memory.
Resolve the audience before ranking, then recheck the selected notes before
sending the prompt and before delivering the reply. The CLI receives only
the selected text as reference material. Hyperbot handles explicit memory
commands and edits. Require per-Bot opt-in before the separate memory model
can extract preferences from private messages. Exclude local group turns.

## Evidence

See the [SDK tests](../../tests/local-harness.test.mjs),
[memory isolation tests](../../tests/local-harness-memory.test.mjs) and
[Chat journey](../../apps/chat/test/local-harness.test.mjs).
