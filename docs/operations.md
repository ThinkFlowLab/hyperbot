# Operations

## Configuration

Use [.env.example](../.env.example) as a starting point. Keep secrets in the service's environment or an ignored local file. For independent processes, export configuration as shown in [Getting started](getting-started.md#separate-api-and-worker).

| Area | Variables and defaults |
| --- | --- |
| API | `HYPERBOT_API_TOKEN`, `HYPERBOT_PORT=8701`, `HYPERBOT_DB=data/hyperbot.sqlite`, `HYPERBOT_LOG_LEVEL=info` |
| Worker | `HYPERBOT_WORKER_TOKEN`, `HYPERBOT_WORKER_PORT=8702`, `HYPERBOT_WORKER_URL=http://127.0.0.1:8702`, model ID, API base, and key |
| Execution | `HYPERBOT_MAX_ACTIVE_RUNS=2`, `HYPERBOT_MODEL_ACCEPTS_IMAGES` |
| Desktop | `HYPERBOT_DESKTOP_IMAGE`, `HYPERBOT_DESKTOP_SOCKET`, `HYPERBOT_DESKTOP_TOKEN`, `HYPERBOT_DESKTOP_LIMIT=2`, `HYPERBOT_DESKTOP_IDLE_MS=600000` |
| Apps | `HYPERBOT_API_URL`, `HYPERBOT_CHAT_*`, `HYPERBOT_TASK_*` |
| Connectors | `HYPERBOT_COMPOSIO_API_KEY`, `HYPERBOT_COMPOSIO_TOOLKITS`, `HYPERBOT_COMPOSIO_WEBHOOK_SECRET`, `HYPERBOT_PUBLIC_URL` |
| Customization | `HYPERBOT_PROFILE` |

Create or select a Composio project for your deployment and set its key as a server-side secret in `HYPERBOT_COMPOSIO_API_KEY`. The example environment leaves it blank. Each Chat user links their own account through the deployment’s Composio project.

For discovered toolkits, Hyperbot saves the last successful catalog beside the database as `<database>.composio-catalog.json`. A restart can display that project’s catalog while the API refreshes it in the background. The cache contains app metadata and a project fingerprint. OAuth credentials stay with Composio. Hyperbot stores tool grants in its runtime database.

With a Composio project key and no `HYPERBOT_COMPOSIO_TOOLKITS` policy, the built-in connector discovers the project's apps and loads available tools for each linked account. An explicit toolkit policy restricts the catalog and can designate known read-only tools or configure trigger subscriptions. Hosted authorization sends the user back to `HYPERBOT_PUBLIC_URL`, which defaults to the local API address.

When running long research jobs under load, set `HYPERBOT_WORKER_CONTROL_TIMEOUT_SECONDS=240` on both the API and the Worker. Set it before launching `headless.js serve` to configure both child processes. The setting accepts whole seconds from 1 to 3600. An unset value or 0 selects the per-operation defaults. The default wait is 15 seconds for step admission, receipt lookup and finished-result collection, and 7 seconds for persistent continuation validation. On an admission timeout, the API can check the same execution receipt once on the same Worker without resubmitting the step. The API allows two additional seconds for the continuation response. Its stream idle timer uses the larger of 30 minutes and the configured wait plus two seconds. Each heartbeat refreshes that timer. The headless launcher allows 120 seconds for the Worker to announce its address.

For Host Executions with a tool catalog, a provider output limit can cut off tool arguments even when the host returns a valid ticket. If no visible text accompanied the calls, the Worker discards that entire batch before dispatch. It allows one new model iteration per Worker step to plan smaller calls under the existing budget and approval rules. A repeated truncation in the same step stops execution. This recovery requires the gateway to preserve the provider's finish reason.

The host owns command deadlines and execution receipts. For expensive shell work, bound the subprocess and leave room for termination and cleanup before the outer deadline. The Worker can suggest this when commands travel through opaque tickets. Only the host can enforce the deadline or reconcile an unknown effect. Check the original operation and its outputs before considering another attempt.

Keep the worker on loopback. Stop the API before stopping the worker so active work has time to checkpoint. The standalone API gives in-flight work five seconds to drain. The personal launcher allows 25 seconds and manages shutdown order. After the drain window, the API asks the worker to stop remaining executions by execution ID. The [backup CLI](../apps/server/src/backup-cli.ts) and [server entry point](../apps/server/src/main.ts) are also included in the headless candidate.

The execution plugin opens its own ephemeral loopback listener for Agent Core callbacks. Keep the TypeScript runtime and Python worker in the same network namespace so the Worker can reach that listener.

## Container image

The isolated HTML reader needs writable temporary storage. It uses a private temporary home for each parser process and can run under a numeric UID without a home directory or write access to the application tree.

The root [Dockerfile](../Dockerfile) builds a generic single-instance server image that runs the Node API and the Python Worker in one container. It runs as the non-root user `10001`, uses `tini` as PID 1, declares an empty `CMD`, and reads its configuration only from environment variables and mounted files. It does not need a Docker socket; Docker sandboxes and desktops stay optional and are unavailable without one.

```sh
docker build -t hyperbot-server .
docker run --rm -p 127.0.0.1:8701:8701 -v hyperbot-data:/data \
  -e HYPERBOT_API_TOKEN=... -e DEEPSEEK_API_KEY=... hyperbot-server
```

