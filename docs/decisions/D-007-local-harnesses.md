# D-007 • Bind a local Bot to a native CLI

Date 2026-12-24 · Status proposed

## Context

A local operator can use several agent CLIs. Bots in one process need independent
agent choices and conversation histories, including after a server restart.

## Decision

Store the native CLI ID on the Bot at creation. The optional execution plugin
resolves the selected adapter locally and rechecks authorization at dispatch.
Spawn installed CLIs directly with an explicit environment, without a shell or bridge.
Parse typed assistant events from each CLI. For Codex use the bundled
app-server JSON-RPC transport to receive deltas before message completion. Disable
analytics for these child processes. Only fall back to exec on an explicit unknown
subcommand before any protocol response.

Follow the [Orca session lifecycle](https://github.com/stablyai/orca/blob/294ff94/src/main/native-chat/agent-session-wire/termination/structured-agent-session-idle-sweep.ts)
for native multi-turn protocols. Keep the Codex thread, Claude Code stream-json
connection or Pi RPC session open only for the same workspace and native session.
Stop on cancellation, failure, executable replacement or host disposal. Retain up
to three idle processes for two minutes. A successful turn ends on a protocol
completion event. Single-turn commands must also exit successfully.

OpenCode supports an authenticated local server with streaming events. Start it on
loopback with a random password, verify anonymous access is rejected and bypass
HTTP proxies. Set a fixed session title to avoid a second model call.
Bind each process to one workspace. Retain at most two idle processes
for 60 seconds. Filter events by session, assistant message and text part. Never
resubmit a prompt after a transport failure.

Send the first visible text immediately. Batch later deltas for 40 ms and check access
before each preview write. Keep JSON and fenced responses out of the durable event log
until file parsing. The normal settlement path clears the preview and delivers the final
message exactly once.

Hyperbot owns message delivery, cancellation, access checks and history. Store native
session IDs in SQLite under the application, user, Bot, chat and harness. Consume each
binding before launch and restore it only when the reply commits. Revalidate earlier
file references and note digests before reuse. Rotate after 64 attachment turns or 100
distinct notes to bound the cost of checking old grants. Archive removes the binding.

Use a separate Codex home for both launch paths. Following
[Multica's per-task home design](https://github.com/multica-ai/multica/blob/main/server/internal/daemon/execenv/codex_home.go),
link file-based sign-in and mount only the current workspace's rollout directory.
Keep the session index, SQLite state and generated model configuration private to
the child. Ignore previous bindings on the first launch under this policy.

Use the host's connector grants for Codex, Claude Code and Pi. Disable inherited
MCP servers even when no tools are enabled. Record the source from the validated
provider and resolve the account from the saved binding. Group steps never include
an account label. Revocation invalidates the authorized tool set before another
call or result can pass through the bridge.

Use a per-Bot permission selector inspired by [Orca](https://github.com/stablyai/orca/blob/main/src/shared/agent-launch/permissions/codex-permission-policy.ts).
Expose only the managed scratch provider's command, patch and export tools to the
three native tool adapters. Keep CLI shells disabled. The host applies the same
mode before discovery and dispatch for built-in Bots, including Docker sandbox
calls. Manual approval cannot be replaced by an owner or model approval rule.
Key private scratch by the authorized session generation. Never share scratch
with another group run or an operator-configured project directory.

Read uploads through the scoped attachment reader. Pass approved text and images to
the CLI. Accept inline text files in the reply and register them with the existing artifact
store in the same transaction as the result. Ignore paths in replies. Resolve approved exports only inside managed scratch.

## Consequences

Removing a CLI fails closed. Reuse trades bounded idle memory for lower latency.
Remove staged inputs after each turn and the private directory on process exit.
The CLI may retain transcripts in its own storage. Only trusted adapters are suitable because they run as the server user.
Disable Codex memory and Claude auto memory. Global CLI state may still be shared.

Filter notes by audience before ranking. Recheck access before sending the prompt
and delivering the reply. Learning from private messages requires per-Bot opt-in.

## Evidence

See the [SDK tests](../../tests/st/local-harness.test.mjs),
[profile isolation tests](../../tests/st/local-harness-isolation.test.mjs),
[connector tests](../../tests/st/local-harness-connectors.test.mjs),
[streaming tests](../../tests/st/local-harness-stream.test.mjs),
[session and file tests](../../tests/st/local-harness-files.test.mjs),
[memory isolation tests](../../tests/st/local-harness-memory.test.mjs) and
[Chat journey](../../apps/chat/test/local-harness.test.mjs).
