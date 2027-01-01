# D-009 • Host one Hyperbot instance per isolation boundary

2027-01-01 · Proposed · [RFC #793](https://github.com/ThinkFlowLab/hyperbot/issues/793)

## Context

The [server image](../../Dockerfile) already runs the Node API and its
loopback Python Worker together. One process owns the SQLite writer lock.
Cloud operators need to know where persistent state, caller authentication
and recovery belong before choosing a hosting platform.

## Proposed decision

Start with single-instance hosting (Path A). Give each independent user or
trusted workspace its own instance, credentials and persistent data root.
Terminate TLS at the gateway, authenticate the caller and route HTTP and
server-sent events to the same instance. Keep the owner token at the server
boundary. Preserve Hyperbot's per-application and per-user access checks.

A platform can reuse that image for per-user sandboxes (Path B). The
platform would own scheduling, routing, secret injection and checkpoints.
Keep the [container contract](../operations.md) generic. Use the existing
HTTP and SSE endpoints and adapt any platform-specific protocol at the
gateway. Keep the Docker socket outside the instance. Defer a shared
multi-replica backend (Path C) until a measured concurrency or collaboration
requirement justifies changing storage and event delivery.

## Consequences

- Keep one writer for each data root. Mount durable storage at `/data` and
  avoid a separate database path when snapshotting the root.
- Route traffic only while `/health/ready` succeeds. Use `/health/live` for
  process liveness. Keep the Worker on loopback.
- Stop routing, send SIGTERM and allow at least 30 seconds for shutdown.
  Wait for the process to exit before snapshotting the entire root or
  starting its replacement. Check the restored owner's data and attachments
  before resuming traffic.

## Evidence and open questions

The [container contract tests](../../tests/st/sandbox-container-contract.test.mjs)
exercise binding, readiness, drain, WAL checkpoint and lock release.
Run them with `node --test tests/st/sandbox-container-contract.test.mjs`.
They use local storage. Before supporting an orchestrator, verify locking
and crash recovery on its actual storage, restore a checkpoint with the
pinned Worker version, and test reconnecting a client during replacement.
Maintainers still need to choose the supported deployment tiers and decide
whether to ship a reverse-proxy example.