| Setting | Behavior |
| --- | --- |
| `HYPERBOT_HOST` | API listen address. Defaults to `127.0.0.1`; the image sets `0.0.0.0`. The Python Worker and the agent callback channel always stay on `127.0.0.1`. |
| `HYPERBOT_DATA_DIR` | One data root. When `HYPERBOT_DB` is unset, the database is `<HYPERBOT_DATA_DIR>/hyperbot.sqlite`, and `artifacts/` and the default `github.key` live beside it. An explicit `HYPERBOT_DB` wins. The image sets `/data`. A vault enabled by a server extension should use a file in the same directory. |
| `HYPERBOT_SHARE_MODEL_TRANSPORT` | Optional, off by default. Set to `1` to let the default model catalog borrow the matching OpenAI-compatible HTTPS inference pool on openJiuwen 0.1.23. Requires a direct base URL and the same credential. The catalog uses the provider’s verified system trust store in this mode. Proxy or custom CA environment settings, other versions and incompatible clients retain independent discovery. This does not change catalog expiry, timeouts, redirects or hosted per-user model selection. |
| `HYPERBOT_ALLOW_INSECURE_MODEL_HTTP` | `1` or `true` lets `HYPERBOT_MODEL_URL` use plain HTTP for a non-loopback host, for a model gateway on a trusted private network. Otherwise remote model URLs must use HTTPS. |

Orchestrators can probe `GET /health/live` and `GET /health/ready` without credentials. Liveness returns `200 {"status":"ok"}` once the API listens. Readiness returns `200 {"status":"ready"}` when the database responds and the Worker and its model catalog are usable, and `503 {"status":"not_ready"}` otherwise, including while the server shuts down. Neither probe returns diagnostics; `GET /v1/health` and `GET /v1/diagnostics` still require the owner credential.

On `SIGTERM` or `SIGINT` the API stops admitting work, drains active runs, checkpoints and truncates the SQLite WAL, closes the database and releases the `.hyperbot-instance.sqlite` lock. Allow a stop grace period of at least 30 seconds.

## Native GitHub

### Sign in with a device code

