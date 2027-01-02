# HTTP API and TypeScript SDK

The API uses `/v1` paths. Pass `Authorization: Bearer <credential>` and send `Content-Type: application/json` for JSON requests. An application with allowed origins also sends a matching `Origin` header. Use `GET /v1/capabilities` to discover the server features and tools available to the credential.

Use the [installation guide](getting-started.md#register-a-browser-application) to issue a scoped credential. Application credentials stay on the server. Reference clients give browsers a separate session.

For the SDK integration guide and complete signatures, see [TypeScript SDK guide](sdk-guide.md) and [method index](sdk-reference.md). For a runnable external project using release tarballs, see [Build a conversation](sdk-first-app.md).

## SDK example

```ts
import { randomUUID } from "node:crypto";
import { HyperbotClient } from "@hyperbot/sdk";

const client = new HyperbotClient("http://127.0.0.1:8701", process.env.HYPERBOT_APP_TOKEN!);
const bot = await client.createBot("Atlas", "Summarize release risks and cite the supplied evidence.");
const chat = await client.createConversation(bot.id, randomUUID(), { reuseExisting: true });
const run = await client.sendMessage(chat.id, "Give me a release readiness checklist.", randomUUID());
const follow = AbortSignal.timeout(60_000);
const final = await client.waitForRun(run.id, (event) => console.log(event.type), follow);
console.log(final.output);
```

Pass an optional final `AbortSignal` to `currentUser`, `createRun` (after the destination), `listArtifacts` and `downloadArtifact` to stop waiting for the request. Aborting a request cannot undo a run the host already accepted. Reuse its idempotency key on retry.

For a standalone task, use `createRun(botId, input, key)`. Add `{ conversationId, artifactIds }` to link a conversation or files. Use `runs({ state, before, limit })` to page through runs, `runSummary` to inspect the current attempt, and `runContext` to inspect context for a specific attempt.

From a checkout, import from `./packages/sdk/dist/index.js` after building. In a downstream application, install the SDK and contracts archives from the [versioned distribution](releases/v0.0.5.md). The SDK imports `@hyperbot/contracts` from its own package dependency. The client preserves a reverse proxy path on its base URL. Its optional `requestTimeoutMs` bounds regular requests and SSE connection setup. Pass an `AbortSignal` to stop an open stream or cancel an in-flight SDK call. The optional `fetch` uses the caller's Fetch implementation.

For the HTTP error contract, run diagnostics, and recovery guidance, see [Errors and recovery](errors.md).

## API map

| Use | Main endpoints | SDK |
| --- | --- | --- |
| [Service probes](reference/launchers.md#check-the-running-api) | `GET /health/live`, `/health/ready` | Unauthenticated HTTP |
| Queue health | `GET /v1/health` | `health` (deployment owner only) |
| Identity and capabilities | `GET /v1/me`, `/v1/capabilities` | `currentUser`, `capabilities` |
| Private archives & group disband | `DELETE /v1/bots/:id`, `DELETE /v1/conversations/:id`, `DELETE /v1/groups/:id` | `deleteBot`, `deleteConversation`, `deleteGroup` |
| Bot profiles | `GET/POST /v1/bots`, `GET/PATCH /v1/bots/:id` | `listBots`, `createBot`, `getBot`, `updateBot` |
| Bot model choices | `GET /v1/models` | `listModels` |
| Conversations | `POST /v1/conversations`, `GET /v1/conversations/:id`, `/members`, `/messages` | `createConversation`, `conversationChat`, `postMessage` |
| Groups | `GET/POST /v1/groups`, `DELETE /v1/groups/:id`, `GET /v1/groups/:id/members`, `POST /v1/groups/:id/messages` | `createGroup`, `deleteGroup`, `addGroupMember`, `postGroupMessage`, `groupChat` |
| Runs | `GET/POST /v1/runs`, `GET /v1/runs/:id/summary`, `POST /v1/runs/:id/cancel` | `createRun`, `runSummary`, `cancelRun` |
| Private specialists | `GET /v1/runs/:id/summary`, existing child run endpoints | `listSubagents`, `waitForRun`, `steerRun`, `cancelRun` |
| Memory | `GET/POST /v1/bots/:id/memories`, `PATCH /v1/bots/:id/memories/:memoryId` | `addMemory`, `listMemories`, `updateMemory`, `memoryHistory`, `deleteMemory` |
| Group settings | `GET`, `PATCH /v1/groups/:id/settings` | `groupSettings`, `updateGroupSettings` |
| Group decisions | `GET /v1/groups/:id/decisions`, `DELETE /v1/groups/:id/decisions/:decisionId?expectedVersion=N` | `listGroupDecisions`, `deleteGroupDecision` |
| Temporary private memory | `POST /v1/bots/:id/memories/expiring` | `addExpiringMemory` |
| Owner memory import | `POST /v1/bots/:id/memories/import` | `importMemories` |
| Owner memory export | `GET /v1/bots/:id/memories/export?cursor=...` | `exportMemories` |
| Bot memory use | `GET/PUT /v1/bots/:id/memory-use` | `memoryUse`, `setMemoryUse` |
| Automatic Bot memory | `GET/PUT /v1/bots/:id/memory-capture` | `memoryCapture`, `setMemoryCapture` |
| Actions | `GET /v1/actions/inbox`, `POST /v1/actions/:id/resolve` | `listActions`, `actionInbox`, `resolveAction` |
| Schedules | `GET/POST /v1/schedules`, `PATCH/DELETE /v1/schedules/:id`, `PUT /v1/schedules/:id/state`, `POST /v1/schedules/:id/run` | `listSchedules`, `createSchedule`, `updateSchedule`, `deleteSchedule`, `setScheduleEnabled`, `scheduleHistory`, `runScheduleNow` |
| Schedule app access | Set `readApps` on schedule creation or edit to a list of up to 16 unique connected toolkit slugs. Requires a private conversation, the owning application and connection access. Omission preserves existing grants on edit. An empty array clears them. Invalid selections return `403 schedule_app_unavailable`. Changing the destination with selected apps requires explicit confirmation or clearing the list. | `createSchedule`, `updateSchedule`, `listSchedules` |
| Schedule checks | `POST /v1/schedules/:id/check/test` previews `{ reads: string[] }`. `PUT /v1/schedules/:id/check` requires `approved: true` and an array of reads or `null` to remove. Requires the owning human and application. The schedule list includes optional `check.available` and `check.configured` counters. |
| Files and delivery | `POST /v1/artifacts/uploads`, `GET /v1/artifacts/:id/image`, `/download`, `GET /v1/runs/:id/artifacts`, `/deliveries`, `GET /v1/bots/:id/artifacts` (owner only; files produced in or uploaded to the Bot's private chats) | `uploadArtifact`, `artifactImage`, `downloadArtifact`, `listArtifacts`, `listBotArtifacts`, `publishArtifact`, `retryResultDelivery` |

### Connected app catalog

`POST /v1/connections/link` may return a short, user-facing `deviceCode` with
the authorization URL. Treat both as private. Chat lets the owner reopen or
copy the link, copy the code, or cancel. Provider client secrets stay in the
server configuration and are never submitted by the Chat settings form.

`DELETE /v1/connections/link/:id` or `client.cancelConnectionLink(id)` expires
a pending link for the same user and application. It returns 204 on success,
including repeats. Completed or inaccessible links return 404. Cancellation
blocks late callbacks and leaves existing accounts and grants intact.

Catalog and authorization failures return 502 with `connector_dns_failed`,
`connector_auth_rejected`, `connector_rate_limited` or `connector_timeout`
when identifiable. Other failures keep the existing operation-specific code.

`GET /v1/connectors` and `client.connectorToolkits()` return the apps that can be connected, as `ConnectorToolkit` entries: `slug`, optional `name`, and the `tools` and `triggers` allowed by a static toolkit policy (`HYPERBOT_COMPOSIO_TOOLKITS`). When the Composio project catalog is discovered instead, entries can also carry optional display metadata: `description` (a short summary) and `categories` (display labels). Providers, older catalog caches and static policy mode may omit either field, so clients should treat both as optional. Pass `?fresh=1` or `{ fresh: true }` to refresh a cached catalog.

[GitHub CLI device login](operations.md#sign-in-with-a-device-code) uses `github_native`. Call `client.connectToolkit("github_native")`, show `url` and `deviceCode` to the signed-in user and check `client.connectionLinkStatus(link.id)` until active or expired. No public callback is required. A second pending or active sign-in for the same owner returns 409 `github_sign_in_pending`. A sign-in startup failure returns 502 `github_sign_in_unavailable`. Device authorization that fails or times out expires the link. Disconnect before signing in again.

In the owner's private chat, `GITHUB_NATIVE_LIST_REPOSITORIES` takes an optional `page`. `GITHUB_NATIVE_READ` uses the read operations below. The write tools `GITHUB_NATIVE_CREATE_BRANCH`, `GITHUB_NATIVE_COMMIT_FILE`, `GITHUB_NATIVE_CREATE_PULL_REQUEST` and `GITHUB_NATIVE_MERGE_PULL_REQUEST` follow the standard approval policy. Supply the reviewed PR head SHA as `sha` when merging. Group and automation grants remain separate, with the following exception for issue proposals.

With one active GitHub CLI connection, the account owner can ask their own Bot to propose an issue or comment in private chat or an ordinary group they both belong to. `GITHUB_NATIVE_CREATE_ISSUE` takes `repository`, `title` and `body`. `GITHUB_NATIVE_CREATE_ISSUE_COMMENT` takes `repository`, the positive issue or PR `number` and `body`. Both are writes subject to approval. Check the destination and exact text before approving. These proposals do not share the owner's repository list or file reads with the group. A manual grant or its revocation for the same operation in private or in that group takes precedence over automatic discovery. Hosted execution and automated triggers cannot use this shortcut.

[Read-only GitHub](operations.md#read-only-selected-repositories) entries use `github_native_<alias>` and `authMode: "custom"`. Only the configured user can discover and link the account. `client.connectToolkit("github_native_work")` returns an empty URL for an immediate local link. Check `client.connectionLinkStatus(link.id)` for the connection ID. No credential is sent by the client. A private Bot can call `GITHUB_NATIVE_WORK_READ` with `repository` and `operation`. Operations include `metadata`, `contents` (optional relative `path`, `ref` and `offset`), `issues`, `issue`, `comments`, `pull_requests`, `pull_request` and `pull_files`. Supply `number` for individual records, comments and changed files. Lists use `page` starting at 1 with 10 entries per page. Contents returns up to 30 directory entries or 3,000 text characters per call. Continue with `nextOffset`. GitHub limits directory responses to 1,000 entries. Text files must fit in 1 MiB. Disconnect confirms removal of the local binding only.

Providers can also declare `authMode` as `none`, `oauth`, `key` or `custom`. Key entries may include a public HTTPS `keyUrl` for obtaining a key. Never put credentials in this URL. A static OAuth policy without an `authConfigId` reports `authStatus: "needs-client"` and linking returns 409 until an operator configures the client. A static `none` entry uses the public account flow. Existing entries without these fields retain their original behavior.

The `workspace-admin` capability enables Chat workspace controls for a human administrator with the `workspace` scope when group chat is enabled. Workspace endpoints independently recheck permissions on every request.

Private conversations with a human Bot owner and connection access can use `list_connectors` to search slugs and read account status. The result contains up to 40 entries and a total. A `request_connector` call asks the user to open Connected apps. Only the human can authorize. Resolve the clarification with `decision: "answer"` and text `Connected` after linking or `Decline` to skip. The request creates no account or tool grants. Group and automated runs receive neither tool.

Active entries from `GET /v1/connections` can include `readTools`, the tool names the provider classifies as reads. Intersect them with `client.listConnectionTools(id)` to check availability. To share a read with one group, call `client.grantConnection(id, { botId, groupId, tool, readOnly: true })`. The grants endpoint checks the current definition and rejects a write with HTTP 400 and `connector_tool_or_arguments_not_allowed`. Omitting `readOnly` preserves the usual grant behavior.

With a discovered catalog and one active account for an app, `GET /v1/connections` and `client.listConnections()` return `automaticTools: true` for eligible connections. This includes public apps the user has connected. The account owner can use the app catalog in a private chat with their own Bot from the next message. This creates no persistent grants. A manual private grant or its revocation takes precedence for that operation. An enabled private grant saved as a write by earlier discovery mode for a built-in GitHub lookup, without fixed arguments, is an exception: the built-in read shortcut replaces it. Except for the two GitHub CLI issue proposals above, groups require explicit grants. Automation, hosted runs, static policies and multiple active accounts for the same app require explicit grants.

The Bot can use the `findTools` name in a connected `list_connectors` entry to search with `find_<toolkit>_tools`. Send short keywords, an exact slug or `{"query":"*","page":1}` to browse 20 tools at a time. Follow `nextPage` until absent. Resolve the exact slug to get the input schema.

- For `callDirectly`, invoke the named tool with its own inputs. GitHub has built-in reads for listing accessible repositories, looking up a repository, reading issues, pull requests, comments and changed files. Call `GITHUB_LIST_REPOSITORIES_FOR_THE_AUTHENTICATED_USER` with `{}` to start. Follow `nextPage` with the same filters and page size.
- For `callWith`, pass `slug` and `arguments` to the indicated tool. The host checks catalog membership, account, schema and current authorization before dispatch. The `read_<toolkit>_tool` path requires positive read-only metadata at execution. It cannot grant access to groups or automation.
- Writes, deletions and unclassified operations use `use_<toolkit>_tool`. Before approval the host checks the discovered schema scoped to the account, Bot and application for five minutes. Each approval pins one account, action slug and argument object. Invalid write requests return `tool_not_dispatched`.

Use `Idempotency-Key` for task submissions and mutations that support replay. Reuse the key with the same logical payload if a response is lost. A changed payload for the same key may return `409`. On `503 capability_unavailable`, check the returned feature ID. Stale attempt-sensitive requests return either the current run or `409 run_attempt_changed`, depending on the operation.

### Bot creation without instructions

`POST /v1/bots` requires `name`. `instructions` is optional: when it is omitted, `null`, empty or blank, the Bot stores the default instructions `Help the user with their requests. Ask a short question when an important detail is missing.` (`defaultBotInstructions` in `@hyperbot/contracts`). The default is applied before idempotency hashing, so retrying one `Idempotency-Key` with omitted, blank or explicitly default instructions returns the same Bot. Supplied instructions are trimmed and stored as before, and non-string or over-long values still return `400 invalid_bot`. In the SDK, `client.createBot(name)` omits `instructions`. Creating a Bot does not call a model. Chat uses this to let **New Bot** take only a name; a new private chat with a Bot that still has the default instructions then shows a local onboarding greeting with suggested starting points. Connected apps and fixed defaults determine the suggestions. Choosing one sends it as the first user message and leaves the Bot profile unchanged.

For a built-in Bot, omitting `enabledTools` uses the server's current default tools. Pass `enabledTools: []` to start without tools. New creation receipts distinguish an omitted list from an explicit one. Retrying an omitted list with the same idempotency key returns the existing Bot without changing its grants, even when the server's plugins have changed. Older receipts can match only their recorded tool list.

### Workspace permissions

Hosts with `workspace-permissions` in `capabilities().features` expose
[workspace permissions](getting-started.md#workspace-permissions) for built-in Bots.
For local CLIs, check the selected entry's `tools` for `workspace_auto`.

Pass at most one of `workspace_auto`, `workspace_ask` or `workspace_chat` in
`enabledTools` at Bot creation. Conflicting modes return `400 invalid_bot_tools`.
These names represent mutually exclusive settings and never become callable tools.
Built-in Bots default to automatic sandbox execution. A supported CLI defaults to
automatic execution when `enabledTools` is omitted. An explicit CLI tool list without
a workspace setting retains chat-only execution.

Use `GET /v1/bots/:id/tools?includeWorkspace=true` to include the three settings.
The enabled one is the effective mode. The normal tool list remains unchanged.
Enable a new mode with one tool update. Disabling the current mode selects chat only.
A change stops active runs, invalidates outstanding approvals and resets CLI sessions.

```ts
const settings = await client.listBotTools(bot.id, undefined, { includeWorkspace: true });
if (settings.some(t => t.name === "workspace_ask")) {
  await client.setBotTool(bot.id, "workspace_ask", true);
}
```

### Local agent harnesses

For an authorized local operator, `GET /v1/capabilities` and `client.capabilities()` include
`localHarnesses`, an array of `{ id, name, available, tools? }`. An empty list means no supported CLI was found.
Other clients can omit the picker when the field is absent. See [local setup](getting-started.md#local-agent-harnesses).

Use `POST /v1/local-harnesses/check` with exactly `{ id, kind }` or
`client.checkLocalHarness(id, kind, signal?)`. The caller needs the `bots` scope and
local operator access. Unknown or disallowed IDs return `404 local_harness_unavailable`.
Extra fields or an invalid kind return `400 invalid_harness_check`.

| Kind | Response | Behavior |
| --- | --- | --- |
| `login` | `{ kind, status }` | Inspects sign-in or configuration without a model prompt. Returns `signed_in`, `signed_out`, `configured`, `no_credentials`, `unknown`, `missing` or `timeout` (8 seconds). |
| `reply` | `{ kind, status, elapsedMs }` | Sends a short server-generated challenge that may consume quota. Returns `ready` for an exact match, `unexpected` for other text, `failed`, `missing` or `timeout` (30 seconds). |

The checks are independent. Identical concurrent checks by the same operator share one
request. Responses omit account details, CLI diagnostics and model text. No Bot or Hyperbot
conversation is created. See [check limitations](getting-started.md#local-agent-harnesses).

Pass an available ID in `POST /v1/bots` as `harnessId`. The ID is immutable, appears in Bot responses
and participates in creation idempotency. Omit it for the built-in runtime. A malformed ID or a
tool outside the harness's advertised `tools` array returns `400 invalid_bot_harness`.
A missing `tools` array means this CLI does not support Hyperbot tools. Connections and clarification start disabled.

```ts
const bot = await client.createBot("Reader", "Use the connected repo.", {
  harnessId: "codex", enabledTools: ["harness_connectors", "ask_user"],
});
await client.setBotTool(bot.id, "harness_connectors", false);
```

Only the local operator can list or change the harness switches using
`client.listBotTools(bot.id)` and `client.setBotTool(bot.id, name, enabled)`.
`ask_user` lets the CLI suspend its turn for an answer in Chat.
`harness_connectors` opts into existing app and MCP grants, including automatic private
account access. It cannot grant an account or expand an existing grant. In groups only
explicitly shared reads are exposed. A tool update outside the list returns `404 tool_not_found`.
Tool calls use the existing action, result and artifact APIs. See [local tool access](getting-started.md#local-tool-access).

For new connector calls, tool spans, active steps and approval requests include an optional
`connector` object. Its `source` is `hyperbot` for connected apps or `hyperbot_mcp` for
a mounted MCP server. An app call can include `toolkit`, a private `accountLabel` and
`revoked: true` if its original connection or grant has since been revoked. Group calls omit
the label and revocation indicator. Use the existing approval ID to authorize a write.
The display hint is never an authorization key. `listConnections()` also returns
`accountLabel` when available. The UI uses the first eight characters of the local connection
ID when a provider supplies no display hint.

A missing or unauthorized CLI returns `409 local_harness_unavailable`. Replaying an accepted
creation with the same key and payload still returns the Bot after its CLI disappears.

Local turns receive up to five authorized [notes](#owner-memory). Revocation during a turn can
interrupt it with `memory_context_unavailable`. Turning off `memoryUse` pauses recall and capture.
Private-chat learning requires per-Bot opt-in via `personalCapture: true` or `memoryCapture`.
The owner opt-out always wins. See [memory scope](getting-started.md#what-a-local-bot-remembers).

`GET /v1/groups?botId=<id>` or `client.listGroups({ botId })` requires groups and bots scopes.
It lists groups shared by the caller and their Bot. Creating a note
with `groupId` checks both memberships again and fixes the audience to that group.

Local runs use the normal run, event and message APIs. Read `outputPreview` from the
run snapshot and follow `run.output_changed` or `group.run.output_changed`. Apply each
revision once and clear the preview on a null delta. Treat only the successful terminal
output as the delivered answer. Some CLIs send whole messages. Potential download
envelopes do not stream. Use the same conversation ID to
resume the native session. Clients cannot supply a native session ID. Pass `artifactIds` with
a message and use the run’s artifacts to [download results](getting-started.md#sending-and-receiving-files).
Group results require publication before other members can download them. A failed run can report
`local_harness_unavailable`, `local_harness_failed`, `local_harness_timeout` or
`local_harness_attachment_unsupported`. The server never retries through the built-in runtime.

### Bot models

`client.listModels()` returns the deployment default and selectable model IDs with their image capability. Model choices come from the configured worker provider and can be curated by a server extension. Providers without a working `/models` listing still offer the configured default. Discovered alternatives use text capabilities until the catalog explicitly declares image support.

An owner can call `client.updateBot(botId, { modelId, expectedVersion })`. Pass `null` to inherit the Worker default. The model choice is part of the Bot profile revision recorded at enqueue. An inheriting run records the Worker default when it first prepares execution. Attempts and supported continuations keep the recorded selection. Inspect the resolved model using `client.runContext(runId)` after context preparation.

### Model usage by source and day

Use `client.usage({ groupBy: "source", series: "day", from: "2026-03-01", to: "2026-03-07" })`
or `GET /v1/usage?groupBy=source&series=day&from=2026-03-01&to=2026-03-07`.
The inclusive UTC range applies to calls. `series` contains one row per active
day and key, alongside the aggregate `totals` and `buckets`. Without `groupBy`
the daily key is null. Omit `series` to keep the original response shape.

`source` attributes handoffs and specialists to their initiating run. Automation
takes precedence over group delivery. Keys are `routine`, `group`, `user`
(private messages) and `task` (standalone calls). `groupBy=routine` restricts
the entire report to automation. Keys combine the trigger type and ID, such as
`schedule:abc`, `webhook:abc` or `composio:abc`. When the originating record
is gone, `schedule:deleted:<name>` retains historical calls. Deleted rules with
the same recorded type and name share a bucket.

### Current model limits

When a policy exposes calendar limits, `GET /v1/usage` and `client.usage()`
also return `limits`. Each entry gives the scope and period, configured
`calls` or `tokens`, visible `usedCalls` and `usedTokens` (input plus output),
and UTC timestamps `windowStart` and `resetsAt`. Request `botId` to include
that owned Bot's caps. Model entries include `modelId`.

The counters cover the current day, Monday-based week or month independently
of report dates and conversation filters. A user, model or server cap can
span more calls than the current application may see. Its counters include
only the caller's visible contribution across Bots. Shared capacity can
therefore run out sooner. An empty array means no matching calendar caps.
The field is absent for run reports and policies without introspection.

### Cache measurements

`usage()` and `runUsage()` include `cachedInputTokens` in totals and buckets.
It is a subset of `inputTokens`. A measured zero means no cache hits. If any
admitted request lacks cache data, the aggregate is null. Older servers may
omit the field. `calls` counts admitted requests, including unknown and
unreported calls. Denied calls consume no tokens.

Use `GET /v1/usage?conversationId=<id>` to scope the usage report to one
conversation. Existing owner, application, date and Bot filters still apply.
Totals and buckets include private specialists spawned in that conversation.
The top-level `cache` counters and `changes` track only the coordinator.
`cache.byModelPurpose` includes admitted specialist calls as well.
`measuredCalls` counts receipts with both input and cached input.
`hitRatio` divides summed cached tokens by `measuredInputTokens` and is
null when the denominator is zero. `uncachedInputTokens` covers only that
measured subset. Compare `measuredCalls` with `calls` before using the ratio.
`byModelPurpose` separates helper calls from main calls. `changes` counts
adjacent main-call model switches, observed system and tool changes, and
admitted compaction calls. These signals help explain a change in reuse.
They cannot diagnose provider eviction. The API omits prompt text and hashes.

If the local connection breaks or times out while reporting usage, the
Agent Core Worker retries the same receipt once under the original grant.
The host counts it once for the run, execution and model call. This retry
does not repeat inference or admission. HTTP errors, including an expired
grant or a conflicting receipt, stop the retry. If neither request reaches
the host, the call stays unreported even when the answer was delivered.

## Private archives

Check for `private-chat-archive` before offering Bot or private conversation deletion, and `group-disband` before offering group disband. A human owner using direct access can delete an owned Bot or private conversation (with the Bots scope) or disband an owned group chat (with the Groups scope). App credentials and service accounts receive 403. Another owner's resource or a repeated deletion returns 404. Older storage providers can omit these capabilities.

All three DELETE routes return a JSON receipt with `id`, `kind` (`"bot"`, `"conversation"` or `"group"`) and `archivedAt`. Deleting a private conversation with an active run or enabled automation returns 409 `chat_in_use`. Deleting a Bot cleanly stops its active runs, disables automations referencing it, revokes its active shares, removes it from groups without breaking those groups, and archives its private conversations. Disbanding a group stops active group runs, disables group automations, removes all group memberships while keeping member Bots intact, and archives the group.

Archiving a Bot also archives its private conversations. Archived items disappear from lists, private history search and normal chat access. A previous creation key cannot reopen them. A new conversation needs a new key. The server retains historical runs, existing memories, artifacts and artifact shares under their own retention and authorization rules. This operation does not erase stored data. There is no restore endpoint.

## Conditional webhooks

Before sending a `condition` to `POST /v1/webhooks` or the webhook spec in
`POST /v1/automations`, check for `webhook-conditions` in `GET /v1/capabilities`.
Older servers may silently ignore unknown fields. The TypeScript SDK checks
this feature before either creation call. Omit the condition for existing
behavior. See [webhook conditions and delivery responses](automation.md#webhooks).

SQLite schema 73 adds a nullable match condition. Existing rules remain
unconditional. Custom stores should advertise `webhooks.supportsConditions`
only when they persist the rule and check it atomically before dispatch.

## Trusted host execution

An authenticated host can use the following controls with its own external IDs. Check the `host-queue` and `host-steering` capabilities before enabling controls on a remote installation.

| Operation | Contract |
|---|---|
| `POST /v1/host-executions` with optional `queueId` | Root requests in the same application, service principal and queue start in FIFO order. Use an identifier of 1–128 characters matching the external ID format. Omit it for independent work. The queue orders execution only. The caller still supplies history at submission. |
| `POST /v1/host-executions/:id/withdraw` | Supply `expectedAttempt`. If pickup already happened, return the current execution unchanged. Explicit cancellation remains separate. |
| `POST /v1/host-executions/:id/steering` | Send an `Idempotency-Key` header, `text` (up to 8,000 Unicode code points) and the optional `expectedAttempt`. The policy must permit this host. Up to 16 host updates per attempt, including while queued. A new receipt returns 202 and replay returns 200. Conflicts return 409. |
| `GET /v1/host-executions/:id/steering?attempt=0` | Return receipts in submission order. Omit the query to read the current attempt. Optional `offeredAt` records when the Worker first verified inclusion in the outgoing model window. It may be present while pending. Only `received` confirms consumption after a provider reply. |

Install `trustedHostExecutionPlugin` from `@hyperbot/execution` in the server or embedded profile. Each configured
entry binds an authenticated application and user to an existing execution Bot. The run uses that Bot's granted tools.
The host supplies the run input, history, and context revision directly. Dedicated host executions have no Hyperbot
conversation. The host supplies the history and granted tool catalog. The selected profile controls Bot memory recall and extraction; use a dedicated Bot per trust boundary and configure its memory policy explicitly.
When the host subject owns that Bot, Hyperbot also mounts `search_bot_memory` / `read_bot_memory` on the host run—memories stay Bot-scoped, not conversation-scoped. Group chats and automation triggers still omit these tools.

The document plugins expose `generate_pptx`, `generate_docx`, `generate_xlsx` and `generate_pdf` and their Skills
when the corresponding Bot grants are enabled. The ordinary action flow requires human approval for writes.
Use `listArtifacts(run.id)` and `downloadArtifact(id)` for the resulting files. To permit standalone follow-ups,
set `allowStandaloneSchedules: true` on the trusted profile and grant `schedule_follow_up` to the Bot.
Only a human Bot owner can approve these runs. Provide an explicit time zone. Results appear in schedule history.

An embedded host that owns approval and file delivery can instead use `createHostToolExecutor` from
`@hyperbot/execution`. Supply the store, authenticated subject, Bot ID, dispatcher name, selected local and
scoped providers, and a separate list of grants. Register only pure reads and artifact builders. The adapter's
`definitions()` advertises their schemas without adding them to the model's Bot grants.
Use a submitted dispatcher with a string `tool` parameter naming the approved tool. After claiming the wait,
authorize the original arguments in the host and pass its trusted context revision, model call ID, tool name and
parameters to `execute(principal, request, signal)`. Use a unique revision per active task. A missing, ambiguous,
expired or settled invocation fails closed. The host owns argument binding, deduplication, publishing returned
bytes and resolving the wait. Keep this adapter in the trusted process.

The Worker flag `HYPERBOT_ACTIVE_WINDOW_TOOL=1` opts into the active window tool on openJiuwen 0.1.23.
Use a dedicated Worker for this process-wide switch. The runtime still decides when a window can change.

```ts
const execution = await client.submitHostExecution({
  version: 1,
  externalId: "research-task-17",
  input: "Summarize the new findings.",
  modelRoute: "research-gateway",
  context: {
    revision: "branch-v4",
    history: [{ id: "turn-3", input: "Read the report.", output: "The report is ready." }],
    protectedInstructions: "Use the supplied source references.",
  },
  budget: { maxModelCalls: 5 },
});
```

Use the same external ID and payload to replay submission. A different payload under the same ID returns a conflict.
Use `getHostExecution(externalId)`, `cancelHostExecution(externalId, expectedAttempt)` and
`hostExecutionEvents(externalId, cursor, signal)` to read, stop or replay work. The embedded
`openHyperbot(...).hostExecutions` service accepts the same submission with a trusted `Principal`.
Use `subscribe(externalId, cursor, principal, signal)` to replay and follow the same event log in-process.
For long-running HTTP executions, reopen the event stream with the latest event ID when the server rotates the connection.
Both interfaces bind the ID to the configured subject. Existing tool actions use the normal approval API.
For a service principal, its human operator handles those approvals using an application credential for the same app.

A route alias maps to a versioned operator-installed OpenAI-compatible endpoint, credential, and model ID.
Host requests contain the alias. Hyperbot supplies the registered endpoint and credential only to the active
local Worker. Set the profile version when changing its Bot or trust binding, and the route version when changing
model routing identity. The same binding must be available to resume an interrupted task.
An installed route can use `mode: "execution"` for a host-operated model gateway. Configure the gateway
base and its credential on the profile. Submit the route alias and a `model` with `id` and `acceptsImages`.
The Worker calls `<base>/<externalId>/v1/chat/completions` with the selected model. The gateway can use the
external ID to look up that execution's provider and authorization. Fixed routes continue to select their
model from the profile.
For ordered history with consecutive messages of the same role, supply `context.messages`
as up to 512 objects with `role` (`user` or `assistant`) and nonblank `text` (up to 64,000 UTF-16 units).
Set `context.history` to `[]` and provide `context.windowTokens`. Supply the current input separately.
The Worker imports the ordered prefix once and applies the same window and compaction policy as for paired turns.

Set `context.windowTokens` to the input window after reserving model output if the host wants supplied turns
and in-flight messages to share the native Agent Core window. The Worker imports the supplied turns once.
It compacts older turns when they would fill the initial window and applies native window management as
the task accumulates more messages and tool results. The host can keep the original conversation transcript.
This mode accepts up to 256 supplied turns within the 2 MiB submission limit. Host gateways can identify
the initial summary request via the `X-Hyperbot-Model-Purpose: context-compaction` header.
Saved requests without `windowTokens` continue to use the profile's existing context strategy.
The model-call budget applies to the whole attempt, including compaction and calls after approval.

For an eligible interruption or execution failure, call `retryHostExecution(externalId, expectedAttempt)`
over HTTP or `hostExecutions.retry(externalId, principal, expectedAttempt)` in-process. Use the failed
attempt number. A retry queues the same run ID with an incremented attempt and the original submission.
Repeating the expected attempt returns the existing run. Continue at the last event cursor to see the new attempt.
Runs with prior external waits, known side effects, or an unknown tool outcome require their original recovery procedure.

### Versioned tool catalogs

Enroll allowed catalog references in the trusted host profile's `toolCatalogs` and select one on submission
with `toolCatalog: { id: "research-tools", version: "3" }`. The selected reference is part of the idempotent
request and appears in the execution response. Retain the catalog version while executions using it are active.

A scoped provider implements `catalog.list(scope, reference)` to return granted entries with their names, descriptions,
versions, effects, and schema digests. It implements `catalog.resolve(scope, reference, name)` to recheck the grant and
return the selected tool's full definition and binding. Compute the digest with `toolSchemaDigest(parameters)`
from `@hyperbot/core`. Keep both operations local and synchronous. A host can cache its catalog metadata and
resolve schemas from its own versioned storage.

Hyperbot snapshots the granted descriptors and provider bindings. Agent Core's `tool_search` ranks those descriptors and
loads schemas for the selected matches over the execution's private channel. Hyperbot checks the binding, schema
digest, and arguments again before dispatch or recovery. To publish a changed schema, offer a new catalog version
and keep the previous version installed for active runs. The tool metadata still shares the Worker request size
limit with the run context. The same catalog feature supports eager tools through the existing scoped provider
`definitions` method. Keep catalog names distinct from eager tools and reserve `tool_search` for Agent Core.

The [trusted host example](../examples/trusted-host/README.md) shows a packaged scoped provider and client.

Hosts that own tool execution can enroll references in `submittedToolCatalogs` and submit `tools` along with
`toolCatalog`. Each tool description supplies `name`, `description`, and its `parameters` JSON Schema. Set
`discover: true` to make the definition available through `tool_search`. Explicitly eager schemas remain on the host
model route from the first turn and are not indexed by search. This lets a host translate a dispatcher
into public tools without search recommending the private dispatcher. If a hosted execution spends
11 consecutive model turns exclusively on tool search, its last call within the 12-call execution
ceiling requests a text answer explaining any unfinished work. A smaller host budget still applies.
Hyperbot stores the submitted catalog
with the execution, binds it to the request's idempotency key, and scopes it to the authenticated host.
The submission supports up to 2 MiB. The Worker request size limit still applies to the model-facing context
and eager tool schemas. When a submitted tool uses the name `read_artifact`, that name stays bound to
the host. Hyperbot exposes its own task attachment reader as `read_hyperbot_artifact` from the start
of the run, including for files generated later by tools such as batched webpage reads. The reader
keeps the existing attachment access checks. If the host also submits `read_hyperbot_artifact`,
Hyperbot leaves both names to the host. Hosts can use a distinct name for their own reader.
When native web tools are enabled on a hosted run, Hyperbot offers its reader under
`read_artifact` even before the run has any attachments.

### Host-managed tool waits

For a trusted execution, a scoped tool provider can return `{ content: "", wait: { kind: "job", reference } }`
when its result will arrive asynchronously. A child wait uses `{ kind: "child", request }` to enqueue a fresh
host execution in the same application and subject. A child terminal result settles the parent wait automatically.
Each wait releases its queue slot and carries a deadline. Set `timeoutMs` when the default one-hour wait is unsuitable.

An enrolled scoped provider can implement `prepareHostApproval` to prepare an external approval for its writes.
That function registers an approval reference. The host owns the approval decision and the authorized work that
follows it. The provider can use the stable `ToolContext.callId` to deduplicate external dispatch.

Read the current wait from `getHostExecution(externalId).wait` or the `tool.waiting` event before reporting an external
result with `resolveHostTool(externalId, callId, { ok, content })`. The same receipt replays after reconnect or restart.
A changed response for the same call conflicts. Hyperbot rechecks continuation permissions and the tool binding
before the Worker can use a result. Resolve child waits by letting the child execution finish.

For a submitted tool, `tool.waiting` includes `requiresClaim: true`. Call `claimHostTool(externalId, callId, claimant)`
using the same application and subject as submission. This returns the validated invocation and its arguments.
Use a unique claimant for the live executor and reuse it across transport retries. Hyperbot grants the wait to one
claimant, and that claimant supplies its ID with the result. The host applies its own approvals and uses the call ID
to reconcile execution before reporting a result. Tool arguments are available through the claim response.

Set `steerIfActive: true` on an eligible text dispatch to adjust the active task. During generation, the Worker interrupts the current reply and requests a revision on the same run and attempt. Steering alone leaves pending questions and approvals open. Omit the flag or use `false` for a normal message. Runs for the same Bot and conversation queue in order. To withdraw a queued task safely, send `onlyIfQueued: true` and `expectedAttempt` to `POST /v1/runs/:id/cancel`. If work has started, the endpoint returns the current run unchanged.

Private task controls use a structured dispatch. Send `{ "input": "", "control": "status" }` for progress or `{ "input": "", "control": "cancel" }` to stop active work. These operations require a human owner, an idempotency key and no quote, attachment, steering or reply options. A stop leaves queued work intact. With no eligible task the server returns `409 steering_unavailable`. Replaying a key returns the stored reply even after another task starts. Use the run-specific cancel endpoint to target a particular attempt.

```ts
await client.controlConversation(chatId, "status", crypto.randomUUID())
await client.postMessage(chatId, {
  input: "Review this draft",
  replyOptions: { reasoningEffort: "high", progress: { mode: "off" } },
}, crypto.randomUUID())
```

Chat uses a **Status** button to read the displayed run and a **Stop task** button to cancel it. The SDK no longer exports `parseChatCommand`. Send ordinary text, including `/status`, `/stop` and `/cancel`, as `input`. Bind controls to UI actions or authenticated command events from the messaging platform.

Private and group message dispatches accept `replyOptions` for a new turn. The settings stay with the original message across retries and scheduled group replies. Reusing a key with different options conflicts. Omit steering and any question ID when setting options. Unknown fields and invalid values return `400 invalid_reply_options`.

| Field | Values and behavior |
| --- | --- |
| `reasoningEffort` | `auto` uses the adaptive policy. `off` disables thinking on supported routes. `low`, `medium` and `high` enable it and request the given effort. Provider support varies. |
| `progress.mode` | `auto` uses the server policy. `off` suppresses opening lines, check-ins and progress notices. `detailed` uses a check-in interval of at most 30 seconds by default. Approvals and questions remain visible. |
| `progress.opening` | `false` suppresses previews. `true` also allows previews on short turns. The profile, room policy, progress mode and budget still apply. |
| `progress.checkinIntervalMs` | Use 0 to disable check-ins or an integer from 5000 to 86400000. A global check-in disable still applies. |
| `toolMode` | Group only. Defaults to `auto`. Use `text` for a native text round as described below. |

## Native skill discovery

Use `client.listBotSkills(botId, { conversationId })` or pass `{ groupId }` for a group.
`GET /v1/bots/:id/skills` requires exactly one of those query parameters.
The caller must own the Bot and have access to the selected chat. For a group,
both the caller and the Bot must be current members. The response lists the
name, description and opaque revision of each discoverable native skill.
Explicit-only skills, instructions and resource paths stay private. Discovery
does not start a run or confer permission. The runtime checks grants again
when the Bot reads a skill.

## Groups and handoffs

For a worked example of independent replies and sequential review, see [Review a draft with two Bots](how-to/group-review.md).

When capabilities include `automatic-teams`, a human owner with bots and groups scopes
can use `POST /v1/groups/automatic` with `{ name, homeBotId }` and a required
`Idempotency-Key`. Replay returns the same group. Changing name or Home with
the same key returns 409. This requires tool continuation, group chat, handoff and bot creation.
The owner and Home are the only initial members. Mention Home on each message.
For human turns with automatic delegation enabled, the native coordinator
chooses an action in its regular model turn. It sees the current request
and recent public delivery receipts. Even when the receipt list is empty,
the request describes the current grant for creation, reuse and private
messaging. It can answer directly, hand off
public work with `delegate`, or use private messaging tools when available.
The coordinator is instructed to handle simple questions, status requests
and work reserved for it directly, and to delegate multi-step work and
requested reviews. These are instructions to the model. There is no
separate classification call or guaranteed routing outcome. The host
checks authorization, recipient and project when committing a handoff.

The model can use `search_bots` to rank the eligible roster and `ensure_bot` to
resolve a proposed role. It can also pass a role inline to `delegate` with
`bot_id=new`. Without a staged role, selecting
`new` requires the inline name, description, instructions and capabilities.
A missing profile returns a correction to the coordinator and creates no
assignment. For an automatic handoff, an empty string in the optional
`public_reply` field means no public draft. Whitespace-only drafts remain
invalid. Only an accepted handoff commits a new Bot. Managed roles
belong to one owner and Home and can be reused across groups. Each group retains its own history.

An automatic coordinator decides who owns the current request in the same model
turn that can call `delegate`. Having all the facts limits history search and
does not assign the work to Home. The coordinator can answer simple questions
directly and respects requests to work alone. More complex work can go to a
teammate even on an empty roster. Only a committed child proves delegation.

The coordinator sees direct answers alongside the available team actions.
Public delivery references identify their channel. An eligible teammate's
project reference points to `delegate` for continuation, even after the
reply leaves the recent history window. Only an explicit private request
calls for a separate message. The host checks the recipient and session
again when the model calls the tool.

In an automatic team, an address in a message cannot schedule another
speaker. Home must use `delegate`. Omitting `artifact_ids` in an automatic
delegation passes no files. The host checks each explicitly selected file
against the current run's grants. Ordinary handoffs and private messages
still require the list, even when empty.

A required or attempted delegation without a child run fails with
`handoff_invalid`. A direct reply alone cannot establish an assignment, even
if it claims one. Chat labels replies from `groupChat().coordinatorBotId`
with the handoff status from the run.
Use the child run linked to the parent as the assignment receipt. Use the
recipient's published reply to establish delivery. On a direct turn the
native coordinator can see up to six recent verified teammate replies from
its authorized group history. Each contains the public author and up to
160 characters of the reply. Home keeps the routing identifiers of verified
project deliveries out of its public status text, including the delivering
Bot ID and continuation reference. The typed records remain intact. A value
provided in the current request can still be quoted.
A missing entry cannot prove that no work
happened outside that window. Staging a role, seeing
an address or receiving a draft proves neither.

While an automatic Home waits for an answer to a single `ask_user` question,
the owner may post a separate message to Home. That turn uses its own
checkpoint while the question is open. Its history skips the message
that opened the pending question. The message remains visible in the
group and eligible for history after resolution. The question stays bound to its
original run. Only an action response answers it. Approval requests still
hold the queue, as do pending questions in ordinary groups and private chats.

For a new public project, the native coordinator chooses a distinct
`project` label for the selected Bot in this group. A label that resolves
to an existing session for an eligible teammate requires a delivery
reference, even when spelling differs only by case or whitespace.
For a revision, copy `resume_from`, `bot_id` and `project` together from
the matching public delivery. If the reply has left the short conversation
window, the eligible Bot's roster entry can still supply its reference.
The roster includes the latest successful public reply per project for up
to 16 recently delivered projects in this team before the request. The
coordinator also sees these references in its current request, without
the earlier reply text. Preserve a short public project name if the
user provided one.
The host verifies that the delivery is
still visible in this group and matches the recipient and normalized
project. When the current request has an explicit group reply target,
a continuation must also match the session of that earlier user request
or teammate delivery. A direct Home answer alone cannot establish
a teammate session. Without a reply target, the coordinator must also
supply `request_project` from the current human request. A named target
must appear in that message and match the selected project after label
normalization. A reply link can supply the evidence when the message
omits the name. A supplied name must still agree. Use an empty string
only for a clearly unnamed follow-up. Omit the field for new work.
Without a reply link, a label embedded in another delivered project name
is insufficient evidence. An empty reference conflicts with a different
eligible project label in the request. If another project's name appears
only as a caption, reply to the intended delivery to disambiguate. The host never selects a project from message text.
A conflict creates no assignment. The coordinator can correct
the call. A new group starts fresh even with the same Bot and label.
A specialist receives up to 32 previously completed turns in that
project, subject to the context budget.
Home still sees the shared conversation and can summarize relevant facts.
Use separate groups for distinct audiences. Read
`listGroupMembers` and `groupRunContext` for actual recipients. Manual additions
and Home removal are blocked. Removing a specialist excludes it from this group.

```ts
const group = await client.createGroup("Release");
const scout = await client.createBot("Scout", "Organize the facts and sources.");
const writer = await client.createBot("Writer", "Write a short briefing from the handoff.");
await client.addGroupMember(group.id, "bot", scout.id);
await client.addGroupMember(group.id, "bot", writer.id);
const dispatch = await client.postGroupMessage(group.id, {
  input: "Prepare today's briefing.",
  mentionedBotIds: [scout.id],
  handoffBotId: writer.id,
}, randomUUID());
```

Use member kind `user` for human accounts and service principals. Explicitly mentioned Bots receive independent runs that can execute concurrently by default. For a handoff, mention the initial bot and supply one receiving bot. The child receives the instruction, summary, and specifically authorized files. The final reply is published through its own delivery receipt. Use `retryHandoff` for an eligible failed child or `retryResultDelivery` if the output already exists.

#### Group turns

Set `replyMode` on a group dispatch with two to eight distinct `mentionedBotIds`.
The SDK default, `"parallel"`, treats the IDs as a set. Each Bot sees the history
before the message. With `"sequential"`, the array sets the speaker order.
Each speaker waits for preceding speakers and can read their public replies.
Chat requests a sequence for multiple individually selected Bots by default.
Selecting **@everyone** in Chat defaults to parallel replies.
For a sequence, the message retains the ordered IDs and a `multiple` routing decision.
Reusing a key with a different mode or sequence returns `409 idempotency_conflict`.
A single recipient or handoff must omit `replyMode`.

```ts
await client.postGroupMessage(group.id, {
  input: "Review the release notes and summarize the findings.",
  mentionedBotIds: [scout.id, writer.id],
  replyMode: "sequential",
}, randomUUID());
```

The standard application profile accepts `audience` on both group message endpoints. Check `groupChat(groupId).structuredAudience` before using these modes with an older deployment. Update the server and Worker together. Clients that previously relied on text addresses need to send recipient IDs or a broadcast action. The built-in router treats names, `@everyone`, quotes in prose and pasted code as content.

| Audience | Who can reply |
| --- | --- |
| `auto` | One speaker, subject to the room's reply policy. Omit recipient IDs. |
| `selected` | Supply one to eight distinct member IDs in `mentionedBotIds`. To authorize one specific handoff, supply a single sender and `handoffBotId`. |
| `all` | All current Bot members, up to eight. Omit recipient IDs. Replaying a successful request reuses the original recipients even after membership changes. |
| `collaborate` | Allow eligible speakers to invite peers or delegate work. Supply an initial speaker by ID or let the room select speakers. Membership and handoff policies still apply. |

Omitting `audience` with recipient IDs selects those IDs. Without IDs, the room applies its normal routing policy. In **Mentions only** mode a plain message stays quiet unless it quotes an eligible Bot. An explicit broadcast still works. Use a new message for `all` or `collaborate` and omit `steerIfActive`. Automatic teams keep their configured coordinator workflow. The coordinator's prose cannot establish a handoff. Check the linked child run or the invitation receipt.

With automatic replies enabled, the default router chooses one initial speaker for an unaddressed message. It prefers the quoted Bot, then the most recent active Bot that replied, then the first remaining Bot. In Chat, Enter steers a single running group task when available. Choose **Send follow-up** to queue another message. A message addressed to a different Bot goes to that Bot.

For an unquoted message without selected recipients in a group with two to eight Bots, the initial speaker may use one metered model call to select an eligible speaker. The decision uses the public roster with stable IDs, up to eight recent public messages and the original text. It skips requests over 8,000 characters. An automatic turn allows at most one speaker. Only `collaborate` authorizes a model-selected sequence or collective participation. The host checks returned IDs against the frozen roster and current permissions.

The host keeps its fallback choice out of the selection prompt. The Worker and local CLI distinguish recent speakers by eligible Bot IDs, even when display names coincide. The selector receives at most 500 Unicode code points per history item. It does not receive IDs for humans or former members through those speaker fields. The selector can use a direct request by name or public role to choose a roster ID. Names in examples and exclusions carry no delivery authority. To guarantee a recipient, use `selected` with that Bot's ID.

A speaker receives its own current role for this group. In shared conversations the native Worker uses verified human IDs to distinguish the requester's history, even if display names match. Public roles and display names confer no permissions.

For an automatic, unassigned text message, the selector uses the same routing call to decide whether to participate and who should speak. It can ignore conversation between people, respond to a direct request or follow-up, or intervene when the group has a concrete unresolved task. For example, asking who is free for dinner is for the participants. Asking how to split the bill can invite help without a mention. The selector can use the number of messages since the last Bot reply in the visible eight-message history to avoid repeating an answer. There is no fixed cooldown. A short follow-up can get an immediate response, and an unresolved factual disagreement can invite verification.

For unsolicited help, the selector considers whether several messages together reveal a concrete task, whether the answer would add reliable information and whether a person is better placed to answer. The selector checks which human exchange a follow-up belongs to before considering earlier Bot replies. A new request for confirmation or missing information can still need an answer. When a follow-up refers to earlier work, the selector can point to the relevant reply in that same visible history. The host can route the new turn to its eligible Bot author even if another Bot spoke more recently. This does not reopen a completed run or authorize access to any other conversation.

For automatic text turns, a valid silent decision at either confidence level completes the initial run without publishing a Bot message. A four-second selector timeout or a failed model or CLI call also requests silence. Retrying with the same key returns the original receipt. The host rejects silence after steering, visible output or delegation, and for explicit recipients, quoted replies, collaboration and attachments. A malformed decision, a decision that contradicts its audience or a low-confidence speaker selection leaves the initial speaker in place. If the Worker cannot reserve a routing call within the model budget, it keeps the reserved answer call for the initial speaker.

Local harness Bots use the same audience rules and host checks as built-in Bots. The initial local speaker uses its configured CLI for the decision in a separate workspace without a saved chat session, Hyperbot tools or attachments. This may consume CLI quota. The routing response stays out of chat. The selected speakers use their own sessions and permissions. A Bot receiving a public invitation answers that invitation with the original human request as background.

Once the host assigns a Bot to a human message, the default Worker records the participation decision and starts the reply. It skips a second model check for each assigned Bot, so these turns omit the optional waiting notice from that check. A persisted public invitation bound to its recipient also skips that check. Private handoffs and automated triggers retain their participation checks.

For scheduled group speakers and replies to quoted group messages, the default Worker starts the answer without a separate model call to write a progress preview. This keeps the quote or upstream results available from the first answer call. It does not change reasoning mode, tool availability or streaming. Turns with attached input files and automatic coordinators keep their usual preview behavior.

The host checks the original roster against current permissions and suppresses automatic scheduling after steering or a delegation attempt.

- **Selected speakers** take turns in the requested order. The host commits the schedule before the initial Bot starts its answer. The initial routing run succeeds without publishing a message. The selected Bots answer the human directly and cannot expand the schedule. Messages with attachments cannot switch speakers this way.
- **Whole-room participation** starts with a published response from the initial Bot. Other eligible members then contribute in turn. For a text-only discussion the first Bot does not see the silent transfer tool, including after a tool pause. A greeting to the group alone does not request individual contributions.
- **Follow-ups** use the public conversation and the latest human message. The audience decision selects speakers only. Each speaker interprets the request in context. A conversational reply never grants tool permissions.

The initial dispatch does not include subsequent turns. Observe the room to see who actually responded. For turns started by a published Bot reply, entries in `groupChat().runs` and `group.run.state_changed` events can include `invitationMessageId`. Use it to display progress below that reply. Keep `sourceMessageId` for the original request and as a fallback when the reply is unavailable.

On collaborative turns, the native `invite_speakers` tool publishes a Bot’s contribution and requests a public response from one or more eligible members. It accepts `public_reply` and an array of unique roster IDs in `bot_ids`. A plain message containing `@Name` never schedules a reply. The host verifies the tool receipt, publication, current membership and handoff policy. Use `delegate` to transfer a task or share selected files. Clients that require a fixed order can supply `mentionedBotIds` and `replyMode` up front, including when using a local CLI.

In a single-speaker exchange a requested speaker can return after completing a turn. The same invitation from the same speaker to the same recipient cannot restart work on that human message. The host stops at 32 runs, including initial assignments. It skips self-invitations and teammates already answering. Broadcasts, parallel assignments and preselected schedules keep their participation limits. Speakers see public replies to that message. An invitation conveys no private notes, file grants or approvals. Observe subsequent runs through `groupChat` or group events. Replaying a submission returns only the initial runs.

Chat shows the linked run status under the public invitation. Only linked runs confirm delivery. Parallel replies appear as ready. Late replies retain their original reference.

For a text exercise, send `replyOptions: { toolMode: "text" }`. Eligible native room turns omit the host tool catalog and the built-in history search tools. An unassigned turn still uses the normal audience decision, including its model budget and the option to stay silent. A newly selected speaker inherits the text-only setting. Attachments, delegated child work, triggers, hosted execution and automatic teams retain their normal tools. Use explicit sequential recipients for a text-only relay. The strings `/room-text` and `/final` have no special meaning to the API.

When the human explicitly requests a single teammate to speak without a proxy response, the host can use the authorized handoff path to deliver that turn under the teammate’s identity. Check the child run and its delivery receipt before treating a transfer as complete. A model-generated tool envelope cannot start a task.

A profile extension can replace the policy through `groupServices.router`. The built-in router advertises `nativeAudience` to enable the constrained speaker decision. Custom policies still control their own automatic routing. The old `addresses` hook has been removed. Service principals use explicit IDs to request a reply.

With Bot handoffs enabled, a personal Bot can use `send_bot_message` to ask another active Bot owned by the same human for help. One accepted message per turn opens or reuses a private project chat for that sender, recipient and origin. Only the request and explicitly selected attachments travel with it. The recipient can consult its own enabled read-only history and memory tools. It cannot forward the request, write notes or run external actions. The original turn waits without holding a worker slot, resumes with the reply or terminal status and answers in the original conversation. No polling or second user message is required.

Application credentials cannot initiate personal consultations by default. A host may set `HYPERBOT_PRIVATE_BOT_MESSAGING_APP_ID` to the exact registered ID of one trusted Chat application. Only a human owner's private chat can consult existing Bots of that owner. The child run, project chat and receipt stay scoped to the calling application, including when the sender uses an older owner chat. This does not enable automatic Bot creation, change group policy or grant approval privileges.

An automatic team's coordinator can also send an explicit private message to an existing active teammate. This separate route returns a queued receipt, grants no personal recall and never automatically reposts a private result into the group. It cannot create teammates or forward group attachments. Once Home attempts a public delegation, it cannot start a private message in the same run. Home can correct a failed continuation or ask for clarification.

The originating conversation can use `read_bot_reply` with a receipt, recipient or project filter. Without a filter it checks the latest message. Only a successful result contains the recipient's reply.

When every change to a private assignment was received, `input_precedence: "latest_received_change_per_field"` tells the original sender to start with the original inputs, apply the changes in order, and use only the last received value of each changed input. Preserve unaffected inputs and check the revised answer independently. Changes confer no permissions.

To combine results in a personal chat, start the independent assignment first. Then call
`read_bot_reply` with the full active receipt shown by `amend_bot_task`, including its attempt.
The read pauses until that execution finishes, even if it completes before the read starts.
A plain receipt remains a status check. Cancelling the summary leaves the earlier assignment
running. The reader receives no output for stale attempts or for another conversation.

For follow-ups, the source conversation, sender, recipient and normalized private project label identify the session. A public assignment with the same label uses a separate session. Use `delegate` for a public answer from the teammate.

In a human-started group chat, asking one Bot to hand the conversation to a teammate by name can also create a handoff. The active Bot's `delegate` tool lists eligible teammates from the group. The selected Bot replies under its own identity.

The handing-off Bot can send a user-visible draft through `public_reply` before its teammate replies. The receiving Bot can read that published draft separately from the internal handoff summary. Bots already assigned to answer the same group message are excluded from automatic delegation.

Private Bot replies may include `sourceArtifactIds`, a subset of the message's attachment IDs produced by batch webpage reads. Chat groups these under **Sources**. Downloads, references and access checks are unchanged. Clients can display all attachments when this field is absent.

Use `replyToMessageId` to quote a message in the same conversation. Use `artifactIds` to reference files the current caller can access. In a private chat, an immediate follow-up retains the previous Bot deliverables but omits supporting sources. Quoting that Bot reply can restore its sources. With context history enabled, the [attachment reader](extensions.md) can also look up earlier uploads and delivered files in the same chat. This lookup gives the reader access on demand without adding those files to the new task inputs. All files still require the caller’s existing access.

## Events and actions

In a personal chat, read `progressUpdates` on the run for intermediate results.
The Worker can call `report_progress` while it continues working. With automatic
continuation and check-ins enabled, a quiet run can also emit a `checkin` after
four distinct successful reads or 90 seconds of silence by default. A check-in
reports activity only. Use the final run state and output to determine completion.
Automatic continuation keeps the run ID and preserves pending owner updates,
including edits submitted during approval of the last tool in a round.

The run owner can read execution metadata using `client.executionEvents(runId, cursor, signal)` or
`GET /v1/runs/:id/execution-events`. Use the last event ID from this stream as its next cursor.
A `tool.state_changed` event with status `skipped` means the call was ready
but the run ended before dispatch. An approved action keeps its approval.
An in-flight write without a receipt still has status `unknown`.
It records state transitions, model admission and reported usage, and tool status under stable call IDs.
Local CLI runs also emit `harness.phase` with a fixed `phase` name. Only the run owner in
the originating application can read that stream. Repeated signals for the same phase
are coalesced and each turn records at most 160 phase changes. Tool receipts remain
independent of this limit. A `tool` boundary hands off timing to the tool receipt.
These events omit model inputs, tool arguments, tool results, and credentials. Existing runs retain
their state history after upgrading. Model and tool metadata is recorded for operations committed after the upgrade.

Load `conversationChat`, `conversationRunSnapshot`, `groupChat`, or `actionInbox` first. Start the matching event stream at the returned cursor. Persist the last processed event ID and pass it as the SDK cursor or HTTP `Last-Event-ID` on reconnect. Message, run, group, and inbox cursors belong to their own streams.

For one run, [`waitForRun(runId, onEvent, signal, cursor)`](sdk-guide.md#stream-progress-reconnect-and-finish) sends the saved run event ID as `Last-Event-ID` on the first request and advances it on reconnect.

```ts
const inbox = await client.actionInbox();
for await (const event of client.actionEvents(inbox.eventCursor, signal)) {
  console.log(event.type);
}
```

### Owner auto-approval

A host can allow selected applications to offer this setting using the [approval reviewer](extensions.md). `GET /v1/permissions` returns the optional boolean `ownerAutoApproval` for each eligible Bot. An absent field means the option is unavailable. The initial value is false.

Use `PUT /v1/bots/:id/owner-auto-approval` with exactly `{"enabled":true}` or `{"enabled":false}` (SDK `setOwnerAutoApproval(botId, enabled)`). Success returns 204. Invalid input returns `400 invalid_approval_mode`. Untrusted clients, nonowners and callers without Bot access receive `404 bot_not_found`. Repeating an enable request preserves its original message boundary.

The setting is scoped to the human owner, Bot and application. It applies to new chat messages from that owner in private conversations and groups, including replies routed from that message. The server verifies both the original sender and the current execution identity. Disabling takes effect for subsequent decisions. Completed writes and approvals already issued cannot be undone. The existing grant checks at dispatch still apply.

### Private approval rules

A direct human owner with Bot access can call `GET /v1/bots/:id/approval-rules` (`approvalSettings`). Add `?actionId=...` to inspect a pending plan. Only an installed reviewer can return a candidate. A registered application needs an explicitly bound host plan and can only manage its own settings. The permissions snapshot includes `approvalSettings` for configured Bots. Pending actions include `approvalPlan` only for eligible calls in the same scope. Use `PUT` with `mode` set to `manual` or `auto_review` (`setApprovalMode`). An unavailable reviewer rejects auto-review with `409 review_unavailable`.

Use `POST` on the same path with `actionId`, the returned `fingerprint` and an `effect` of `ask_first` or `never_ask` (`saveApprovalRule`). The server recomputes the plan, rejects stale matches with `409 approval_plan_changed` and returns the existing rule on duplicate requests. A rule applies to future calls. Resolve the current action separately. Use `DELETE /v1/bots/:id/approval-rules/:rule` (`removeApprovalRule`) to revoke a rule. Removing a Never ask grant restores manual review for unmatched calls.

In private chats a plain message from the task owner answers a single pending
`ask_user` that accepts custom text. The dispatch returns the existing run
and a new user message. Replaying the same key returns the same receipt.
To bind the answer to the displayed question, pass its `answerToActionId` on
the private dispatch. This also works with `steerIfActive: true`. A structured
control can carry the question ID to guard against stale actions. A stale ID returns
`409 action_unavailable`. To queue a separate message while a question is
pending, set `answerToActionId: null` and omit steering. Ordinary steering,
quotes, attachments, closed choices and authorization prompts keep their usual behavior.

Use `resolveAction(id, { decision: "answer", text })` to answer a question, or `{ decision: "approve" }` and `{ decision: "deny" }` for an approval. Return a desktop through the [computer lease API](computers.md#human-takeover). When `ask_user` offers `options`, the answer may be a custom text instead of one of the options unless the call set `allowOther: false`. With `allowOther: false`, or for other choice questions such as `request_connector`, an answer outside the options returns `400 invalid_action_response`. Blank answers and answers longer than 2,000 characters are always rejected. Tool configuration uses `listBotTools` and `setBotTool`. Tool grants and human permissions are checked again at execution.

Pass `expectedAttempt` on a channel callback. The host checks it against the current run attempt before applying the response. A stale response returns 409 and leaves the pending action unchanged. Identical approval and clarification responses for the same action and attempt are idempotent. Gmail searches require a pending action and cannot be replayed after resolution.

Files remain private to eligible callers until published to a group or explicitly shared with a scoped application and user. Use `previewArtifact` for supported text, `downloadArtifact` for full bytes, and `listInputArtifacts` to enumerate available inputs.

Upload local files through `uploadArtifact(name, blob, key, groupId?)`, then pass the returned IDs as `artifactIds` when posting a message or creating a standalone run. The upload endpoint accepts raw `application/octet-stream` bytes, a URL-encoded filename in `X-Hyperbot-File-Name` and an `Idempotency-Key`. A private upload is available to its owner in the uploading application. To attach it to a group message, upload it with that group's ID. Group members gain access when the message is sent. Uploaded artifacts have a null `runId`.

Each file can be up to 8 MiB, with up to eight attachments per message or task. PNG, JPEG and WebP uploads have inline previews. The built-in reader accepts images up to 8 MiB for a vision-capable model. The model provider may impose a smaller limit. The Bot can read supported UTF-8 text formats directly. Other file types remain downloadable and can be opened on the Bot's computer using the approved desktop staging tool.

For a UTF-8 `.svg` upload or export up to 1 MiB, Hyperbot checks the XML root and SVG namespace. Documents with a DTD, external processing instructions or more than 128 nested elements are ineligible. The SDK's `artifactImage(id)` returns eligible SVG files as `image/svg+xml` with a sandboxed Content Security Policy and `nosniff`. Use the URL as an image source. Never insert the response into HTML. Chat shows a thumbnail and keeps the original download. The Worker can read the XML as text. SVG is excluded from raster vision inputs.

A file saved as `application/octet-stream` keeps that media type. On an
authorized `read_artifact` call, the built-in reader can pass it to a vision
model if its `.png`, `.jpg`, `.jpeg` or `.webp` suffix matches the image
signature and it fits the size limit. The signature check does not decode
the image. The binary receipt does not enable an inline preview or grant
another task access. A configured reader that accepts the file takes priority.

The built-in reader treats UTF-8 `.json`, `.jsonld`, `.geojson`, `.jsonl` and
`.ndjson` files as text. It does not resolve remote contexts or interpret
embedded instructions. For a direct read at offset zero, a document of up to
6,000 characters is returned together when the escaped result fits the
inline budget. For larger files or ZIP entries, follow `next_offset` until
it is null and check `truncated`. Previously uploaded binary receipts keep
their original media type. The reader checks the bytes before returning
text from them. Files with invalid UTF-8 or NUL bytes are not read as JSON text.

The API checks the submitted attachments before starting or resuming a run. If the execution principal loses access to a required attachment, the API interrupts the run with `input_artifact_context_unavailable` before invoking the model.

See the [contracts source](../packages/contracts/src/index.ts) for payload types and the [SDK implementation](../packages/sdk/src/index.ts) for complete method signatures.

## Desktop maintenance

A human owner with the computers scope can use `POST /v1/bots/:id/computer/update` or
`client.updateComputer(botId)` to recreate a desktop while keeping its home. Pass
`{ defer: true }` to queue recreation for the next wake after sleep. The in-memory flag
`updatePending` indicates support and pending work. Reapply deferred requests after a server restart.
When `canErase` is true, `POST /v1/bots/:id/computer/erase` requires `{ confirm: computer.id }`.
The SDK equivalent is `client.eraseComputer(botId, computer.id)`. This permanently deletes
files and browser sessions. Immediate operations return 409 while the desktop is in use.

## Model failure diagnostics

For a failed run with `execution_failed` or `agent_iteration_limit`, the owner using the original
application may see `run.lastModelFailure` on run reads, summaries, run lists
and conversation snapshots. It describes the latest primary agent call in
the current attempt. Auxiliary calls and earlier attempts are excluded.

A response cut off at the output limit reports `output_truncated`, even when
the provider reported token counts. Split the task before retrying.
A provider context rejection (400 or 429) reports `model_context_overflow`.
Shorten the input or choose a larger window. A plain 429 remains a rate limit.
The Worker accounts for the model catalog's `max_tokens` or `max_completion_tokens`
when reserving generation space. A failed request never changes another Bot's budget.
Other possible values are `model_http_401`, `model_http_402`, `model_http_403`,
`model_http_429`, `model_http_5xx`, `model_timeout` and `model_transport`.
The field is absent when the latest call lacks a recognized failure or the
reader lacks usage access. Shared events omit it. Provider text stays private.

## Search conversation messages

Use `client.searchConversations("release notes", 20)` or
`GET /v1/conversations/search?q=release%20notes&limit=20` to search visible
messages. The query accepts 1–256 characters. The limit defaults to 20
and accepts 1–50. Results are ordered newest first and include
`conversationId`, `messageId`, `kind`, `botId` (null in groups), `at`,
`authorName` and a plain-text `snippet`. The same workspace, application,
Bot access, membership and archive checks apply as when opening a chat.
Invalid requests return 400. Storage providers without search return 503.

The SQLite index also supports `search_sessions`. Private session recall
can match tool names and states. Arguments and tool result bodies are excluded.
The Chat sidebar searches message text only. Use Cmd+K or Ctrl+K and select
a message to open it in context.

## MCP diagnostics

When the MCP plugin is installed, `GET /v1/mcp/calls?afterId=0` or
`client.mcpCalls(afterId)` returns up to 100 completed calls in completion
order. Pass the last entry ID to continue. Only the original user and
application can read entries for runs still visible to them. The in-memory
buffer retains the last 2,000 completions and resets on restart. Reset
the cursor on restart. Page time bounds are start times in Unix milliseconds.
Duration starts at dispatch after approval. Argument keys are limited to
32 identifiers. The endpoint exposes byte counts and fixed status categories
and omits argument values, result bodies and upstream errors.

## Run trajectory

Check for the `run-trajectory` capability before displaying diagnostics.
`GET /v1/trajectory` lists the caller's visible runs in the current
application, most recent activity first. Filter by `conversationId`,
`groupId` or `botId`. The default limit is 50 and the maximum is 100.
The SDK equivalent is `client.trajectory({ conversationId, limit: 10 })`.

Use `GET /v1/runs/:id/trajectory` or `client.runTrajectory(id)` for a
single run. Omit `attempt` to select the current attempt. Pass a specific
attempt to inspect its model and tool calls. The endpoint returns 404
for a missing or inaccessible run. Treat diagnostic summaries as private
even when recognized credentials are masked.

Local CLI sessions add `harness` spans for observed phases. The timeline does not
count these spans as billed model calls or tokens. The available phases depend
on the CLI and its event protocol. Connector calls appear once as ordinary tool
spans. The `run-trajectory` capability is also available on hosts that enable
local harnesses without a persistent Worker.

Private specialists expose the coordinator as `parentRunId`. The coordinator trajectory includes specialists from the selected attempt in `childRunIds`. A `wait_agent` span identifies the child through `childRunId` during the wait and after the result returns. SQLite records the coordinator in `runs.parent_run_id` and the assignment attempt in `subagent_tasks.attempt`. The latest `wait_agent` call remains in `subagent_tasks.wait_call` after completion. Join to `tool_calls.id` and check for status `executing` to identify a live wait. Earlier waits retain the child ID in their receipts.

## Model usage by run

`GET /v1/runs/:id/usage?attempt=0` returns totals, purpose buckets and
`byModel` buckets keyed by the bound model ID (null for unattributed calls).
Both breakdowns cover the same calls, including private specialists for that
parent attempt. Omit the attempt for all attempts. Older servers may omit
`byModel`. The SDK exposes the result through `runUsage(id, attempt)`.

The same owner-scoped response can include two additional arrays. Older
servers may omit them.

- `byRun` groups those model receipts by `runId`. Match the requested ID to
  the coordinator and child IDs to private specialists. A participant without
  model receipts has no row. Missing provider measurements remain unknown.
- `tools` groups persisted host tool requests by `runId` and `name`.
  `requests` counts recorded requests, including pending approvals. `started`
  and `finished` count recorded execution starts and ends. A finished interval
  can include a failed execution. `elapsedMs` sums closed intervals and may
  exceed wall time when calls overlap. Pending and untimed requests contribute
  no duration. External fees and provider-side tools are outside this measure.

Arguments and tool results remain outside this report. The attempt filter
applies to both arrays using the parent attempt for specialist work.

## Python client

[Run a complete Python example](tutorials/python-run.md) to submit a task once, exit and read the result in a new process.

From a checkout, install the async client with Python 3.12 or later and
`python -m pip install ./packages/python-sdk`. The client uses the HTTP API.
Only the server needs the Agent Core Worker.

```python
import asyncio
import os
from hyperbot import Client

async def main():
    async with Client(os.environ["HYPERBOT_API_URL"], os.environ["HYPERBOT_APP_TOKEN"]) as api:
        bot = await api.get_bot(os.environ["HYPERBOT_BOT_ID"])
        run = await api.create_run(bot["id"], "Summarize the release", "release-summary-1")
        print(run["id"], run["state"])

asyncio.run(main())
```

Save the key before submission. Reuse it with the same input after a lost
response. Use `get_run(id)`, `run_usage(id)` and `current_user()` to inspect
the run and its caller. To stop the observed attempt, use
`cancel_run(id, run.get("attempt", 0))`. Responses keep the HTTP field names.
Catch `HyperbotError` for the HTTP status and error code. Handle transport
failures as `httpx.RequestError`. Use HTTPS outside loopback.

Follow one run with the cursor saved for that server, identity and run.
The helpers below belong to the application.

```python
from contextlib import aclosing

async with aclosing(api.events(run["id"], saved_cursor)) as events:
    async for event in events:
        await apply_event(event)
        await save_cursor(run["id"], event["id"])
```

Start at zero for a new run. The iterator retries transient disconnects
up to three times without progress. This includes a connection that closes
after an event ID but before the payload arrives during final replay.
Repeated truncation raises `httpx.RemoteProtocolError`. A mismatched run ID
in an event or snapshot raises `HyperbotError` with code `invalid_response`.
If the client stops before saving the cursor, the same event
can arrive again. Make the handler idempotent. Closing the iterator
leaves the server task running.

### Retry group delivery from Python

A run can succeed while a reply or file still awaits publication. Use the
run owner's credential and the original run ID. List receipts and select
the specific publication the user wants to retry. An empty list means
there are no saved receipts for that run.

```python
receipts = await api.list_result_deliveries(run_id)
receipt = next(item for item in receipts if item["id"] == delivery_id)
if receipt["status"] == "pending":
    receipt = await api.retry_result_delivery(run_id, delivery_id)
if receipt["status"] == "published":
    print(receipt["messageId"])
else:
    print("Publication still pending", receipt["attempts"])
```

After a lost response, list receipts again before retrying the same ID.
A published receipt returns the original message ID. Retrying delivery
uses the saved output without another model call. A successful HTTP
response can still report `pending`. If the destination is unavailable
(409) or the file cannot be verified (503), restore access or the original
file before retrying. Other group members cannot inspect or retry the
owner's deliveries. This API covers local group publication only.

## Group settings

With the `group-settings` capability, current members with the groups scope can
read settings. Only the group owner can patch them.

- `mentionsOnly: true` keeps ordinary messages in history without starting a task or steering a running Bot. Selected IDs still work. With the standard router, explicit @ addresses and replies to current Bot members also work. A bare name followed by a comma does not trigger a task in this mode. Set it to false to restore normal routing. The default is false and may be omitted from settings. Initial group chat pages and settings events carry this flag.
- `botRole: { botId, label }` sets a public responsibility on one active Bot membership. Use up to 60 UTF-16 code units or an empty string to clear it. Read `responsibility` from the member list after `group.members.changed`. Rejoining clears the label. This display field is independent of Bot instructions.

The owner can also update `name` (nonempty, trimmed, up to 100 characters) and the boolean `learningEnabled`. Renaming
keeps the group ID, history, membership and files. Initial chat pages include
`groupName`. Subscribe with `settings=1` (SDK option `includeSettings: true`) to
receive `group.settings.changed` events with the name and available learning setting.

The learning switch appears only when group capture is available. Disabling it
cancels pending extraction for this group and keeps existing decisions. Resuming
applies to new turns and respects each Bot's and owner's memory preferences.
For a group owner's ordinary chat message without mentions, the first Bot in
the saved routing decision can learn a standing agreement if the owner owns
that Bot and it has learning enabled. Explicit mentions take precedence. A
quiet turn, a later speaker or a different member cannot record a group
decision from that message. No previous messages are backfilled.
Without group capture, a learning edit returns 503 and any accompanying rename
is ignored. Invalid edits return 400 and unauthorized requests return 404.

## Group decisions

Group chat and a room-aware memory store must both be enabled. Only a current
human group owner with the groups scope may list and revoke adopted decisions.
Revocation requires the positive version from the list. A stale version returns
409, an invalid version 400, and an unavailable room or record 404.
The creation source carries `ownership: "group"` and the room ID. The Bot ID
is the original recorder. Its departure or disabling its memory does not revoke
the decision. The owner can still see the record through the original Bot with
both scopes. Prior grants and notes from other members retain their original
publisher lifetime. Confirmed proposals also record the source message IDs.
No existing notes are automatically promoted.

## Temporary Bot memories

Only the owner can create a temporary private note. Send `text` (up to 1,000
characters) and a future `expiresAt` in UTC (`YYYY-MM-DDTHH:mm:ss.sssZ`).
Success returns the note with HTTP 201. An invalid deadline or an attempt to
set it through ordinary creation or editing returns `400 invalid_memory`.
Edits preserve the deadline. An unsupported provider returns
`501 memory_expiry_unavailable`. Older servers may return 404. Never fall
back to permanent creation.

At the deadline the note leaves recall, search, lists and exports. A pending
export may return 409. Earlier messages, revision metadata and backup copies
can remain. Keep the ID to delete the stored note explicitly after expiry.

## Scoped facts

Adding a note with a group ID requires the owner's Bot and group scopes and
membership of both the owner and Bot. List and export include all audiences.
A group note is shared only in that group. A global shared note remains global.
Do not attach a private source run to a group note. An unsupported adapter returns
501. Expiring notes use their separate route and cannot carry group or fact fields.

An optional `fact` contains a stable `key`, `state` (planned, current or ended)
and `effectiveAt` in UTC with milliseconds. Keys are normalized and unique per
Bot and group scope among live notes. Duplicates return 409. Only current facts
participate in normal retrieval. A plan requires an explicit update to take effect.
PATCH requires `expectedVersion` for facts and the same key on a new fact revision.
Changing the text requires restating the fact. Current and ended revisions cannot
be future-dated or backdated before a prior non-planned revision. History retains
state transitions and provenance without storing superseded text.

## Bot memory export

The Bot owner needs the `bots` scope. Omit `cursor` on the first request.
The SQLite adapter returns up to 200 current notes in `notes` and an opaque
`next` cursor. URL-encode that cursor for the next request. Stop at `null`.
Each note includes settings, version, and creation and update sources. Deleted
notes and earlier versions are excluded. Use `memoryHistory` for revisions.

A malformed cursor returns `400 invalid_memory_cursor`. A change to the same
Bot's notes during pagination returns `409 memory_export_changed`. Discard the
partial export and restart. A memory provider without pagination returns
`501 memory_export_unavailable`. The existing list endpoint keeps its default
limit of 500 notes with SQLite.

### Scoped group memory

Set `HYPERBOT_SCOPED_GROUP_MEMORY=1` on the server to enable this policy.
Chat advertises `scoped-group-memory` in the feature list. Leaving the variable
unset preserves explicit group capture and the existing all-groups sharing option.

- `client.memoryCapture(botId)` and `client.setMemoryCapture(botId, enabled)`
  also return `groupEnabled` in scoped mode. The existing `enabled` field
  reports private learning. A Bot can have private learning off and group
  learning on. Setting capture to false excludes this Bot from both. Setting
  it to true opts into both, subject to owner settings and memory use.
- Eligible native Bots learn group decisions by default. State a standing
  agreement in a group you own. Mention your own Bot first to choose the
  recorder, or let group routing select it as described under Group settings.
  Extraction runs after a successful turn. The host checks membership and
  authorization again before writing. It skips replies, attachments,
  steered turns and retrospective imports. If the owner adopts an earlier
  proposal, Agent Core may review up to four previous human messages from
  the past fifteen minutes in this group. A learning pause or explicit Bot
  exclusion still wins. Private, hosted and local harness defaults stay unchanged.
- Private notes stay with their owner and Bot. Group notes and decisions
  stay in the originating group. To share, call
  `client.addMemory(botId, text, { groupId })` as a member with the Bot in
  that group. The server rejects unscoped shared writes and mixed imports
  containing them with `400 invalid_memory`. A former member loses access to
  the group's notes, including their history and export.
- Existing unscoped shared notes remain manageable but inactive. No rows
  are rewritten. Disabling the policy restores their previous visibility.
  Review those notes before switching back.

### Owner memory

Human owners with the Bots scope can read `GET /v1/me/memory` with
`client.ownerMemory()` and patch it with `client.updateOwnerMemory({ capture: true, preference: "Use metric units" })`.
Each field is optional in PATCH. A null capture setting on read preserves legacy
per-Bot opt-in. False pauses capture and cancels pending jobs. Enabling
capture applies to new messages. A turn sent before opt-in or during a
pause cannot become eligible by finishing later. Pausing an owner or Bot
also excludes unfinished turns from before the pause. Resuming group
learning starts a new window for proposals that a later message can adopt.

True applies to
private built-in Bots and retains individual exclusions. Local harnesses require per-Bot opt-in. Capture never promotes a note
into owner memory. Only the manually saved preference (up to 1,000 characters)
crosses Bots. Clear it with an empty string. Shared Bots, group members,
other applications, automation and hosted executions cannot retrieve this
preference. Existing Bot notes and revisions remain separate.

An optional `preferenceBotIds` array restricts the preference to selected
owned private Bots. Omission retains the current list, `[]` disables sharing
and `null` resets the audience to all eligible Bots. A duplicate, unknown or
foreign ID, or more than 100 IDs, returns `invalid_owner_memory`.

New built-in Chat Bots use `personalCapture: true` when the owner leaves learning
checked. Omit the field for SDK inheritance or pass false to opt out. Owner
opt-out always wins. The choice participates in creation idempotency.

`PUT /v1/bots/:id/memory-use` accepts `{"enabled":false}` from the human
owner to pause Bot access to saved notes and past sessions. GET returns the
current switch. In the personal specialist profile an owner can also request
`pause_memory_use` in a private chat. Only the matching human approval
can pause the current Bot. Automated review cannot authorize it. The tool
returns the stored setting, never enables access and never deletes notes.
If previously loaded memory is no longer authorized the old context cannot
resume. Read the setting again from the owner API in that case.
Direct owner management remains available. See the
[SDK guide](sdk-guide.md#private-bot-preferences) and
[memory evaluation](memory-evaluation.md).

### Private time zone

Use `client.botTimeZone(botId)` or `GET /v1/bots/:id/time-zone` to read the
owner's setting in this application. The response is `{ "timeZone": null }`
until set. Use `client.setBotTimeZone(botId, "Asia/Shanghai")` or PUT
`{ "timeZone": "Asia/Shanghai" }` to save a named IANA zone. Numeric offsets
are rejected with `400 invalid_time_zone`. Pass null to the SDK or use DELETE
to clear it. Non-owners receive `404 bot_not_found`. The read-only
`get_local_time` tool returns the current UTC instant and local wall clock
only in authorized private owner chats and schedules. UTC remains available
through `get_utc_time` without a saved zone.

### Standing permissions

`GET /v1/permissions` or `client.permissions()` lists a human caller’s owned Bots with the `bots` scope.
The `permissions` feature advertises this read-only snapshot. Tool approval describes the default
interaction. Providers still enforce current authorizations and review policy at dispatch.
Location is a Boolean for the calling application. Connected accounts are user-owned and
require the `connections` scope. Only active explicit grants visible to this principal appear.
The response excludes coordinates, account credentials, tool schemas and fixed argument values.
Optional `rules` list mounted MCP capabilities, hook restrictions and approval review policies for
the application and Bot. Group rules require current membership. A review rule can apply only
to matching arguments in an eligible run. A read-only hint alone never authorizes a call.

### Saved location

Location is off by default. A human Bot owner with the Bots scope can use
`GET /v1/bots/:id/location` or `client.botLocation(id)` to read the setting.
Use PUT or `client.setBotLocation(id, { source: "manual", place: "Lisbon" })`
to grant that Bot access. Browser fixes include latitude, longitude and
nonnegative accuracyMeters. The server records precision and updatedAt.
DELETE or `client.setBotLocation(id, null)` removes the grant. Grants are
isolated by owner, application and Bot. Only private chats and owner schedules
can request the saved value via `get_user_location`. The client never refreshes
it in the background. Deletion does not erase previously delivered tool results.

## Import Bot notes

The Bot owner can submit `{ "notes": [{ "text": "Prefer trains", "tags": ["travel"], "visibility": "private", "pinned": false }] }`
to `POST /v1/bots/:id/memories/import`. Send 1–100 notes, each with 1–1,000 characters
and optional tags, visibility and pinning. Invalid items reject the whole batch with
`400 invalid_memory`. Other callers receive `404 bot_not_found`. A disabled memory
feature returns `503 capability_unavailable`. Providers without batch import return `501 memory_import_unavailable`.

The result contains `imported` notes and zero-based `duplicates` indices. The first
matching note wins after NFKC normalization, lowercasing and whitespace folding.
All active Bot notes count, including earlier entries in the same transaction.
Each new note starts its own manual revision history. The SDK also accepts ordinary
notes from `exportMemories` and transfers only their portable fields. Group-scoped,
expiring and structured facts cannot be imported as permanent unscoped notes.

## Desktop root certificates

For direct Docker deployments, set `HYPERBOT_DESKTOP_TRUST_DIR` to an absolute, private
directory shared with the daemon. A direct human owner can then use
`PUT /v1/bots/:id/computer/trust` with `{ "pem": "..." }` or `client.setComputerTrust(botId, pem)`.
Supply a single current self-signed CA certificate or explicit `null` to remove it.
Invalid certificates return 400 and leave the prior CA intact. Application credentials
and backends without this capability cannot change trust. Updates take effect on the
next wake after sleep. The CA file persists across API restarts.

## Optional host credential administration

With the administration plugin installed, a direct human owner can use the following endpoints over a trusted connection. Application credentials receive `403 owner_required`. Without the plugin the routes are absent. Do not send values through prompts, client logs or query strings.

- `POST /v1/vault/entries` (`createVaultEntry`) accepts a `VaultInput` and returns only an ID and revision. Use the exact HTTPS origin and an owned Bot. A null Bot is an explicit host mount for MCP authorization.
- `GET /v1/vault/entries` (`listVaultEntries`) returns metadata. There is no secret read endpoint.
- `POST /v1/vault/entries/:id/rotate` (`rotateVaultEntry`) takes the revision and replacement value. `POST /v1/vault/entries/:id/bind` (`bindVaultEntry`) takes the revision and new Bot ID. Both return the new revision.
- `DELETE /v1/vault/entries/:id` (`deleteVaultEntry`) requires the current revision in `X-Vault-Revision`. An unavailable or stale revision returns `409 credential_unavailable`. Read metadata again before deciding whether to update.

### Queue-only steering

When capabilities include `queue-only-steering`, `POST /v1/runs/{id}/steering` accepts an optional boolean `onlyIfQueued` alongside `text` and `expectedAttempt`. In the SDK use `steerRun(id, text, key, attempt, { onlyIfQueued: true })`. The owner check, steering policy and attempt limit still apply. The service admits a new queue-only instruction only while the attempt is queued. A lost pickup race returns HTTP 409 with `steering_unavailable`. Replaying an accepted key with the same text and attempt returns the original receipt even after pickup. Read `runSteering` for actual consumption. Omitting the flag preserves active-run steering.

### Private specialists

After an amendment attempt, the same turn cannot dispatch a replacement task. An expired handle can leave the edit unconfirmed. A subsequent private send in that turn returns `amendment_unconfirmed` if no change was recorded. Ask the owner before starting a replacement in a later turn.

When personal specialists are enabled, a new owner message can run while an earlier turn waits for a private reply. Worker conversations remain ordered. For an explicitly independent assignment, the sender can specify `independent: true` with `bot_id: "new"`, a role and a fresh project. Alternatively, with `independent: true` the ID of a managed specialist selects a role template for a separate Bot. Only its visible name, description and capabilities carry over. The fresh Bot starts with default instructions, no inherited grants or history, and the usual ownership and creation limits. An unmanaged Bot cannot be used as a template. Following up with the recipient ID, original project and `independent: false` reopens the same session. When directly addressing a managed recipient that already has projects in this chat, choose `independent` explicitly even for the same project. Use `false` for the same recipient and `true` for another Bot. When both choices are available, omission returns `recipient_choice_required` with `dispatched: false`, allowing a corrected call. Each turn accepts one private send. If a personal tool batch includes several valid private sends, the host rejects them before dispatch with `conflicting_private_sends`. Choose one recipient in a corrected call. Use `read_bot_reply` to retrieve earlier results. A missing role for a new recipient or an unexpected role for an existing recipient returns `role_required` or `unexpected_role` with `dispatched: false` before any assignment is created.

During an active personal assignment, an automatically managed recipient can borrow selected read tools from its own coordinator. The original tool contract, binding, live grant and run policy must still match. Only local providers that explicitly declare a safe `privateAssignmentRead` can participate. Built-in examples include UTC time, web search and public page reading when enabled. The recipient gains no persistent permissions. Ordinary peers, group work, downloads, interactive questions and file publication do not inherit authority. The coordinator handles those actions and passes selected artifacts explicitly.

A duplicate private send to the same active recipient and project returns `project_active` with a scoped receipt when steering is available. It creates no queued follow-up. Different projects remain independent. For the turn that submitted an amendment, a successful lookup of the affected child returns `next: "await_original_delivery"` without the unverified reply. This applies to project reads and attempt handles.

The original waiting sender receives `received_amendments` in its successful private tool result when the child acknowledged same-chat updates on that attempt. These are evidence of receipt only, never permission grants or proof of fulfillment. The same one-time delivery includes the delegated text in `original_assignment` and `verification: "required"`. The original sender also receives `owner_updates` in the same order as `amendment_outcomes`. Check the owner's wording against the forwarded instructions and independently verify the revised answer. Preserve unaffected inputs. If the encoded owner updates exceed 8 KiB, the response sets `owner_updates_omitted: true` and `next: "report_unconfirmed"`. Flag the result as unverified. No calculation tool is guaranteed. The original delivery also lists ordered `amendment_outcomes` with text and receipt status. If any change was `not_received` or `unconfirmed`, `next` becomes `report_unconfirmed`. A successful reply may still reflect earlier inputs. Disclose the missing confirmation and label any independent correction. Later reads omit the assignment and the update list.

During an active private assignment, a later owner turn in the original chat can use `amend_bot_task` with the offered receipt and an instruction. Each active target includes a data-only excerpt of up to 120 characters from the delegated message so the sender can recognize an unfinished assignment before it enters chat history. The receipt includes the original execution attempt. Hyperbot checks the parent, child, caller and steering grant in the writer transaction. A pending receipt includes `next: "acknowledge_submission"`. It confirms submission only. The worker offers no further tools on that editing turn. The original sender retains its verification tools and delivers the result. A stale, closed or denied target cannot start a replacement. Waiting for the original reply remains the way to observe completion.

A later read of a draft with an unconfirmed change retains `next: "report_unconfirmed"`. It does not expose the original owner's update messages. When the amendment returns a pending receipt, Agent Core finishes the editing turn with “Change submitted.” This confirms submission only, even when the client displays this turn below the final answer. For a failed or expired amendment, the editing turn instead reports “Change submission could not be confirmed.”

With the personal profile, set `HYPERBOT_PRIVATE_SPECIALISTS=1` to allow a directly addressed personal Bot to consult an owned Bot without a group. The default is off. Disabling bot-handoff blocks messaging and disabling bot-creation blocks new roles. A human chat may request one consultation per turn using `send_bot_message`. Select an existing recipient or supply `bot_id="new"` and a task-defined role. Matching managed roles are reused across projects, with at most 32 active managed peers per coordinator. Creation grants no tool permissions or memory capture. Child runs cannot recursively dispatch. Sender chat, recipient and project isolate context. The sender waits for the receipt and reply before answering. A visible private child run links to its visible personal parent via `parentRunId`.

In the private specialist profile, the owner can ask the assistant about automatic memory review. The read-only `memory_capture_status` tool distinguishes review after a successful turn, a turn excluded from review, and disabled capture. It also indicates whether earlier review work for that Bot is outstanding. Review does not guarantee storage. Use current saved notes to verify the resulting value. This status exposes no messages and is unavailable to peer executions.

### Private About updates

Set `HYPERBOT_AUTO_ABOUT=1` on an application server with the standard
memory runner and metered Agent Core Worker. This selects the five-minute
idle capture runner. A custom retention runner takes precedence. Minimal
installations do not run this helper. Existing Bots keep their settings.
New Bots with blank instructions and personal capture enabled start with
chat updates enabled. The helper processes eligible turns incrementally
and does not backfill old conversations.

The owner can inspect `learnedAbout` separately from manual `instructions`.
Only eligible owner text goes to the helper, along with the Bot name, base
instructions and previous supplement. The supplement follows the trust
section in private model requests. Sharing or group membership prevents
synthesis and use. Manual edits replace the base and clear the supplement.
Private profile revisions persist independently of individual memory notes.

Use `client.aboutHistory(botId)` or `GET /v1/bots/:id/about-history` for the
latest 50 revisions. Pass `autoAbout` or `restoreAboutVersion` together with
`expectedVersion` to `client.updateBot` or `PATCH /v1/bots/:id`. Restoring
creates a new version without reverting the model or name. On HTTP 409
reload the Bot before editing again. Pausing chat updates keeps the saved
supplement for inspection and excludes it from new prompts.
