# D-005 • Resolve scoped credential references on the host

2026-12-23 · Accepted on merge

## Context

[D-001](D-001-execution-grants.md) requires authorization at dispatch.
[D-004](D-004-connector-credentials.md) keeps connector credentials on the host.
Operators need to rotate a credential without distributing the new value to
Bots or restarting the Worker. A stored reference identifies a binding and
confers no authority.

## Decision

Publish the optional [CredentialVault port](../../packages/core/src/credential-vault.ts)
as `vaultServices.secrets` in `@hyperbot/core`. A host plugin declares the
service in `optional` and uses `host.get`. Minimal and personal profiles load
without a provider. A configured reference fails closed when resolution is
unavailable. Never fall back to a different account or an ambient token.

- `listMetadata(principal)` returns only owner-visible IDs, labels, kinds,
  capability bindings, update times and last-use times. Project these fields
  explicitly at public boundaries. Labels must contain no secrets.
- `resolve(ref, scope)` checks the current owner, application, Bot grant,
  capability, exact HTTPS origin, expiry and cancellation on each use. A
  null Bot identifies an explicitly authorized host mount, never a wildcard.
  Derive scope from trusted host state. Recheck after approval and on resume.
- Use `resolveCredential` for one operation. It retains the resolved revision
  and expiry and registers the exact value plus any scoped `redactValues`
  aliases with `secretRedactor` before use. Scrub output and error text and
  discard provider exceptions. Do not retain the accessor after the operation.
- Keep remote MCP `credential: { id, resolve }`. A future `{ id, secretRef }`
  selects the vault exclusively. Reject mixed forms, inline authorization
  conflicts and stdio references. Resolve inside the host loopback transport
  for each request and refresh. Keep the nonce, redirect and unmount rules
  of D-004. Close affected listeners on unbind or revocation.

Never write plaintext to Hyperbot SQLite, backups, logs, audit records,
Worker messages, prompts, tool arguments, shells, API responses or SSE.
Host-only rotation replaces a revision atomically. Check the expected
revision on writes. Unbinding must stop future resolution immediately.

## Consequences and delivery

1. An operator can supply a read-only adapter mapping configured handles
   to a host-only environment source. Exclude that source from child
   environments. For local writes, use an independently installed provider
   with authenticated envelope encryption, a versioned external master key
   and owner and entry IDs bound to ciphertext. Keep keys out of backups.
2. OS Keychain, 1Password and HashiCorp Vault adapters implement the same
   port and keep vendor-specific rotation in their own administration layer.
   Add MCP integration with rotation, revocation and echo tests before
   enabling references in deployed profiles.
3. Add a separate metadata-only Settings view and authorized write-only
   create, rotate, bind and delete actions. Defer browser filling to a
   separately approved origin-bound action. Payment cards, checkout,
   credential capture and password-manager UI are outside this decision.

## Evidence

`tests/unit/credential-vault.test.mjs` exercises omission, expiry, cancellation,
rotation and escaped echoes. The existing credential-results, MCP loopback,
mounted-credential and profile suites cover compatibility. No storage
provider or public secret endpoint is installed by this decision.