With `pnpm full` and the default local operator, install the [GitHub CLI](https://cli.github.com/) on the API host. No Composio key, GitHub App registration, PAT or callback URL is required. In **Connected apps**, select **GitHub CLI → Connect**. Enter the code from Hyperbot on `https://github.com/login/device` and review the requested access. Use **Open authorization page** if the popup is blocked. Keep the dialog open until it shows your account. Closing it cancels a pending login.

The CLI requests account access that can include private repositories. Sign in only on a trusted host. Ask a private Bot to list your repositories, then check the exact `owner/repo` and read a file. The connector uses `gh api` with a separate CLI profile for each connection. It ignores the host's default CLI session and token environment variables. If your network requires a proxy or a private CA, set `HTTPS_PROXY`, `NO_PROXY`, `SSL_CERT_FILE` or `SSL_CERT_DIR` on the API host as needed. Repository and organization permissions, SSO and branch protections still apply. GitHub [lists the CLI as a privileged OAuth app](https://docs.github.com/en/apps/oauth-apps/using-oauth-apps/privileged-oauth-apps). Follow your organization's rules for sharing private data with Bots.

With a single active GitHub CLI account, ask a Bot you own to create an issue or comment in a private chat or group. Review the repository, issue number when applicable, and message before approving. Other group members cannot initiate these automatic writes on your account. Existing constraints and removed grants take precedence. No GitHub credential is passed into a sandbox.

A standalone API started with `HYPERBOT_LOCAL_OPERATOR_FILE`, such as a local launchd service, enables device login by default and keeps `github.key` in the database directory. Set `HYPERBOT_GITHUB_KEY_FILE` to an empty value to turn this default off. An in-memory database (`HYPERBOT_DB=:memory:`) does not get a default key. For other API deployments, set `HYPERBOT_GITHUB_KEY_FILE` to a private, persistent path in an existing server-only directory to enable device login. The server creates the 32-byte encryption key on first use. A publisher can instead supply its own GitHub OAuth App client ID in `HYPERBOT_GITHUB_OAUTH_CLIENT_ID` alongside the key file. Enable device flow for that app. This option requests `repo` and `read:org`, uses GitHub REST directly and may need organization approval. Keep the same configuration across restarts. Disconnect before switching clients or rotating the key.

The API encrypts each session in SQLite. Protect the key separately from database backups and exclude it from Bot workspaces. The full-local launcher stores it at `github.key` in its data directory. During CLI login and API calls, the CLI profile exists in plaintext in a private temporary directory. Hyperbot removes this directory after the command. Disconnecting removes the local session and grants. To revoke upstream access, review [authorized OAuth apps](https://github.com/settings/applications). Revoking GitHub CLI there can affect your other CLI sessions.

### Read only selected repositories

Use the native connector for read-only access to selected repositories on GitHub.com. The API server talks directly to GitHub. It works independently of Composio and can appear alongside the Composio GitHub app in **Connected apps**. It requires the `app-connections` feature and the user's `connections` scope.

1. Find the intended Hyperbot user's ID with `client.currentUser()` or `GET /v1/me` using that user's session. In a signed-in local Chat browser, open `/api/overview` on the same origin and copy `user.id`. The generated local Chat operator has a different ID from the API administrator (`local-owner`).
2. Choose one credential per alias. For a [fine-grained personal access token](https://github.com/settings/personal-access-tokens/new), select the repository owner and specific repositories. Set `login` to the token owner's GitHub login. Use a separate token for each resource owner. For a [GitHub App](https://docs.github.com/en/apps/creating-github-apps/registering-a-github-app/registering-a-github-app), install the App on the selected repositories, generate a PEM private key and record the numeric App and installation IDs. An organization may require an administrator to approve the token or installation.
3. Grant only the reads you need. Metadata supports repository checks, Contents supports files and directories, Issues supports issues and conversation comments, and Pull requests supports PRs and changed files. Put the raw PAT or PEM in a private file on the API host. Keep it outside the repository, Bot workspaces and shared volumes. Restrict credential and configuration files to the server user (for example, mode `0600`).
4. Set `HYPERBOT_GITHUB_ACCOUNTS_FILE` on the API server to the path of a JSON file like this. Remove any unused entries. Replace the sample IDs, paths, login and repositories.

```json
{
  "work": {
    "userId": "your-hyperbot-user-id",
    "login": "your-github-login",
    "tokenFile": "/run/secrets/work.pat",
    "repositories": ["example/private-docs"]
  },
  "team": {
    "userId": "your-hyperbot-user-id",
    "appId": "12345",
    "installationId": "67890",
    "privateKeyFile": "/run/secrets/team.pem",
    "repositories": ["example/service", "example/docs"]
  }
}
```

5. Restart the API. In **Chat settings → Connected apps**, search for GitHub and connect the desired native alias. Linking records consent locally. The first read verifies the PAT login or exchanges a signed App JWT for a short-lived installation token scoped to one repository and read permission. Ask your Bot in private chat to use `github_native_work` to check `example/private-docs` metadata and then read `README.md`. A successful metadata lookup alone does not establish access to file contents.

Use a unique lowercase alias of up to 24 letters, digits or underscores starting with a letter. Specify 1–100 exact `owner/repo` names. Each installation belongs to one owner. For group access, manage the account, choose the Bot and group and grant the read tool. Set fixed arguments such as `{"repository":"example/service"}` to restrict the grant. An unrestricted grant shares every listed repository with that group through the Bot.

A 401 indicates a credential problem. For a 403, check SSO and rate-limit hints, organization approval, repository selection and read permissions. A 404 can mean a missing resource or hidden private data. Neither status establishes organization membership. The connector does not follow redirects or forward upstream error bodies.

Rotate the PAT in place for the same login. Disconnect before changing account settings, then restart and reconnect. Configuration changes invalidate old access. Disconnecting removes Hyperbot access and grants. Revoke the PAT or uninstall the App in GitHub to withdraw upstream access. Remove the configuration entry to prevent relinking.

## Installed headless server

Use the [versioned release guide](releases/v0.0.5.md) to download and verify the checksums. Extract the archive with Node 24 and Python 3.12 available. Set `HYPERBOT_HOME` to the absolute extraction path and install the Worker requirements into the archive's virtual environment.

```sh
python3.12 -m venv "$HYPERBOT_HOME/.venv"
"$HYPERBOT_HOME/.venv/bin/python" -m pip install -r "$HYPERBOT_HOME/worker/requirements.txt"
```

Set `HYPERBOT_API_TOKEN`, the Worker model settings and the profile for your deployment. Use an absolute `HYPERBOT_DB` path to keep data independent of the working directory. The launcher generates a private Worker token and chooses an available loopback Worker port by default. Set `HYPERBOT_PYTHON` to use an existing Python environment.

```sh
node "$HYPERBOT_HOME/server/dist/headless.js" serve
node "$HYPERBOT_HOME/server/dist/headless.js" doctor
```

Run `doctor` in a second terminal with the same API token and port. It reports the Worker protocol and installed Agent Core version, the default and discoverable models, and the active plugin IDs and versions. It also lists trusted host route aliases, their model IDs and the allowed tool catalog versions. The check exits unsuccessfully when the Worker or default model catalog is unavailable. The report reads model metadata.

The launcher drains the API before shutting down the Worker. It exits unsuccessfully if either process stops unexpectedly so a service supervisor can restart it. For a client in a separate project, follow the [trusted host example](../examples/trusted-host/README.md).

## Access

Use the deployment administrator to create users, service principals, workspaces, and application registrations. Issue a credential for each application and user pair. Typical scopes are `bots`, `groups`, `computers`, `connections`, and `workspace`. If an application has an origin allowlist, configure the corresponding origin on its SDK and reference-app server.

- **Credential rotation** — create a replacement with `createAppCredential`, deploy it, then call `revokeAppCredential` on the old record. Revocation closes the old credential's streams and computer leases. Disabling the entire application also interrupts its unfinished work.
- **Workspaces** — in shared Chat, open your profile → **Workspace** to view members, create a member invitation, revoke pending invitations or remove another member. Copy the invitation token before leaving and share it privately. Chat sends no email. From the SDK, issue a one-use invitation for a registered application with `inviteWorkspaceMember`. It expires after 24 hours. Accept it with `HyperbotClient.acceptWorkspaceInvitation`. Existing single-workspace installations migrate into a stable default workspace.
- **Service principals** — use `createServicePrincipal` with an optional human operator. Use separate credentials for the automation and the operator. Group access still requires membership. Updating the operator invalidates old computer leases.
- **Sharing** — use `shareBot` or `shareArtifact` to grant access to a specific application and user in the same workspace. Individual artifacts have their own authorization. A bot share grants a limited task and chat capability. Profile, memory, and computer administration stay with the owner.

For bot profile edits, supply the previous `profileVersion` as `expectedVersion`. PNG avatars support up to 256 pixels on the longest side and 40 KiB. For memory changes, use the current entry version to avoid overwriting a concurrent edit.

### Hosted Chat sessions

A trusted Node host can put Chat behind an existing HTTPS sign-in gateway. Register an application with the exact Chat origin and the scopes your users need. Include `connections` for Connected apps. Give each user a separate application credential. Keep the deployment administrator token outside the Chat process.

Pass a session adapter to `createChatApp` from the built Chat server module. The following example assumes your host implements `portal` and `accounts`.

```js
const chat = createChatApp({
  baseUrl: "http://127.0.0.1:8701",
  applicationOrigin: "https://chat.example.org",
  hosted: {
    cookieName: "__Host-session",
    async resolve(value) {
      const session = await portal.verifyMember(value);
      if (!session) return;
      const { userId, credential } = await accounts.forSubject(session.subject);
      return { userId, credential, signal: session.signal };
    },
    async signOut(value) { await portal.revoke(value); },
  },
});
await chat.listen({ host: "127.0.0.1", port: 8710 });
```

- Terminate TLS at the gateway, preserve the original Host and Origin and protect the root page. Use a Secure, HttpOnly cookie. Chat passes only the named cookie value to the adapter. Verify expiry and current membership on every resolution. Use stable subject IDs and store mappings securely. Abort the session signal on expiry, revocation and logout to close live streams.
- Hosted Chat disables local key sign-in. Missing or expired sessions show a prompt to sign in through the organization. The standard launcher keeps its loopback and access-key requirements.
- Configure the connector provider separately. For hosted OAuth set `HYPERBOT_PUBLIC_URL` and route only the callback path `/v1/connections/callback` to the API. Keep administrator routes private. Verify that two members see separate linked accounts.
- For a member picker, give the application the `groups` scope and pass `groupDirectory: async userId => ...` to Chat. Return eligible people in that user's tenant as `{ id, name }` pairs with stable Hyperbot user IDs. Only the group owner can load the picker. Chat checks the directory again on add. The API still enforces ownership and workspace membership.
- For personal Composio projects, set `HYPERBOT_COMPOSIO_USER_DIR` on the API. Import `userProjectKeys` from `@hyperbot/composio/gateway` and pass `userProjectKeys: userProjectKeys(directory)` to Chat, using the same private directory. Protect the volume and backups. Verified keys are plaintext files with mode 0600. Keep this directory outside user workspaces. Hosted Chat ignores the single-user launcher's shared key writer.
- Start with a clean connector configuration. Disconnect old accounts before changing projects. Each user supplies a project key in Connected apps and then authorizes individual apps. Native GitHub sign-in is independent. Personal projects use discovery and cannot be combined with a global Composio key, a local project file, an explicit policy, a custom transport or shared webhook triggers.

## Diagnose and recover

Start with the [liveness and readiness probes](reference/launchers.md#check-the-running-api). The deployment owner can inspect `GET /v1/health` for Worker status and queue counts. Check `GET /v1/capabilities` with the affected application credential. [Recover a run](how-to/recover-a-run.md) walks through an interrupted client and missing results. Use `runSummary` for the current failure stage, run events for prior attempts, and `listResultDeliveries` for delivery problems. Structured server logs include run, bot, attempt, and execution identifiers.

When a fixed Worker model receives a retryable HTTP 429 with a positive
`Retry-After` or `retry-after-ms` of at most 60 seconds, other agent calls
to that model on the same Worker wait before reserving a model call. A wait
lasts at most 60 seconds and can be cancelled. The deadline stays in memory
and does not apply to other models, host-supplied connections, or other
Workers. Agent Core still controls retry counts and reports each actual
attempt. With no provider hint, one retryable 429 uses Agent Core's
normal backoff. A second within a minute without a successful response
pauses admissions for eight seconds. Another rejection after that window
can extend the next pause to 16 seconds. Concurrent rejections during a
pause do not multiply this delay. After a pause, admissions are spaced
half a second apart for two seconds. When a scheduled private check-in
falls during throttling, it reports the latest primary rejection without
exposing provider text. The check-in still follows the Bot's progress
settings and does not count as a milestone.

If a note used by a paused task expires, the host can interrupt the run with
`memory_context_unavailable` before the next model request. Review the current
notes and start fresh work with valid context. Extending the original note's
deadline is unsupported.

For a paused or interrupted task, verify that the worker, backend version, required memory and attachments, and operator credentials still match. If an external result is unknown, inspect it before starting new work. If only delivery failed, retry that delivery from the saved result.

When access is revoked, the API stops the affected execution or discards its paused continuation. If access is restored and the run summary offers a retry, the new attempt uses the same run ID and receives its own execution ID and approval requests.

## Backup, restore, and migrations

New databases start with the core tables at schema 102. The first read or write
that needs optional state creates its tables, indexes and triggers together.
Idle polling leaves unused schedules and memory capture uninitialized.
A missing optional table can be normal in a fresh database. Use the API for
feature data and check `sqlite_schema` before querying an offline snapshot.

Upgrades keep existing feature data. Schema 102 moves artifact checksums,
connection revocation confirmations, trigger disable confirmations and rebind
times onto their parent rows, then removes the four old tables in the same
transaction. Enabling a feature later or switching profiles preserves its data.

Schema 101 folds capture choices into Bot policy, group settings into the group,
and the pending dispatch flag into the run lease. Retry receipts share a primary
key that includes the retry kind. Message pages reuse the origin message index
and still check the conversation ID. The group index covers the group and
origin message together and skips private runs. Chat messages and memory records
remain the source of truth. Their FTS5 indexes keep search terms and row IDs without storing
another copy of the text. The migration copies the existing search projections
to preserve the tool terms that were visible at publication.

Take a backup before upgrading. Allow time and disk space on first open for the
new indexes and the write-ahead log. The migration commits atomically. A failed
upgrade can be retried. To return to an older binary, restore the pre-upgrade
backup. Freed pages are reusable inside SQLite and the file may not shrink
immediately. Linux uses a 12 MiB page cache target per runtime connection.
This target covers SQLite pages only. It does not cap total process memory.

Stop the API and desktop service before offline backup. The portable backup includes SQLite, artifact bytes, optional memory adapter state, and supported desktop profiles. It can be verified before restoration. To include Docker profiles, pass the desktop image to both backup and restore.

```sh
HYPERBOT_DB=data/hyperbot.sqlite HYPERBOT_DESKTOP_IMAGE=hyperbot-desktop:local \
  pnpm backup create /backup/hyperbot
pnpm backup verify /backup/hyperbot
HYPERBOT_DB=/srv/hyperbot-restored/hyperbot.sqlite HYPERBOT_DESKTOP_IMAGE=hyperbot-desktop:local \
  pnpm backup restore /backup/hyperbot
```

Portable backups retain expired notes and their original UTC deadlines. Protect
backups as sensitive data. Expiration stops new recall and does not erase past
messages or copies. A memory adapter that implements `addExpiringMemory` must
preserve `expiresAt` on import and export and exclude expired notes from reads.
Restore rejects a target without this capability before importing dated notes,
even if the deadlines have already passed.

Use an empty target directory and a compatible desktop archive adapter. To switch memory or artifact providers, load the original provider while creating the backup and load the new provider while restoring. Keep the original directory until you have opened and checked the restored deployment. The server migrates SQLite on startup. To migrate offline, set the API and worker credentials and run `node apps/server/dist/main.js --migrate-only`.

## Verification and CI

```sh
pnpm build
pnpm test
pnpm test:performance
pnpm --filter @hyperbot/chat exec playwright install chromium
pnpm build:chat && pnpm test:chat
pnpm build:task && pnpm test:task
docker build -t hyperbot-desktop:test apps/computer-image
pnpm test:desktops
```

Use `HYPERBOT_TEST_PYTHON` to select a Python interpreter that has the worker requirements installed. The browser tests write screenshots and traces to `test-results/`. The headless performance baseline records startup, idle resources, queue receipt, event delivery, replay, and two-bot concurrency. CI checks a 300 ms p95 queue receipt and a 1 s p95 for the first running state. Provider and desktop timings are reported independently.

### Check sustained headless load

After building the workspace, run
`HYPERBOT_PERFORMANCE_PAIRS=100 pnpm test:performance` for 200 requests.
Choose 5 to 225 pairs. CI uses five by default. This leaves room for
the other 51 requests within the Worker's 512 regular replay slots, even if
no results qualify for compact storage during the 180-second replay window.
The report retains completed counts and earlier samples on a timeout.
Each pair must reach the
local model fixture together before either response is released. The same
two conversations stay active across pairs. The test checks unique run IDs,
successful replies and the exact model request count. It reports native
compaction calls separately.

Inspect `concurrentLoad` in `test-results/performance/headless.json`.
Compare API and Worker resident memory in KiB and open descriptor counts
on Linux across samples. The last sample follows 750 ms of idle time.
Descriptor counts are null on other platforms. Repeat with more pairs
on the same host to investigate continuing growth. Allocators and caches
can retain memory after work completes. A single increase cannot prove a leak.

### Workflow coverage

Pull requests use local model, search and connector fixtures. The Dashboard
tests its collector with synthetic responses and leaves live collection to
trusted runs. CI discovers `tests/support/*.test.py` automatically. The
Dashboard runs `gaia-bench.test.py` against its patched collector, and the
headless Node suite records `worker-readers.test.py` in JUnit.

| Level | Trigger | Required checks |
| --- | --- | --- |
| L0 | PR, merge queue or main push | Frozen install, TypeScript builds, Python and JavaScript syntax, SDK reference, documentation and test catalog governance |
| L1 | L0 passes | After building, run `python tests/support/redlines.py` and `python tests/support/fast_units.py`. Each named access, memory, approval, replay and migration case must pass exactly once. |
| L2 | L1 passes on merge queue, main push or `full-ci` PR | Headless Node unit and system tests, bundle and minimal install checks, and V8 coverage. |
| L3 | L1 passes on merge queue, main push or `full-ci` PR | Docker sandbox, reference apps and Linux desktops run in parallel with L2. The merge queue requires every job in L0–L3. |
| L4 | Daily at 02:00 China Standard Time (18:00 UTC) | Trusted integration on main (live DeepSeek, group briefing, advanced Chromium E2E and desktop basics. The standalone Composio read check runs manually). |
| L5 | Daily / release on main | Official GAIA 2023 validation (137/165 floor), execution and repository benchmarks, and packaged release verification. |

After the frozen pnpm install, each L2 shard and L3 test job runs
`python tests/support/prepare-ci.py`. TypeScript compilation and Worker
installation run concurrently on the same runner. The desktop job passes
`--office --desktop-image` to include the document fixtures and build the
Docker image alongside compilation and installation. All commands must
finish successfully before the tests start. Check the preparation log for the
elapsed time and exit status of each command.

**Headless base** collects [three L2 shards](development/testing.md#l2-parallel-execution).
Check the individual shard logs and `l2-part-*` artifacts for failures.
The aggregate job verifies the complete selection and release installs
and merges V8 coverage. In parallel, **Python sandbox system tests** measures headless
latency before building the Docker image. Download the
`headless-performance-baseline` artifact from that job. A missing report
or failed benchmark fails CI.

Only the Docker steps enable the real sandbox. Once the image builds,
the sandbox and public SDK delivery tests each run even if the benchmark
or an earlier test fails. The Python SDK install, remaining Python
boundary suites and local history comparison require only a successful
build of TypeScript and Worker dependencies. Both jobs must pass.

The **Python sandbox system tests** job runs
`python tests/support/recovery-matrix.py` after the build.
Three fresh Node test processes each check four fault categories. Inspect
the step summary or the `recovery-outcomes` artifact for all 12 outcomes.
A missing, duplicate, skipped or failing check fails its category. A runner
error fails the gate even if the named cases passed. Later rounds cannot
erase a failure. To debug, run the named test file with `node --test` after
setting `HYPERBOT_TEST_PYTHON` to the Worker interpreter.

| Category | What the fixture verifies |
| --- | --- |
| Disconnect | Resume an SDK event stream and retry an incomplete final frame from the last saved cursor. |
| Worker restart | Keep approval state and queued work. Block side effects if the checkpoint is missing. |
| Approval replay | Verify one goal file after a lost response. Preserve an uncertain write as blocked after one provider attempt. |
| Delivery retry | Roll back local publication, replace the publisher and recover the same receipts without new execution or resume calls. |

These tests use local model and write fixtures. They do not verify a
remote provider's idempotency or replace scheduled integration.

| Workflow | Coverage |
| --- | --- |
| [CI](../.github/workflows/ci.yml) | Core and SDK contracts, browser workflows, Linux desktop isolation, and performance |
| [Trusted integration](../.github/workflows/integration.yml) | Official DeepSeek API, desktop tests, and the full group acceptance (the live Composio read is disabled) |
| [Release candidate](../.github/workflows/release.yml) | CI and integration on the candidate SHA, clean headless install, v1 database migration, older SDK compatibility, and independently built extensions |

Set `DEEPSEEK_API_KEY` and run `pnpm test:deepseek` to verify clarification, memory, approval, recovery, and input boundaries through the official DeepSeek API. Run `pnpm test:composio` with the configured Composio test account for the real read-only smoke scenario.

### Computer Use and connector evidence

The Computer Use job publishes `computer-use-integration-evidence` for the real Linux Chromium handback and isolation cases (`INT-01` and `INT-02`). Reference Chromium publishes `composio-gmail-integration-evidence` for the simulated app catalog, verified Gmail callback, approved read, empty result, decline, and revocation (`INT-03`–`INT-07`). The GitHub toolkit is the second Composio app. Its `INT-08` live case verifies one [repository metadata read](https://docs.composio.dev/toolkits/github) from a dedicated account through Agent Core. The read is bound to the configured repository and only the selected app, Bot, and group can use it. The unscoped and revoked attempts must make zero provider calls.

In the `composio` Actions environment, configure the secret `HYPERBOT_COMPOSIO_API_KEY` and the variables `HYPERBOT_COMPOSIO_LIVE_ACCOUNT_ID`, `HYPERBOT_COMPOSIO_LIVE_USER_ID`, `HYPERBOT_COMPOSIO_LIVE_AUTH_CONFIG_ID`, and `HYPERBOT_COMPOSIO_LIVE_REPO` (`owner/repo`). Use a dedicated test account and test repository. Run the Composio workflow from `main` for the live check. Trusted Nightly no longer runs it: the live Composio connection test is disabled there, and the integration gate reports it as `disabled`. Local runs can use the same environment variables or a local `.env`.

For a one-time read with only the API key, link one private GitHub test
account in a dedicated Composio project. Run **Composio live connector smoke**
from `main` with `discover_github` selected. If the project has multiple
connections, set `HYPERBOT_COMPOSIO_LIVE_ACCOUNT_ID` to the test account's
`ca_` ID from **Connected Accounts**. For this read, store the ID as
an environment secret to mask it in Actions logs. An existing environment
variable of the same name takes precedence. Set it in only one place.
The lookup uses only that ID and never falls back to another account.
Leave the user and auth config IDs
unset for discovery. Setting either requires the full explicit configuration.
The read targets `octocat/Hello-World` unless the repository variable is set.
The test checks the account owner again before granting the read. It stops
if the account is ambiguous or disabled. Discovered IDs stay in memory. Trusted
integration forwards the account ID secret to the read-only job. With a
pinned ID and neither user nor auth config ID set, it resolves only that
account. An API key alone never enables scheduled discovery. Write tests
still require the full explicit configuration in `live-acceptance`.

The `composio-github-integration-evidence` artifact distinguishes `passed`, `unsupported` (the provider catalog lacks the read tool), `credential_blocked` (missing configuration, inactive account, or an authentication or permission response), and `failed`. A configured case that cannot complete fails the job. The public integration reports contain fixed scenario IDs, provider, backend, execution mode and outcome. They contain no account IDs, response bodies or message content.

### GAIA-style workflow acceptance

Run `pnpm test:gaia` for four original scenarios with exact answers or executable grading, inspired by GAIA. The suite starts the Python worker and TypeScript API with temporary SQLite storage. CI runs it with fixture providers as part of the regular regression suite. [GAIA paper](https://proceedings.iclr.cc/paper_files/paper/2024/hash/25ae35b5b1738d80f1f03a8713e405ec-Abstract-Conference.html)

| Scenario | Acceptance criteria |
| --- | --- |
| L1 code delivery | Read the attached requirements, request approval, resume after an API restart, and deliver a JavaScript artifact that passes five invoice tests. |
| L1 web lookup | Use Web Search to retrieve the official Python documentation, answer with the correct argument name, and cite a URL returned by the tool. |
| L1 mail lookup | Keep the inbox tool unavailable until a grant exists. Find the exact shipment reference in the confirmed message among decoys. |
| L2 mail and file | Read the connected inbox and attached catalog, calculate the total, return the exact reference and amount, then verify revocation removes the mailbox tool. |

The scenarios use a local model fixture by default. Set `HYPERBOT_GAIA_LIVE_WEB=1` to call DeepSeek Search using `DEEPSEEK_API_KEY`. The inbox contains synthetic messages. Run `node --test apps/chat/test/gaia.test.mjs` to repeat all four workflows in Chromium through the actual Chat interface. The separate Composio smoke test verifies a real connected GitHub account. The desktop, automation, group handoff, Bot memory, and attachment tests run in their existing suites.

The trusted integration uses GitHub environments `deepseek`, `composio`, and `live-acceptance`. Set the repository Actions secret `DEEPSEEK_API_KEY` for official inference and search. The full group test requires a dedicated GitHub test repository, the Composio account, authorization config and enabled commit trigger, and a GitHub token with write access scoped to that repository. The read-only group scenario uses a signed fixture event and never creates a repository commit.

To route trusted integration inference through LLMBots, set the repository Actions secret `LLMBOTS_API_KEY`. It selects the fixed HTTPS endpoint `https://api-4-agent-ci-infra.llmbots.co/v1` for model tests, memory evaluations, live group and desktop browser tests. Remove it to restore the official endpoint. A failed gateway request never retries with the official key. The 165-question GAIA workflow requires LLMBots for inference. Keep `DEEPSEEK_API_KEY` for official web search. Pull request checks use fixtures and receive neither credential.

The trusted integration summary records live passes, live failures and scenarios skipped because configuration is missing. A configured scenario must pass the provider checks. The manual release candidate requires CI, the advanced SDK E2E suite, and the headless distribution and previous SDK checks. It runs configured DeepSeek and read-only Composio checks. The separate live GitHub write scenario runs in scheduled trusted integration and is excluded from manual release candidates. Gmail acceptance uses the Chromium fixture in reference E2E.

```sh
HYPERBOT_LIVE_GROUP_CONNECTOR_READ=1 node --env-file=.env.composio --test \
  --test-name-pattern='^DeepSeek and read-only Composio' tests/live/desktops.test.mjs
```

See [the setup preflight](../tests/live/check-group-setup.mjs) and [workflow environment variables](../.github/workflows/live-group.yml) for the real-event scenario. Run it only against the dedicated test repository.

## Weekly Agent Core updates

[Track Agent Core releases](../.github/workflows/agent-core-release.yml) runs on
Mondays at 09:00 Asia/Shanghai and supports manual runs from main. It checks
the latest stable GitHub Release and a non-yanked PyPI wheel for Python 3.12.
The draft PR updates both Python pins. A previous PR for the version, including
a closed one, prevents duplicates. Review L0–L3 and the GAIA settings fingerprint
before merging. Run `python tests/support/agent-core-release.test.py` offline.

Enable **Allow GitHub Actions to create and approve pull requests** in Actions
settings for the default token. Approve pending PR checks when prompted.
Alternatively set `AGENT_CORE_PR_TOKEN` with repository contents and pull
request write access to trigger PR checks under a dedicated bot identity.

## Interpreting release evidence

The GAIA workflow retains the first-pass score, requires real model usage for all 165 cases and checks rendered Chat output against the stored answer for every successful run. A failure before scoring leaves the score unknown. The trusted integration gate exports a `ci-gates-reports` artifact. Each named suite identifies fixture or live execution and reports a pass, failure or unverified run. Missing credentials and excluded live scenarios remain visible.

Verify the unpacked server with `NODE_PATH` unset so global modules cannot affect resolution. The [installed package check](../tests/release/headless.test.mjs) loads the web search plugin from the deployed platform before starting the server. Keep the DSH skill and subprocess packages in the web search plugin's production dependencies at the matching DSH version. Legacy deployment can omit these transitive peers even when workspace tests pass.

Candidate CI evidence must come from a successful push of the exact commit to `main` in this repository. A candidate waits for an in-progress main CI. Failed CI blocks publication. If evidence is missing, fresh CI can run only when the workflow revision matches the candidate. Otherwise publication stops. Once the CI source is resolved, packaging can run alongside fresh CI. Publication requires all gates. For a release, five overlapping HX results link back to the original Chat or headless JUnit record. In scheduled integration, Chat supplies HX-01 and HX-05 from that night's run and the advanced suites execute HX-47, HX-54 and HX-56 themselves.

### GitHub release channels

The [release workflow](../.github/workflows/release.yml) starts independently
of both 02:00 evaluations. Times below are in Asia/Shanghai. The workflow
uses its original creation date for retries. It selects the day's scheduled
integration commit, falling back to the GAIA commit or the workflow SHA
when the earlier source is missing. Each result must match the repository,
workflow, branch, date and source commit.

| Channel | Decision time | Publication policy |
| --- | --- | --- |
| Nightly | Daily at 08:17 | Publish a dated pre-release after L0–L3 and L5. Show live failures, pending or missing results before the installation guide. Keep Latest unchanged. |
| Stable | Sunday at 10:17 | Require the same package and CI checks plus successful scheduled integration and first-attempt GAIA on the same revision. Block on missing evidence, incompatible settings, infrastructure gaps or a lower first-pass score than the pinned baseline. Promote the patch to Latest. |

Both channels derive the next patch from the highest published stable version.
For example, after `v1.2.3`, a Nightly tag can be `v1.2.4-nightly.20270101`.
Check the source tree against the previous publication in that channel
(initially Stable). Changes to packages, apps, examples, build inputs or
deployment scripts qualify. A documentation-only change or an already
published day produces a skip summary.

The package job builds the prior SDK from the stable tag. A generated release
commit is separate from main, so comparisons use its source parent. The job
validates Worker and Python SDK Agent Core pins and tests the versioned
archives. Publication reproduces the tested commit, checks the tag and draft
target, then downloads and verifies every draft asset against `SHA256SUMS`
before promotion. Run `python tests/support/nightly-release.test.py` and
`python tests/support/ci-evidence.test.py` for offline simulations.

For a failed schedule, check the channel's tracking issue and run summary.
A provider rate limit and an evaluation regression both block Stable.
Rerun all jobs if a required report arrived late. For an interrupted upload,
rerun the failed job on the original run to resume the matching draft. A
conflicting tag or draft requires investigation. Never move a published tag.
After an upgrade failure, stop services and restore the previous release
and its matching [backup](#backup-restore-and-migrations).

For a manual candidate, dispatch the workflow on main with an empty
`publish_version`. Optionally choose an ancestor as `previous_sdk_sha`.
For a manual stable release, prepare the version and its guide on main,
wait for the same scheduled evidence on that commit, then supply the
matching newer version. Use this path to change major or minor lines.

The read-only gate publishes aggregate evidence. Scheduled notes link to
the selected checks. The manual integration breakdown uses the release run
and attempt. Missing configuration and excluded jobs remain visible as
`not run`.

The scheduled GAIA link uses the selected first attempt on the same
repository, main branch and commit. The score requires a clean matching
provenance file, complete first-pass coverage, recorded model calls and
verified browser replies for successful tasks. An unavailable score or
breakdown stays explicit. The reporter does not start an evaluation or
publish any individual answers.

## Prompt prefix stability

A native run attempt uses one persisted request. Bot instructions, the system
prompt inputs, eager tool schemas and the ordered deferred catalog stay fixed
through tool rounds and cold resume. History, Bot notes, steering and tool
results follow the static instructions. Explicit tool discovery may append
selected schemas. A fresh run or retry takes a new snapshot.

Ordinary private chats place authorized summaries and previous turns before
the execution header. Current input and recalled notes follow it. This keeps
changing request IDs and retrieval results out of the reusable history.
A short answer to an offer replays the preceding exchange. The Bot may omit
older unrelated topics. Groups, automation, hosted windows and resumes keep
their own context boundaries.

On an eligible private chat the Worker keeps up to 16 sets of rendered
system and tool declarations for five minutes. It holds no replies or
grants in this cache. It rebuilds the summary input from authorized history,
ending with Agent Core's compression instruction. A matching declaration
set can extend the common prefix. This is a single model call with no
tool dispatcher. If the model requests a tool, the Worker rejects the digest.
On a cold start, a mismatch, a deferred catalog or insufficient capacity,
the Worker uses Core's standalone summary path. Tool execution still checks
current permissions, bindings, schemas and approvals.

Terminal run logs include `prefixInvalidations`, which counts changes in
static host inputs between saved attempts of one run. For changes between
model calls and measured reads within a conversation, use the
[cache report](api.md#cache-measurements). A long common byte prefix
indicates potential reuse. Only provider receipts measure cache reads.

### Compare history layouts

After building, run the offline suite.

```sh
node --test tests/st/prefix-stability.test.mjs tests/st/conversation-cache.test.mjs \
  tests/live/history-prefix.test.mjs tests/live/prefix-pressure.test.mjs
```

PR and push CI use scripted model responses. Scheduled integration and manual
DeepSeek acceptance run all three live scenarios when credentials are available.
To repeat the full scheduled integration on main, dispatch `integration.yml`
with `nightly_memory=true`. Manual integration samples 72 synthetic memory cases and LongMemEval.
Sunday runs all 115 live synthetic cases. Unit CI covers 85 deterministic state checks. Ordinary manual runs omit those two benchmarks.

- The layout comparison makes 12 calls. A relay reconstructs the earlier
  inline layout for the control. Both layouts keep tool definitions in
  the prefix but set `tool_choice` to `none` for direct answers. The
  separate pressure test exercises real tool calls. For HTTP 403, check
  `relay` to distinguish a rejected extra request from upstream refusal.
  Two pairs reverse the order and each chat
  uses its own random table. Compare `final.cached / final.input` between
  the default history prefix (`enabled: 1`) and the control. Use `full` for
  warmup costs. The test checks answers, receipt coverage and at least one
  nonzero warmed read. Across both orders, sum cached tokens and divide by
  total input tokens for the final turns of each layout. The default must
  retain at least 95% of the control hit rate. Cache eviction and timing can
  change the difference.
  The [December 31 live comparison](https://github.com/ThinkFlowLab/hyperbot/actions/runs/53014152027/job/164151036441)
  on `466c4e501f5d` measured 4,608 of 4,995 input tokens cached with
  the default layout (92.25%) and 512 of 4,981 with inline history
  (10.28%). This covers four warmed turns in a 12-call probe. The job
  later failed in the separate LongMemEval grading step.
- The pressure scenario allows at most 12 calls. It checks more than 64 KiB
  of shared history, a session search, a matched summary request and a
  short acceptance of the latest offer. The lookup value and project PIN
  are generated for each test. The first three replies must match exactly.
  After `Yes`, the answer must contain the original PIN exactly once and no
  competing PIN. The diagnostic `exactConfirmation` records whether the PIN
  was the entire reply. Inspect the cache report alongside answer
  correctness. Keep the helper's cost separate from main calls.
- The small-window scenario supplies an 8,192-token route through the local
  catalog and allows up to five calls. Each summary and the final reply
  must carry a fresh project reference from the first turn. The test
  separately checks that every summary call appears in the usage ledger
  and that the run did not fall back to recent history.

### Private history budgets

The default private history policy allows up to 32 summary calls per
execution. Each batch has a 21-second deadline and the Worker caps the
whole scan at 255 seconds. Each call is metered. An explicit attempt call
limit reserves one call for the main reply. For example, a 13-call attempt
can use up to 12 batches before the reply. Token limits and other configured
caps still apply. Group, hosted, automated and specialist runs keep their
existing limits. If a scan ends early, inspect `fallbackFrom` on its context snapshot.
The next eligible request can resume from [saved progress](architecture.md)
instead of repeating successful batches. An incomplete digest never appears
in the main prompt.

### Integration evidence for the second toolkit

| Scenario | Provider and backend | Outcome | Evidence |
| --- | --- | --- | --- |
| INT-01 and INT-02 | Computer Use, Linux Docker and Chromium | Passed | [Real desktop handback and two-Bot isolation](https://github.com/ThinkFlowLab/hyperbot/actions/runs/47119079101/job/144297922232) |
| INT-03 through INT-07 | Composio, Gmail fixture in Chromium | Passed | [App selection, verified callback, one-shot read, no match, decline and revocation](https://github.com/ThinkFlowLab/hyperbot/actions/runs/47119079101/job/144297922198) |
| INT-08 | Composio, GitHub live | `credential_blocked` | [Trusted integration result](https://github.com/ThinkFlowLab/hyperbot/actions/runs/49010799206/job/150749295929) |
| INT-08 | Composio, GitHub live | `passed` | [Manual read on deba521](https://github.com/ThinkFlowLab/hyperbot/actions/runs/49118373877/job/151093791754) |

The manual run used a deterministic local model and a live GitHub connection.
Agent Core read repository metadata once. An app without access, a group
outside the grant and a request after revocation made no further tool calls.

The local GitHub transport fixture passed the account, tool and repository
checks. It observed one authorized `GITHUB_GET_A_REPOSITORY` call and no
additional reads for an unscoped or revoked grant. Reproduce it with
`node --test tests/st/composio-read-acceptance.test.mjs tests/st/composio-agent-run.test.mjs`.

Keep the live result separate. Run `pnpm test:composio` in the trusted
environment with the dedicated account configured. Count INT-08 as passed
only when the evidence report says `passed`. A successful workflow can
contain a skipped test. Record `unsupported` for an unavailable tool and
`credential_blocked` for unavailable authorization. Retain only the scenario,
provider, mode and outcome in the evidence report.

### Offline host checkpoint erasure

Stop the host, fence all writers and prove the embedding application's durable
settlement before opening its local Store. Call `eraseSettledHostExecution`
with the authenticated host principal, external ID and exact Run ID, attempt
and context revision. This is a trusted local maintenance API only. It cannot
establish settlement in the embedding application.

Only `erased` confirms completion. `unavailable` or `in_use` leaves the
checkpoint intact, including retryable executions and independent artifact,
child or capture owners. Investigate those owners before retrying. A
`checkpoint_pending` result or storage error may follow a committed scrub.
Keep the volume offline, free readers and disk space for VACUUM and retry
the same identity. The operation retains metering and a terminal identity
to reject resubmission. Handle backups, external files and storage snapshots
separately. SQLite cleanup cannot guarantee physical media sanitization.
