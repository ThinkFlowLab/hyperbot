# D-004 • Keep connector credentials on the host

2026-12-22 · Accepted

## Context

A model can read tool content and upstream errors. A local shell and the Worker are separate trust boundaries. Tool access under [D-001](D-001-execution-grants.md) does not authorize credential export.

## Decision

Connector-owned credentials have empty shell scope by default. Keep them in host memory, outside process environment updates, catalog metadata, audit data and Bot configuration. Use a host resolver for remote MCP authorization. For migration, accept inline authorization only at the host boundary. Forward requests to the configured endpoint through a loopback listener with a fresh bearer nonce. Disable redirects and invalidate the listener on removal. An explicitly approved stdio process still receives its dedicated environment.

Strip resolved values, including JSON-escaped variants, before returning tool text. Use longest-first matching in one pass. Discard arbitrary exception messages. Custom transports that resolve their own secrets provide a redactor.

## Consequences and evidence

A Worker must share loopback with the host for remote MCP. A nonce allows access to one mount for its lifetime. Never log the nonce. Filtering cannot cover arbitrary transformations of a secret by an untrusted upstream. Only use trusted servers.

`tests/unit/credential-results.test.mjs` checks serialized credential echoes, errors, MCP tool descriptions and short values.
