# D-002 • Reuse the Agent Core goal lifecycle

Recorded 2026-12-13. Status proposed. Tracks [#178](https://github.com/ThinkFlowLab/hyperbot/issues/178).

## Context

Hyperbot uses openJiuwen 0.1.21. Its PersistentAgent accepts one round
per execution. The supported-mode check in
`openjiuwen.harness.persistent_agent.execution.entries` rejects
`enable_task_loop=True`. A single round can include tool calls, pauses
and resumptions. A longer goal can span several rounds.

## Proposed decision

Use Agent Core's `GoalManager` for goal transitions and assessments.
Keep the native goal ID and revision on each attempt. Use the existing
Hyperbot execution path for each round, including its authorization,
approval and tool receipts. Check current permissions before dispatch
as described in [D-001](D-001-execution-grants.md).

Pausing a goal stops future work. It allows an active attempt to record
its assessment. An idle resume changes the revision. Reject stale results
and count usage only for the matching attempt.

## Consequences

The native event manager deduplicates pending work within one session.
The host still needs a durable binding between a goal attempt and its run
to recover after process loss. Before enabling the feature, verify that
a second Worker can recover the goal and pending approvals without
repeating a tool effect. Test budget enforcement independently of usage
recording.

## Evidence

Run `.venv/bin/python tests/support/agent-goals.test.py` from the root.
The [compatibility tests](../../tests/support/agent-goals.test.py) replace
the manager while keeping the same session. They cover scheduling,
pause, resume, stale assessments and token accounting. Cross-process
recovery and the public goal API remain open in #178.
