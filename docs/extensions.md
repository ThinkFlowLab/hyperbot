# Server extensions

Build against `@hyperbot/core` and `@hyperbot/runtime`. A default export implements `ServerExtensionV1` with `apiVersion: 1`, a stable `id`, a `version`, and a `plugins` array. List the module in a JSON profile and launch with `HYPERBOT_PROFILE=./profile.json pnpm start`.

Load only modules supplied by the deployment operator. They execute inside the server process. Each singleton port has one owner. Multiple custom tool providers can coexist when their tool names are distinct.

Release candidates publish `typescript-server-extensions` with server-side package tarballs and `typescript-sdk` with the SDK and shared contracts. Use packages from the same candidate and resolve their `@hyperbot/*` dependencies against that set of tarballs. The headless candidate also includes the Python Worker. The [package bundle check](../tests/release/package-bundle.test.mjs) installs the archives outside the workspace and verifies exports, declarations, and supporting files. The [headless release check](../tests/release/headless.test.mjs) compiles and packs a third-party module, installs it in a separate consumer, then loads its installed entry point through the profile.

## Profiles

Set `HYPERBOT_PROFILE` to `personal`, `application`, `minimal`, or a local JSON filename. The shared profile loader defaults to `personal` with private conversations. Select `application` for group chat and shared workspaces. `minimal` provides private chat and direct runs with Agent Core, model selection, context, Bot memory, files, and local tools. It omits Computer execution and connected apps, and disables groups, schedules, and webhooks. Persisted Bot computer IDs and integration records stay in the data directory.

A minimal embedding installs the `@hyperbot/platform` archive and its required dependencies with `--no-optional`. Start the Python Worker separately and select `minimal` when opening the platform. The package check creates a Bot, conversation and memory in that installation, then reopens the same database with `application` from the full archives and continues the conversation.

```json
{
  "base": "application",
  "extensions": ["./plugins/example.mjs"],
  "disableFeatures": ["webhooks"]
}
```

Resolve extension paths relative to the profile file. The same profile can be used by the API, migration command, and backup and restore commands. Disable a feature to omit its known provider services. When the API uses a dedicated desktop socket, configure the local backend on the desktop host's profile and retain the socket adapter in the API profile.

## Tool discovery and memory references

A tool definition may specify `discovery: "deferred"` to expose its schema after the Agent Core `tool_search` selects it. Use `"eager"` for a tool needed on the first turn. Omitting the field or selecting `"auto"` uses the built-in policy for [connector catalogs](#tool-discovery-and-large-results) and Computer Shell. Execution grants, schema checks and approvals apply to all three modes.

Tools that reveal saved Bot notes return `memoryReferences: [{ id, version, text }]` alongside `content`. Include each note shown to the model, with the displayed text from the same authorized revision. The host persists the references with the tool result and rechecks them before continuing. A replacement for `search_bot_memory` may also use the existing JSON `matches` envelope. A tool with custom formatting supplies explicit references, including an empty array for zero matches.

## Replace a plugin

With Bot memory enabled, `bot-memory-search` provides `toolServices.memorySearch`. Replace this scoped tool provider to change the chat search interface, or replace `agentServices.memoryRecall` to change the ranking used by both automatic recall and active search. The bundled provider offers note lookup only if this audience has a live note. A Bot with no notes can still use eligible conversation history. Pausing Bot memory also hides history search and read tools. Storage adapters may implement `iterateMemories(botId, visibility)` to stream candidates.

Core profiles load `agent-core`, `agent-native-services`, `agent-context`, `agent-models`, `bot-memory-recall`, and `bot-memory-capture`. Profiles with the corresponding features enabled also load `bot-computer`, `connector-composio`, `automation-schedule`, and `automation-webhook`. Include a `plugins` array in a `ServerExtensionV1` module to replace one by ID or add a plugin. Declared service dependencies determine startup order. Declare an optional dependency in `optional` and read it using `host.get(service)`. The provider starts first when installed. `onDispose` registers cleanup for shutdown and failed startup. A replacement supplies the same services to existing consumers. Computer and connector plugins provide `platformServices.computerBackend` and `platformServices.connectorTransport`. Increment their plugin version when the provider changes. The service host includes the plugin identity in the durable compatibility binding for these external providers.

```ts
import { agentServices, RollingSummary, type ServerExtensionV1 } from "@hyperbot/core";

export default {
  apiVersion: 1,
  id: "app-agent-profile",
  version: "1",
  plugins: [{
    id: "agent-context",
    version: "1",
    requires: [agentServices.runtime],
    provides: [agentServices.context],
    activate(host) {
      const runtime = host.require(agentServices.runtime);
      host.provide(agentServices.context, new RollingSummary(runtime.compactContext.bind(runtime), "app-history", "1"));
    },
  }],
} satisfies ServerExtensionV1;
```

Declare new services with `pluginService<T>(id)` from `@hyperbot/runtime`. Import capability helpers from the owning `@hyperbot/*` package. See [the development goal](development-goal.md) for the remaining migrations and verification requirements.

### Native execution windows

Profiles that enable conversation history install `nativeWindowPlugin("auto")` by default. The Worker resolves the selected model's capacity through Agent Core's local catalog. Unknown names use the library fallback, which may exceed the capacity of a custom endpoint. Supply a numeric capacity for such routes. Use `nativeWindowPlugin("off")` to skip active-window management and keep pre-run history selection. Hosted requests retain their explicit `context.windowTokens` contract.

`agent-core-reply-pacing` enables adaptive replies for DeepSeek V4 chats. Flash uses low reasoning effort for a short first message by default. An explicit `reasoningEffort: "off"` disables thinking. Pro, an assigned room turn, a prior assistant answer, a continuation, an attachment, a quote or more than 280 trimmed characters use the model’s standard thinking budget in auto mode. A prior answer alone never triggers an extra opening call. History and memory selection are independent of pacing. Attached, quoted, long or delegated requests may show a model-written preview, subject to the room and resume rules. The main model gets admission first. An eligible preview may start after 1.5 seconds, shares the run budget and has a four-second deadline. Output, cancellation or turn completion stops it. Use `replyOptions.progress.opening: false` to suppress it or `replyOptions.progress.mode: "off"` to suppress progress notices as well. A profile can replace the `replyPacing` service from `@hyperbot/agent-core` with `"off"`.

On private routes with 6,144 to 8,192 context tokens, the Worker measures the tool schemas before allocating history. If the schemas take at least half the window and at least five automatic tools are eligible, the Worker makes those tools available through `tool_search`. Eager tools stay visible. Loading an action this way can add a model round. Grants and approval requirements still apply.

```js
import { nativeWindowPlugin } from "@hyperbot/agent-core";

export default {
  apiVersion: 1,
  id: "long-running-bots",
  version: "1",
  plugins: [nativeWindowPlugin(65_536)],
};
```

Agent Core checks the prompt at safe tool boundaries and can archive an old window when the request goes over 80% of capacity. It preserves required context and can stop if that context cannot fit a replacement window. The installed version classifies unknown tool names conservatively, so it can retain their results as evidence. The pre-run history compressor still prepares authorized history for each new run. The candidate window must fit 40% of capacity. Before rollover, a read-only text result longer than 8,192 characters can shrink to a 4,096-character head and 1,024-character tail plus recovery guidance. Windows below 32,768 tokens use smaller previews. The tool receipt remains intact.

For private runs below 6,144 tokens, the Worker can defer five or more automatically advertised tools to leave room for rollover. In this mode, `tool_search` loads the requested tool names or the best keyword match. Use `select:name_a,name_b` to request several specific schemas. This optimization leaves tool grants and approvals unchanged.

Each Worker execution and resume uses its own host tool declarations. Agent Core can archive read results during window rollover. A write result stays protected even if another Bot uses the same tool name for reads. Tools without a host declaration retain their native classification.

### Evidence finalization

Use `nativeFinalizationPlugin` on research profiles to let Agent Core make one tool-free answer call when its execution reaches the iteration limit. Agent Core can summarize the evidence collected so far and say which checks remain incomplete. The policy is stored in the run's native snapshot and applies after a tool continuation. Tool authorization, wall-clock deadlines, and model usage budgets still apply.

`examples/web-research-finalization-plugin.mjs` combines this policy with native webpage reading. Use the ordinary `web-research-plugin.mjs` profile for a paired comparison.

### Access and group providers

Add a plugin in the profile for each service you supply. Use the exported `accessServices` and `groupServices` keys from `@hyperbot/core`. Give each provider its own plugin ID so feature selection can omit it independently.

| Service | Provider responsibility |
| --- | --- |
| `accessServices.identity`, `accessServices.authorization` | Map presented identity to an active registered credential and narrow effective scopes. The host checks revocation, origins, resources, and membership. |
| `groupServices.router`, `groupServices.handoff` | Select eligible Bots and constrain the recipient of a handoff. The host verifies group membership and reuses stored dispatch decisions on repeated delivery. |
| `groupServices.publisher` | Publish through the transaction's group-write callback. Give the publisher a stable ID and version so durable receipts can bind and retry delivery. |

### Automation providers

`automation-schedule` provides `automationServices.schedulePoller`. Its `due(now, signal)` method may query an application scheduler asynchronously and return Hyperbot schedule IDs. Use `automationServices.scheduleCandidates` to query the built-in due IDs. Polls are serialized. Each poll receives an abort signal with a five-second deadline and shutdown cancellation. The host considers at most 100 unique candidates from the first 1,000 entries and validates timing, rule state, ownership, destination, and idempotency when enqueueing.

`automation-webhook` provides `automationServices.webhookIngress`. It can delegate to `automationServices.nativeWebhookIngress` for built-in HMAC and Bearer verification. The host enforces request liveness, current rule and credential checks, payload mapping, and event deduplication. Both providers ship in `@hyperbot/automation` and are replaced through the `plugins` array.

### Transaction-bound state providers

Import `persistenceServices` from `@hyperbot/persistence/ports` to declare dependencies on host storage without loading SQLite. The package root also exports the same service identifiers for existing plugins.

For opt-in review of newly created local write approvals, install `approvalReviewer` from `@hyperbot/execution` in a trusted profile with the SQLite action inbox. The default and minimal profiles do not load it.

```ts
approvalReviewer({
  rules: [
    { tool: "project_test", botId, version: "1", parameters: {}, risk: "low",
      operation: "test", root: "/srv/project", files: ["package.json"] },
    { tool: "erase_project", risk: "critical" },
  ],
  current: () => activeReviewer,
  audit: entry => recordDecision(entry),
});
```

Only register dedicated, bounded local build or test operations with exact parameters, version and binding (include `binding` for bound tools). Do not register general shells. Deployments own the risk classification. Critical rules deny immediately. High risk, ambiguous rules, group requests and automated runs cannot use local plan review. Existing grants and dispatch checks still apply.

Plans default to direct host calls. Set an exact `appId` in a trusted plan to bind it to a single application instead. A private owner can choose manual review or model review and save an exception for an exact registered plan. The fingerprint includes the Bot, tool, parameters, version, binding, risk and evidence targets. Changes require a new grant. Ask first takes priority over Never ask. Never ask skips model evaluation but keeps evidence checks. Removing a Never ask grant resets the Bot to manual review. Other explicit grants remain active. The host checks the policy again inside the settlement transaction. The audit source is `manual`, `auto_review`, `rule:never_ask`, `deny` or `superseded`. Without saved settings, the installed reviewer keeps its original behavior.

Hosts may pass `ownerAutoApprovalApps: [trustedChatAppId]` to `approvalReviewer` to offer a separate, default-off [owner switch](api.md#owner-auto-approval). Omit the option to disable it everywhere. A literal `null` in the array allows direct credentials. Bind only trusted clients, since an application holding an owner's credential can change the setting. The switch can authorize external side effects. Keep the list narrow and record audit entries with source `owner_auto_approval`.

The reviewer rechecks the policy during settlement and leaves existing host rules in control of their tools. Only ordinary write approvals qualify. Clarifications, takeovers, vault login fills, externally managed approvals, service principals, child tasks and automated triggers cannot use this setting. An authorization failure still blocks dispatch. SQLite schema 96 adds a per-owner opt-in table. Back up the database before upgrading.


Return the same model object with a stable `revision` until it changes. Its `evaluate(input, signal)` receives operation, risk and anonymous file sizes and line counts. An `allow` settles one pending action. A `deny` or `critical` response refuses it. Everything else remains manual. Linux descriptor checks require `/proc/self/fd`. Up to three files of 32 KiB each are read twice under a 30-second deadline. Store audit events by action ID. A late verdict after a human decision is recorded as `superseded`.

`@hyperbot/persistence` exports `stateServices.conversation`, `stateServices.approvals`, and `stateServices.agentSession`. The default plugins are `sqlite-conversations`, `sqlite-approvals`, and `sqlite-agent-sessions`. A replacement provides a synchronous factory that receives the host’s opened SQLite connection after migrations. Reuse `sqliteStateFactories` to delegate to the standard implementation. Keep writes, receipts, and event cursors on the supplied connection so they commit with the host transaction.

## Semantic memory

Register `semanticMemoryPlugin(search)` from `@hyperbot/memory-semantic` in a profile extension. The search callback accepts `{ botId, visibility, query, signal }` and returns ranked `{ id, version }` references. Scope the index by Bot and honor `visibility: "shared"`. The runtime verifies each reference against current storage and ignores foreign, deleted and obsolete rows. A failed search or a 1.5-second deadline leaves lexical recall available.

```js
import { cosineSearch, semanticMemoryPlugin } from "@hyperbot/memory-semantic";

export function memoryPlugin(embed, visibleVectors) {
  return semanticMemoryPlugin(cosineSearch(embed, visibleVectors, 0.75));
}
```

Supply an async `embed(text, signal)` and a synchronous `visibleVectors(scope)` returning an iterable of `{ id, version, vector }`. Use the same embedding model for queries and indexed notes. The operator owns vector generation, refresh and deletion. The default profile starts without an embedding service.

## Native Agent Core Skills

Add `nativeSkillsPlugin` from `@hyperbot/skills` to a profile extension. Supply a local Markdown file with YAML `name` and `description`, plus explicit grants for each Bot and operator. Declare `@hyperbot/skills` as a dependency of your extension package.

```js
import { nativeSkillsPlugin } from "@hyperbot/skills";

export default {
  apiVersion: 1,
  id: "status-skill",
  version: "1",
  plugins: [
    nativeSkillsPlugin([{
      name: "status-report",
      file: new URL("./skills/status-report/SKILL.md", import.meta.url),
      grants: [{ botId: "REPLACE_WITH_BOT_ID", userId: "local-owner" }],
    }]),
  ],
};
```

```markdown
---
name: status-report
description: Organize a status report for the operator.
---
Start with the current status. Then list blockers and the next action.
```

The tool descriptions guide the model to search for or read a Skill only
when a user asks to perform its workflow or invokes `/name`. For example,
asking what a GitHub project does should skip an issue-filing Skill.
Asking to file an issue can use it. The catalog still enforces grants.

The shared catalog reads authorized metadata first. A small catalog lists names and descriptions in `read_skill`. Above 2,048 characters the model gets `search_skills`. The host shortlists up to 1,024 summaries and Agent Core BM25 and Symphony select up to five. Only the selected document goes to `SkillUseRail` and `SkillTool`. The optional PPTX plugin contributes `make-presentation` to this catalog and keeps `generate_pptx` for file creation. For a single editable title and body, set `title` and `subtitle` and pass `slides: []`. The subtitle must contain text in this case. Each entry in `slides` adds a page after the first.

By default, use a UTF-8 `SKILL.md` of at most 7,168 bytes with single-line `name` and `description` fields in its YAML frontmatter. The catalog reads through the closing delimiter within the document byte limit and applies the description and discovery budgets above. To require an explicit user command, set `disable-model-invocation: true` in the header or `userOnly: true` on the entry. A message beginning with `/status-report` makes that Skill eligible for the turn. Grant checks still apply.

A Skill can declare up to 12 attached resources under `references/`, `assets/`, or `scripts/`. Each defaults to a maximum of 4,096 bytes. The base `read_skill` response lists the paths, and `read_skill` with a `path` loads one resource at a time.

For a trusted source that needs larger instructions, set `readLimits` on its `SkillDocument`, for example `readLimits: { documentBytes: 49_152, resourceBytes: 16_384 }`. These are byte limits, including UTF-8 encoding. Neither the model nor a `read_skill` argument can change them. The hard maxima are 49,152 bytes per document, 16,384 per resource, and 65,536 across the document and all declared resources. Grants, explicit invocation rules, path restrictions and revision rechecks remain in effect. `skillReadCapabilities` exports the supported version and bounds so embedded hosts can retain legacy splitting when running against an older package. Use matching server and Worker builds when enabling this option.

File admission and model context are separate budgets. Expanded files are still delivered through the ordinary run-scoped tool-result paging rail and the PersistentAgent context window/compaction policy. They do not reserve context or guarantee that many large Skills fit together. The default inline limit is 48,000 characters for all tools. Longer results use pages of up to 3,000 characters. Hosts can set `toolResultLimits.inlineLimit` from 1,024 to 128,000 characters. With `inlineLimit: 24_576, pageSize: 12_000`, an 18,000-character result is inline and a 26,000-character result takes three pages. Host-executed tools that already bound their own payloads can also specify `hostInlineLimit` (1,024–128,000 characters) so they stay inline up to that limit while native Hyperbot tools keep `inlineLimit`. Native `read_skill` results can likewise specify `skillInlineLimit` (1,024–128,000 characters) to decouple Skill delivery from other native tools such as `fetch_webpage`; continuation pages still fit within `inlineLimit`. Read all required instructions before acting and load optional references only when needed. Do not remove the context-window budget or silently truncate required instructions to accommodate a long Skill.

For long tool results, `pageSize` sets the maximum text length. The complete
JSON page must also fit `inlineLimit`, including the result ID, offsets and
escaped characters. Pages may be shorter to fit that limit or preserve a
Unicode character. Keep the original `result_id` and pass each returned
`next_offset` to `read_tool_result` until the offset is null. Offsets count
UTF-16 code units. The server checks access against the current run.

For long `local_bash` commands and `local_apply_patch` verification, the first
page also includes `stdout_tail` and `stderr_tail`. These excerpts help identify
the last diagnostic without running the command again. They do not affect
page offsets. When the local capture or stored receipt reaches its limit,
the affected stream keeps its beginning and end with an omission marker.
Check `truncation.stdout` and `truncation.stderr` before assuming the log is
complete. Paging can recover only the retained text.

To locate a passage without another provider call, pass a literal phrase
to `read_tool_result`, for example
`{ "result_id": "<returned ID>", "offset": 0, "find": "Batch [7]" }`.
Search is case insensitive and accepts 1 to 80 characters, including
at least one non-whitespace character. Start at zero to include matches
across a page boundary. The returned page includes up to 64 preceding
UTF-16 units of context, adjusted at a surrogate pair. Pass its
`next_offset` without `find` to continue reading, or with `find` to search
the remaining text. A `not_found` status covers only the stored text from
that offset. The original source may contain more. The same run, attempt,
completion and size checks apply to both modes.

For a directory of bundles, register this plugin in the same extension. Each direct subdirectory must match its Skill name.

```js
import { filesystemSkillsPlugin } from "@hyperbot/skills-filesystem";

const localSkills = filesystemSkillsPlugin([{
  directory: "/srv/hyperbot/approved-skills",
  grants: [{ botId: "REPLACE_WITH_BOT_ID", userId: "local-owner" }],
}]);
```

The first authorized entry wins for duplicate names. A matching `denied` grant excludes the name. The catalog skips malformed headers and symbolic links. Keep roots under operator control. Metadata and resource revisions refresh when offers are rebuilt. A changed catalog invalidates an earlier read binding, so start a fresh task if the bundle changed during a pause.

Add optional `resources` to a Skill entry in the profile. Each entry maps a path inside the Skill to an explicit local file.

```js
resources: [{ path: "references/template.md", file: new URL("./template.md", import.meta.url) }],
```

The main Skill response lists its attached paths. The Bot can call `read_skill` again with the same `name` and one of those `path` values to retrieve the selected text. Each Skill can have up to eight UTF-8 resources of 4,096 bytes each under `references/`, `assets/`, or `scripts/`. Resources have the same grants as their Skill. Changes to resource content update the tool's durable binding for new runs.

A grant matches its Bot and user exactly. Omitted `applicationId`, `groupId`, and `automationSource` restrict the grant to direct, operator-initiated runs. Supply those fields explicitly to grant access to a shared context. This provider exposes the staged Markdown and uses the existing run tool approval flow for any separate action.

## Restricted run hooks

Install `@hyperbot/hooks` in your extension package and add `nativeRunHooksPlugin` to the profile.

```js
import { nativeRunHooksPlugin } from "@hyperbot/hooks";

export default {
  apiVersion: 1,
  id: "review-hooks",
  version: "1",
  plugins: [nativeRunHooksPlugin([{
    botId: "REPLACE_WITH_BOT_ID",
    userId: "local-owner",
    guidance: ["For a review request, report findings and cite the file names."],
    deniedTools: ["save_text_artifact"],
  }])],
};
```

A rule matches the Bot, user, application, group, and automation source. Omitted `applicationId`, `groupId`, and `automationSource` match direct, operator-initiated runs. Matching rules can contribute up to eight guidance strings of 600 characters each and up to 32 denied tool names per run.

Agent Core applies guidance in `before_model_call` and rejects matching calls in `before_tool_call`. Hyperbot also checks the restrictions before host-side tool dispatch. Persistent runs bind the active hook revision to their checkpoint. Startup interrupts a paused run with `run_hooks_changed` if its selected policy has changed.

A downstream plugin can contribute a synchronous selector to `runHookServices.policies`. It receives only the run scope and should return the same declarative guidance or tool names for the same scope until the policy changes. The Worker receives data over its private protocol. Policy rules grant no tool access and approvals still follow the host flow.

## Model usage and caps

Agent Core records a receipt for each admitted model call and reports tokens when the provider supplies them. Receipts include Agent execution, native context compaction and Bot memory extraction. Receipts store model and call metadata along with token counts. Chat shows current-month usage. Apps use `usage({ from, to, botId, groupBy })` for the submitting user and application scope and `runUsage(runId, attempt)` for a task in that scope. Dates are inclusive UTC days based on model-call admission. Groups include `bot`, `model`, `purpose` and `day`. Older runs retain existing token data in their run reports. Date-range totals use calls with a timestamp, which are recorded after the migration.

Add `modelCapsPlugin` in a profile extension to set server, Bot and model limits. Daily, weekly and monthly model limits pool calls across Bots using that model ID, including private specialists. All matching limits apply. An attempt limit counts calls in that run attempt. Custom plugins provide `usageServices.policy` and select limits from the authorized model call scope.

```ts
import { modelCapsPlugin } from "@hyperbot/usage";

export default {
  apiVersion: 1, id: "my-caps", version: "1",
  plugins: [modelCapsPlugin({
    server: [{ period: "month", tokens: 1_000_000 }],
    users: { "your-user-id": [{ period: "day", calls: 100 }, { period: "month", tokens: 500_000 }] },
    models: { "worker-small": [{ period: "day", calls: 300 }] },
    bots: { "your-bot-id": [{ period: "attempt", calls: 8 }, { period: "day", calls: 100, automatedOnly: true }] },
  })],
};
```

Use `users` to limit a run owner's model calls across Bots and application
credentials. The server takes the owner ID from the stored run. Daily and
monthly limits reset at UTC boundaries. Weekly limits (`period: "week"`)
reset on Monday at 00:00 UTC, including weeks across a year boundary. An attempt limit applies only to
the current run attempt. User limits apply alongside server, Bot and model
limits. Usage reports remain scoped to the requesting application.

Policies may implement `describe({ userId, appId, botId })` to publish
calendar limits without admitting a model call. Use the supplied owner
and application scope. A Bot ID is supplied only for an owner querying
that Bot with Bot access. Include `modelId` for model limits. An
`automatedOnly` limit restricts when the host enforces the cap. As with
admission, its counter includes all matching calls in the window.
See [current model limits](api.md#current-model-limits) for visibility.

To share a budget across a coordinator and its private specialists, use
`modelCapsPlugin({ server: [{ period: "task", calls: 24 }] })`. Each root
attempt gets 24 calls in total, including calls from spawned and forked
specialists. A specialist retry still spends its parent attempt's budget.
A new root attempt, a group handoff or a separate task has its own allowance.

Use the same period under `bots` or `users` to select which tasks receive
the cap. Under `models`, only calls to the selected model count toward its
task cap. Combine task and attempt limits to bound both the whole task and
each participant. Use `runUsage(runId, attempt)` on the root to inspect
the receipts by run and model.

Call caps reserve a slot before dispatch, including parallel requests and calls whose usage is unknown. Token caps stop subsequent admissions once reported totals reach the cap. Requests already admitted may finish and report more tokens. The policy can target automation and background memory extraction with `automatedOnly`. The built-in safety cap still applies to each native execution. Profiles can apply different caps to server and Bot scopes, inspired by OpenMausBot's usage controls. [OpenMausBot usage documentation](https://github.com/milind-soni/OpenMausBot/blob/main/docs/self-hosting.md#usage-and-costs)

An extension wrapping the default context compressor or memory extractor should forward the optional model budget grant to the installed Agent Core provider. This keeps helper calls inside the same admission and reporting boundary.

## In-flight instructions

Standard profiles enable Agent Core steering for human-owned conversations and direct tasks. Disable `run-steering` in a profile or replace its policy with `nativeSteeringPlugin` from `@hyperbot/steering`. Each explicit grant identifies a Bot and human task owner. Set `applicationId`, `groupId` or `automationSource` to grant the corresponding scope. Omitted values select the local application, a private run and a chat or direct task. A custom plugin can provide `steeringServices.policy` with an ID, version and a `permits(scope)` function. Use a new version when changing a policy's behavior.

```ts
import { nativeSteeringPlugin } from "@hyperbot/steering";

export default {
  apiVersion: 1, id: "my-steering", version: "1",
  plugins: [nativeSteeringPlugin([{ botId: "your-bot-id", userId: "local-owner" }])],
};
```

Use `client.controlConversation` to request status or cancellation without a model call. The optional SDK command parser is a client convenience. Chat sends plain follow-ups to the current eligible run by default and keeps the message in the conversation. Applications can set `steerIfActive: true` on a message dispatch to use this behavior. The dispatch returns a `steering` receipt and no new run when it attaches to an existing run. Explicit handoffs, multi-Bot mentions, attachments and quoted messages start their own turns. Applications can also check `runSummary(id).canSteer`, submit via `steerRun(runId, text, idempotencyKey, expectedAttempt)`, and read `runSteering(runId, attempt)`. Each attempt accepts up to eight text instructions of 2,000 characters each.

The host stores accepted instructions in order and wakes the Worker after each commit. When a reply is streaming or waiting for its first token, the Worker closes the provider stream and discards the unfinished draft and tool arguments. Agent Core processes the updates on the same attempt, using the remaining model and iteration budgets. A provider may still bill for an interrupted call. The final answer pass after the iteration limit has no further iteration for steering.

Steering leaves tools already in progress running. An instruction queued while a task waits for an answer or approval is delivered when that task resumes. The existing question or approval keeps its own answer and permission controls. An update can supersede a newly proposed tool call before dispatch. Agent Core retains authorized steering messages as prompt attachments through window rollover, so a correction stays visible when the run resumes. Instructions apply to their original attempt through restarts and are visible through receipts to the submitting scope. Receipts distinguish queued, confirmed, undelivered and unconfirmed delivery. An unconfirmed receipt means the instruction reached model-call preparation and the host has no confirmation. Retry the original submission with its original key to check its status. The capability and delivery outcomes follow the pattern described by OpenMausBot. [OpenMausBot steering contract](https://github.com/milind-soni/OpenMausBot/blob/main/server/contracts.ts)

## Web search

For a source checkout, `pnpm full` loads [`examples/full-local.profile.json`](../examples/full-local.profile.json) and enables web research tools on the launcher Bot. To load search alone, use the profile below.

Load both plugins to offer `web_search` in a profile. From a source checkout, start the API with `HYPERBOT_PROFILE=examples/web-search.profile.json` after building the workspace. In an installed application, add the plugins to your own extension module.

```ts
import { dshDeepSeekSearchPlugin, webSearchToolPlugin } from "@hyperbot/web-search";

export default {
  apiVersion: 1, id: "web-search", version: "1",
  plugins: [
    dshDeepSeekSearchPlugin({ apiKey: () => process.env.DEEPSEEK_API_KEY }),
    webSearchToolPlugin({ dshOutput: true }),
  ],
};
```

If the provider reports that search is unavailable, the Bot tool catalog omits `web_search`.
For example, configure `DEEPSEEK_API_KEY` before starting the example above.
A configured native page reader can still offer `fetch_webpage` independently.
The catalog checks provider availability on each read and preserves existing Bot grants.

Grant each Bot access with `client.setBotTool(botId, "web_search", true)`. Jiuwen Agent Core executes the published DSH tool from `@deepseek-ai/dsh-tool-web`. DSH validates and merges up to ten queries, returns up to ten sources and renders the result for the model. The research profile uses DSH's official DeepSeek search provider, which makes an auxiliary Messages model request per distinct query. These requests incur additional model usage. A credential resolver supplies the current key. An optional `baseURL` can select a trusted compatible Messages gateway.

The existing `deepSeekSearchPlugin` selects the direct Search API backend. Both providers use the same DSH tool. Set `dshOutput: true` for the upstream text presentation. Integrations consuming Hyperbot's structured result can keep the default JSON presentation.

When the query budget skips part of a batch, both output modes return JSON.
`research.admittedQueries` includes `reusedQueries` served from the cache.
`omittedQueries` counts skipped lookups. The DSH presentation keeps the
rendered sources in `nativeResults`. Use existing evidence to finish the
task. A fully skipped batch returns `retrieval_budget_exhausted`.

If one query fails but others return usable sources, `web_search` keeps those
sources and marks the result as incomplete. In JSON, `status` remains `ok`
and `unavailableQueries` lists the failed positions in the original array,
starting at 1. DSH text shows the same positions before the sources. For
example, `[2]` in a three-query search means the second lookup failed.
Retry that lookup if its evidence matters. The plugin does not automatically
repeat the batch. If a query failed and no sources survived, the result is
`unavailable`. Cancellation, the search deadline and missing credentials
still apply to the entire call.

With the Jiuwen Agent Core runtime and persistence plugin, the same Bot grant offers `download_public_file`. It saves a direct public HTTP(S) download of up to 32 MiB to the task. The worker validates redirects and resolved addresses. For public research and files, the Bot uses the web tools first. Use the Bot computer for tasks that need its browser session, browser interactions, or desktop apps.

To use a different backend, supply a plugin that provides `webSearchService`. Keep the same `webSearchToolPlugin()` and Bot grants. Provider IDs are stable identifiers of up to 53 characters. [DeepSeek Harness Web Access](https://github.com/deepseek-ai/deepseek-harness/blob/master/docs/subsystems/web.md)

## Task sandbox

When the optional `@hyperbot/sandbox` package, Docker and the local `hyperbot-sandbox:python3.12` image are available, the default profile offers `sandbox_python` and `sandbox_bash` to each Bot. Tasks run in disposable containers without host filesystem access. [Sandbox networking](sandbox.md#docker-sandbox-networking) defaults to Docker bridge mode. Explicit artifact IDs stage files granted to the current task. Applications can replace the sandbox runner with a plugin. To add the local image, run `docker build -t hyperbot-sandbox:python3.12 packages/sandbox/image`. Minimal deployments built with `--no-optional` can run Agent Core and built-in local tools without the sandbox package.

In private conversations, files delivered in the Bot's immediately preceding reply or quoted Bot reply are in scope for the follow-up. Jiuwen Agent Core reads PDFs up to 32 MiB in that path.

With context history enabled, the built-in attachment reader can reopen up to eight distinct earlier files. Quoted and named files take priority over recent ones. The model sees references and can call `read_artifact` to inspect the original on demand. These references do not stage files in the sandbox or on the Bot computer. Attach a file explicitly to use it as a new task input.

- In a private chat, the reader can use earlier personal uploads and delivered Bot outputs from the same user, application, Bot and conversation. Group and automated runs do not inherit private chat files.
- In a group, the reader can use files shared in that group before the current message. Sharing a file later does not give pending tasks access to it. In a regular group with one human, the same Bot owned by that person can also reopen its own delivered files for that owner in the same application. Adding another human removes this access to unshared files.

In an automatic team with one human owner, the owner can name a file that Home created with their approval in a previous successful turn. Once that reply has been delivered, the same Home reader can reopen the named file in that group. The reader checks the owner, application, group, Bot and approval again at read time. This uses the same eight-reference limit and requires context history. These references do not publish files to the group or grant access to teammates.

## Capability packs

An embedded host can use `CapabilityPacks` from `@hyperbot/platform` to
choose already-granted MCP tools and Skill documents per Bot.

```ts
const guide = { kind: "skill", id: "guide" } as const;
const lookup = { kind: "mcp", id: "reports.lookup" } as const;
const packs = new CapabilityPacks([guide, lookup]);
packs.define("research", [guide, lookup]);
packs.attach(bot.id, "research");
const document = packs.select(guide, guideDocument);
const tool = packs.select(lookup, lookupProfile);
```

Pass selected entries to the existing providers, omitting undefined
entries and empty servers. Keep each ID bound to its original capability.
After an edit call `sync` with the full catalog, rebuild the selections and
republish them before dispatch. Static providers require profile reactivation.
Keep explicit deny rules in the host policy independently of pack membership.

## MCP tools and resources

To import Claude Desktop or Cursor `mcpServers` or VS Code `servers`, pass the file contents to `importMcpJson` from `@hyperbot/mcp`. The returned `servers` list starts empty. Show only `entries` metadata in previews. No files are modified, no commands run, and source environment and Authorization values are discarded. Review the original command, arguments, working directory and endpoint before enabling an entry. Use only a dedicated secret map for that server.

```ts
const config = importMcpJson(sourceText);
const local = config.entries.find(entry => entry.name === "bulletin");
if (local && operatorApproved) config.servers.push(local.enable({
  approved: true, command: "/opt/tools/bulletin", env: { API_KEY: secret },
  tools: [{ name: "append", grants: [{ botId, userId }] }],
}));
```

Local commands require an absolute executable and explicit approval. For HTTP or SSE pass a new `authorization` when required. Other headers and URL credentials or query strings are unsupported. Each selected tool starts with write approval. Leave the list empty to keep all servers disabled.

The Worker strips JSON Schema annotations such as `$schema`, `$comment`, `title`
and `examples` from provider-facing tool schemas. Argument constraints and the
original descriptor revision still apply. Streaming previews and saved replies
suppress DSML and tool-call delimiters, including markers split across chunks.

Add `mcpPlugin` from `@hyperbot/mcp` to the profile. Each entry describes an MCP server, its allowed tools and resources, and the Bot and operator grants for each capability.

```js
import { mcpPlugin } from "@hyperbot/mcp";

const grant = [{ botId: "REPLACE_WITH_BOT_ID", userId: "local-owner" }];

export default {
  apiVersion: 1,
  id: "bulletin-mcp",
  version: "1",
  plugins: [mcpPlugin([{
    name: "bulletin",
    url: "https://bulletin.example/mcp",
    tools: [
      { name: "read", effect: "read", grants: grant },
      { name: "append", grants: grant },
    ],
    resources: [{ name: "today", uri: "memo://bulletin/today", grants: grant }],
  }])],
};
```

### Reloading MCP servers

An embedded host can require the `mcpLifecycle` service from `@hyperbot/mcp`.
Its `status(name)` returns only `off`, `connecting`, `ready`, `needs-approval`
or `error`. Call `reconcile(nextProfiles)` with a complete trusted snapshot.
Use `{ refresh: ["bulletin"] }` to retry a failed catalog or refresh a changed
revision. Removing a server drops its tools immediately. An empty update
disconnects all servers. New or modified local processes stay disabled until
the host reviews their command, arguments, working directory and environment
and submits that same snapshot with `{ approveStdio: ["local"] }`.

The optional second argument of `mcpPlugin` limits the initial wait and each
reload to 0–15000 ms (default 1500). Slower catalogs can finish in the
background under the 14-second discovery timeout. Turns use ready tools only.
Malformed local profiles still fail validation before changing any mounts.

Tools appear as `mcp_bulletin_read` and `mcp_bulletin_append`. Set an explicit `exposedName` beginning with `mcp_` if generated names collide. Omitted `applicationId`, `groupId`, and `automationSource` match direct, operator-initiated runs. Assign `effect: "read"` only for tools the operator has verified as read-only. Write approval is the default, independent of MCP server annotations. [MCP tool annotations](https://blog.modelcontextprotocol.io/posts/2026-03-16-tool-annotations/)

Streamable HTTP is the default transport. For a legacy SSE server set `transport: "sse"` and supply its SSE URL. Use HTTPS or literal loopback HTTP. The host mounts a loopback relay per server. The Worker receives a temporary bearer nonce and must share the host’s loopback network. SSE message endpoints must stay on the original origin. Use a host-only `credential` with a non-secret `id` and an asynchronous `resolve(refresh, signal)` returning the complete Authorization header. The relay calls it with `refresh: true` once after a 401. Change the ID when switching accounts so old tool bindings expire. A fixed `authorization` still works without refresh. Never set both. Removing a mount closes the listener and cancels outstanding requests. No credential is exported to a Bot shell. [MCP transport reference](https://modelcontextprotocol.io/specification/2025-11-25/basic/transports)

To use a host vault for a remote HTTPS mount, supply `credential: { id: "account", secretRef: handle }` and pass the trusted vault owner's user ID as the third argument of `mcpPlugin(servers, waitMs, ownerId)`. Grant the handle to the exact HTTPS origin and `mcp.<server-name>` with a null Bot and application. The loopback relay resolves the authorization on every upstream request and refresh. Rotation takes effect on the next request. Providers can emit `onRevoke` to close the listener immediately. The Worker receives only a local address and nonce. Never mix a handle with inline authorization, a resolver or stdio.

For a local process set `transport: "stdio"`, provide an absolute `command`, and optionally set `args`, an absolute `cwd`, and `env`. The executable runs on the Worker host with its process permissions. The transport passes the SDK's standard process environment and any variables named explicitly in the profile. Configure executables you trust.

Set `readOnly: true` on a server to offer only tools explicitly configured with `effect: "read"` that also advertise `readOnlyHint: true`. Missing hints fail closed. Changing a positive hint invalidates the previously selected tool before dispatch. A server hint cannot override a local write classification. Only connect trusted servers because a hint cannot guarantee remote behavior.

The configured resource appears as `mcp_bulletin_resource_today`, a read-only tool bound to that exact catalog URI. A profile can grant just resources, just tools, or both. Hyperbot checks the resource descriptor on every read and delivers up to 4,096 characters of text. Resource identifiers travel in MCP messages to the configured server.

The catalog must be reachable when the profile activates. Hyperbot rechecks the selected schema or resource descriptor and scope before dispatch. Changing connection settings or a tool definition invalidates old approvals. A write with an unknown outcome is recorded for verification, with one outbound submission.

## Example tool

```js
import { toolServices } from "@hyperbot/core";

export default {
  apiVersion: 1,
  id: "release-tools",
  version: "1",
  plugins: [{
    id: "release-channel",
    version: "1",
    contributes: [toolServices.registered],
    activate(host) {
      host.contribute(toolServices.registered, {
        definitions: () => [{
          name: "release_channel",
          version: "1",
          description: "Return the configured release channel.",
          effect: "read",
          parameters: { type: "object", properties: {}, additionalProperties: false },
        }],
        async execute(_name, _parameters, context) {
          context.signal.throwIfAborted();
          return { content: "internal" };
        },
      });
    },
  }],
};
```

Each additional provider declares a contribution to `toolServices.registered` or `toolServices.scoped`. The runtime collects providers with their plugin IDs and versions. Use `provides` and `host.provide` for single-owner services such as `toolServices.local`.

Provide `toolServices.local`, `toolServices.memorySearch`, `toolServices.attachments`, `toolServices.handoff`, or `executionToolServices.desktop` in a profile to replace that bundled tool provider. These services can be supplied by separate plugins. The desktop service is a factory that receives the store, the selected Computer manager, and the artifact store and returns a tool provider with the desktop run lifecycle methods. Attachment and handoff providers use the scoped tool contract. The host records each replacement's identity and checks it along with the tool definition when resuming paused work. The bundled providers retain their existing durable bindings.

Enable the tool for a bot with `setBotTool(botId, "release_channel", true)`. Use `effect: "write"` for operations that require approval. Write tool implementations should report an unknown outcome when an external operation may have run without a receipt. The host records tool definitions and implementation versions when it asks for approval and rechecks them when continuing a run.

## Attachment reading

Profiles with local tools enabled load Agent Core's document reader by default. A profile extension can replace it by providing `toolServices.attachmentReader`. A custom host can register the bundled reader with `nativeAttachmentReaderPlugin()`.

For plain text and JSON, `read_artifact` and its hosted alias
`read_hyperbot_artifact` return up to 6,000 Unicode code points per page.
The reader shortens each page until its escaped JSON fits the host inline
limit. Use `find` with a literal of up to 80 characters to locate the first
case-insensitive match starting at or after `offset` through offset 100,000.
A hit includes up to 64 preceding code points. A miss returns `not_found`.
Omit `find` to continue at the returned `next_offset`. The largest allowed
starting offset is 100,000. If more text remains and the next page would
start beyond that limit, the result includes `truncated: true` and a null
`next_offset`. Report the partial read or use an authorized sandbox for
the remaining content. A complete last page has a null `next_offset`
without the truncation flag.

For PNG, JPEG, and WebP attachments up to 8 MiB, `read_artifact` passes the original image to a model that supports images. The model provider may impose its own limits.

Attach a PDF, Word document (`.docx`), Excel workbook (`.xlsx`), or PowerPoint presentation (`.pptx`) and ask the Bot to read it. `read_artifact` returns pages of text from authorized attachments. Agent Core extracts PDF text, Word paragraphs and tables, workbook sheets and values, and slide text, tables, and speaker notes. It reads cached formula results and lists formula text separately by sheet and cell, up to 12,000 characters. It does not evaluate formulas. The parser runs locally with bounded input, runtime, and output. The Bot's normal model call receives the extracted text. [Agent Core parser reference](https://github.com/openJiuwen-ai/agent-core/blob/develop/docs/en/SUMMARY.md)

For worksheets with a mix of named and blank headers, each row includes
values under blank headers by cell address. For example, a row with a
named route and an unlabeled station code reads `Route: Train, B2: OAK-421`.
Sheets with no named headers keep Agent Core's column summaries.

For ZIP, call `read_artifact` without `member` for the index (`archive_index: true`), then pass the exact listed path to read one supported file. The reader opens that member in memory. It accepts supported document formats and common UTF-8 text files, with no recursive archive reading.

For Office files, ZIP indexes and members, and audio transcripts, the host
requests pages of up to 6,000 Unicode code points with
`x-hyperbot-document-pages: 1`. Older hosts and Workers retain 1,000-code-point
pages. The host may shorten a text page to fit the escaped JSON result and
sets `next_offset` to the first omitted code point. Follow that offset on
the same file and member. Page size does not change extraction limits.

The native reader reports `truncated: true` on every page when it stops at
the extraction limit. A numeric `next_offset` still points to more extracted
text in the same file or ZIP member. A null offset ends that extract. If
the flag is present, use an authorized alternative for facts beyond the
extract or tell the user which part you could not verify. Replacement
readers can return the optional boolean in their page result. Upgrade both
host and Worker for this signal. The host opts in with the
`x-hyperbot-attachment-truncation: 1` header so older hosts keep their
original response shape.

For a direct PDF up to 8 MiB, the current host sends
`x-hyperbot-complete-pdf: 1`. The Worker can return all extracted text at
offset zero when it fits within 6,000 UTF-16 units after JSON escaping.
This keeps a short report together even when the preview shows only its
first page. A longer or clipped extract, a nonzero offset or an older
host or Worker keeps the original 1,000-code-point pages for these PDFs.
Larger PDFs retain their existing 6,000-code-point pages. Host tool-result
limits still apply. The header does not change the Worker JSON schema.

For MP3 and WAV, configure the Agent Core Worker with `AUDIO_API_KEY`, `AUDIO_TRANSCRIPTION_MODEL` (for example `whisper-1`), and optionally `AUDIO_BASE_URL`. Agent Core sends the bytes of an authorized audio attachment to that provider when the Bot calls the reader. Audio uses its own explicit credentials and model. Transcription pages use the same offsets as documents.

The reader handles files up to 8 MiB and exposes up to 100,000 Unicode characters per document. The PDF reader caps documents at 200 pages. On the first read, it also renders a preview when the first page contains images or drawings or has no extractable text. Vision-capable models receive the preview alongside the extracted text. Text-only models still receive the text. The workbook reader caps the parsed grid at 50,000 cells.

## Ports

An alternate `AgentRuntime` can import the recovery errors from `@hyperbot/core`. Throw `WorkerUnavailable` when execution was never accepted so the queue can retry dispatch. Use `WorkerInterrupted` when execution may have started and `ContinuationUnavailable` when the saved continuation cannot be reopened.

| Port | Contract and replacement behavior |
| --- | --- |
| `agentServices.context`, `agentServices.memoryRecall` | Select from authorized message or memory inputs. A context provider can specify `tokenBudget`, which also limits fallback history and is recorded in the run snapshot. A reusable compressor can receive the previous source-linked summary for an authorized private conversation. The built-in recall provider uses Agent Core's in-memory BM25 ranker with pinned notes first. Literal keyword matching covers queries outside the native tokenizer and provides a fallback when retrieval fails. |
| `agentServices.models` | Supply `list(signal)` and optionally depend on `agentServices.nativeModels`. Curate provider models or declare their image support. Return `{ defaultModelId, models: [{ id, acceptsImages }] }` with unique IDs and an entry for the Worker default. This lists choices for new profile edits. Model inference still uses the Worker provider endpoint and Agent Core. |
| `agentServices.memoryCapture` | Classify durable preferences in completed private owner messages. Return exact statements from the supplied candidates. The host verifies the evidence and writes through an idempotent memory adapter. |
| `executionServices.memoryCaptureRunner` | Build the background capture runner with reporting and an optional model budget grant. The bundled runner listens for committed capture jobs, resumes due work, and relinquishes an interrupted job on shutdown. |
| `executionServices.queue` | Create the execution queue for the profile's run store. Its start operation checks stored continuations and reclaims eligible queued work. The profile drains the queue before disposing of storage. |
| `executionServices.agentStateChannel` | Select the private transport for Worker checkpoints, approvals, and model accounting. An embedding activates `agentStateChannelPlugin`, creates a channel, supplies its bridge to the execution queue, and starts the channel before the queue. The bundled listener binds an ephemeral loopback port. |
| `eventServices.transport` | Replace the in-process notifications from `@hyperbot/events`. Implement `subscribe(topic, wake)` and return a function that removes the subscription. `notify(topic)` publishes a topic after a commit. Readers poll the durable log when a notification is lost or a transport is unavailable. |
| `persistenceServices.storeFactory` | Open the profile's `RuntimeStore` and its durable state. Implement the public operations, including idempotent admission, checkpoint recovery, owner and application scopes, and settled-run events. The factory receives the selected policies and storage adapters and supplies shutdown cleanup. The default opens SQLite and applies its existing migrations and adapter binding checks. |
| `automationServices.scheduleRunner`, `scheduleDispatch` | Build the schedule runner separately from its candidate source and transactional dispatcher. The bundled runner wakes the execution queue after a successful dispatch. A replacement calls the dispatcher to enforce authorization and occurrence deduplication. |
| `storageServices.memoryAdapter`, `storageServices.artifactAdapter` | Provide versioned adapters using the assigned data directory. The backup interface exports original records or bytes and supports safe, repeatable import. |
| `toolServices.attachmentReader` | Add text extraction for authorized task attachments. `supports` receives file metadata. `read` receives verified bytes, a character offset, and an abort signal. Return `{ text, nextOffset }` with up to 1,000 Unicode characters and a forward offset up to 100,000, or `null` at the end. The server keeps built-in image handling and falls back to its text or desktop-staging behavior for unclaimed formats. Increment the reader's version when extraction changes. Pending tool calls retain the original binding. |
| `toolServices.local`, `toolServices.registered` | Replace built-in local tools or add names. An independent provider version lets unchanged tools retain compatible approvals across extension updates. |
| `agentServices.memoryCapture` | Extract grounded private preferences. The built-in provider also offers the optional `review` method backed by Agent Core’s semantic conflict checker. The SQLite adapter applies a version-checked batch via `reconcileCapturedMemories`. A custom provider or store can omit review support and use exact deduplication. |
| `toolServices.memorySearch`, `toolServices.attachments`, `toolServices.handoff` | Select the Bot memory search, task attachment reading, and group handoff tools independently. The host authorizes scoped operations and rechecks access to notes before use. |
| `executionToolServices.desktop` | Select the Agent's desktop tool provider while reusing the active Computer manager and its run lifecycle checks. |
| `computerServices.manager`, `connectorServices.gateway` | Select the Computer manager or connector gateway independently of its backend or transport. These ports are exported by `@hyperbot/execution/computers` and `@hyperbot/persistence`. Pending tool operations bind to the selected provider. |
| `toolServices.scoped` | Offer tools dynamically using the authorized run's `ToolScope`. Return only tools that run may use. The host validates their schemas and checks the module version and provider binding again before execution. The provider receives its original binding when the tool runs. |
| `platformServices.computerBackend`, `platformServices.desktopArchives` | Supply desktop lifecycle, view and input, optional browser and file operations, and offline profile export or restore. The standalone host expects 1024 × 768 frames and file transfer. Record a checkpoint revision when backend compatibility depends on the implementation. |
| `platformServices.connectorTransport` | Replace provider account linking, schema loading, execution, and triggers. Keep the configured toolkit allowlist and account boundaries. Return `readOnlyHint: true` from `loadTool` only for verified reads. The built-in transport requires the Composio `readOnlyHint` tag without create, update or destructive tags. Unknown actions require approval. Return the verified event creation time in `occurredAt` as Unix milliseconds for new deliveries after a provider trigger has been rebound. A changed transport version invalidates continuations tied to the previous implementation. |

A Computer manager plugin initializes its backend and registers its shutdown with the profile before publishing `computerServices.manager`. A replacement built with `ComputerManager` calls `start()` during activation and registers `close()` with `host.onDispose`. The execution queue drains before the manager closes. The bundled manager retries an unavailable backend and preserves running desktops across profile restarts.

An application can call `openHyperbot` from `@hyperbot/platform` with a profile name or JSON path and the Worker address and token. It can supply trusted in-process plugins using the `plugins` option. The profile activates the same providers as the API launcher and starts the enabled execution services directly.

A runtime store replacement supplies `persistenceServices.storeFactory`. It can use the bundled adapter through `openSqliteRuntimeStorage` or own its storage and migration format. A provider using an independent format handles migration, backup, and restore for that format. The packaged backup CLI handles the bundled SQLite layout.

See [the extension contract](../packages/core/src/server-extension.ts), [tool interfaces](../packages/core/src/index.ts), and [context policy types](../packages/core/src/context.ts). Run the [headless release test](../tests/release/headless.test.mjs) for an example of a downstream TypeScript project that compiles and loads a separate tool and memory retriever.

The bundled worker uses Agent Core's `ContextEngine` and `FullCompactProcessor` when history needs compaction. It uses the configured model and requires no separate feature setting. The host keeps exact recent turns and can reuse a summary from the same private conversation, Bot, operator and application on the same strategy version. The host checks every saved source ID in order before reuse. The Worker receives the prior digest as one message and at most 1,024 newly selected raw turns per helper call. Verified sources can span more turns than a single call. Group runs compact the authorized history before the triggering message.

### Model-aware history

The native policy resolves a fresh history budget for each run. The Worker passes a positive `context_length` or `context_window` from its existing model catalog lookup to Agent Core's `ContextUtils.resolve_context_max`. Otherwise it uses the Core model catalog. An explicit numeric `nativeWindowPlugin` limit can reduce the budget. An unknown model without an explicit limit retains the conservative 32,000-byte, 32-turn policy. Ordinary private history sizing can issue a bounded, authenticated `GET /models` on a cold Worker or after the catalog cache expires. The Worker shares the lookup across concurrent requests. Standalone runs, hosted runs and ordinary health checks do not initiate this refresh. If lookup fails, sizing uses previously known metadata or the native model defaults. No extra configuration is required.

For a known window of `C` tokens, the policy reserves headroom `H = min(65536, floor(C / 8))` and an output allowance `O`. Use a valid advertised `max_tokens` or `max_completion_tokens` smaller than the selected capacity. Without that metadata, DeepSeek Flash and Pro reserve `min(256000, floor(C / 4))` for output. Other routes default to `O = H`. The Worker reports raw capacity separately. For both explicit and automatic windows, the native rollover threshold is capped at `C − O` when an advertised allowance exceeds one fifth of capacity. Hosted connections reuse catalog limits only for the same provider URL.

- Start compaction when serialized history exceeds `3 × floor(min(0.8 × C, C − O − H))` bytes or the fragment limit. The byte ceiling is 2,400,000 to leave room for other Worker fields.
- For ordinary private requests, Agent Core estimates fixed input cost `F` with `count_request` using the system, current input, notes and tool declarations. Let `R = max(0, min(floor(0.8 × C), C − advertised output) − F)` be the remaining space. Reserve `min(4096, floor(C / 10), ceil(0.8 × R))` tokens for the execution header and tool activity. Cap history again at three bytes per remaining token after that reserve. This keeps some space for earlier turns when tool definitions alone approach the rollover threshold. The Worker can refine its estimate with matching declarations observed on an earlier run.
- On small private routes below 6,144 tokens, five or more eligible automatic tools can move behind Agent Core's `tool_search`. This leaves room for the previous question on short confirmations. Eager declarations, denied tools and write approval rules keep their existing behavior.
- Keep a recent tail targeting `3 × floor(0.16 × (C − O))` bytes, capped at one third of the history budget. Preserve at least two whole exchanges when they fit alongside the reserved digest. If space is tight, prefer the latest full exchange and a smaller complete digest. Try lossless packing first when only the fragment count overflows.
- With the native history policy, group runs use the attributed HostGroupChat snapshot and the active Bot name and ID. They skip host summary generation and ignore group summaries on replay. Custom compressors still select authorized source IDs unless they opt in with `nativeGroupHistory`. Other runtimes can use up to eight attributed group fragments. Allow up to 1,024 private fragments. Only the older prefix goes to the summary helper. If lossless packing fails at the fragment ceiling, reserve a batch of slots before making another digest. If the digest would not save space or compression fails, use recent turns.

For example, a 1,048,576-token DeepSeek Flash route targets 727,040 estimated tokens (2,181,120 bytes) of history. The SDK field `tokenBudget` measures serialized UTF-8 bytes here. Three bytes per token approximates Core's character estimate conservatively for multibyte text. Actual provider token counts vary. Larger windows reduce summary calls but can substantially increase repeated input, latency and storage. Measure usage with your own traffic.

To reserve up to four recent exchanges before summarizing older history, register `nativeHistoryPlugin(undefined, { minimumRecentTurns: 4 })`. The setting accepts integers from 1 through 4 and defaults to 2. It applies within the available history budget. When reserving the maximum digest would displace a requested turn, the native policy tries a smaller digest allowance, reserving up to 1 KiB plus framing for it. If space is still tight, it favors the newest complete exchange. The final digest and exact turns must fit together. Changing it starts a separate checkpoint version. During a run, the Worker also tries to shorten oversized read results before rollover, starting with older batches.

### Optional auxiliary models

An operator can add `auxiliaryModelsPlugin` to a trusted profile extension.
Each configured ID must appear in `agentServices.models` at startup.
Missing IDs or an unavailable catalog leave the original route unchanged.
Restart the profile to apply catalog changes.

```ts
import { auxiliaryModelsPlugin } from "@hyperbot/execution";

export default {
  apiVersion: 1, id: "helper-routes", version: "1",
  plugins: [auxiliaryModelsPlugin({
    replyOpening: "fast",
    roomRouting: "fast",
    memoryExtraction: "fast",
    compactionFallback: "fast",
  })],
};
```

Choose a model that supports the helper's workload and replace `fast` with
its catalog ID. Memory extraction and revision review share a route.
Prefix-aligned summaries keep their original model and reasoning mode.
Only unaligned or rolling summaries use the fallback. The host applies usage
limits and records the selected model for each admission. Hosted executions
keep their original provider and credentials. An inference failure follows
the helper's normal failure path without a second, unmetered request.

### Dedicated summary model

The default summarizer uses the conversation model. For private chats with a known main window, an extension can choose a larger summary model from the same Worker's catalog. For example, install this extension in a profile whose Worker lists `deepseek-v4-pro`.

```js
import { nativeHistoryPlugin } from "@hyperbot/agent-core";

export default {
  apiVersion: 1,
  id: "wide-history",
  version: "1",
  plugins: [nativeHistoryPlugin("deepseek-v4-pro")],
};
```

This replaces only `agent-context`. The chosen helper receives older conversation content and uses its own capacity. Its calls appear under its model ID with purpose `context_compaction`. The main reply and history budget still use the conversation model. An unavailable catalog or missing model ID keeps the default route. A failed helper call falls back to recent history. Check access and pricing before enabling a second model. See [private history call budgets](operations.md#private-history-budgets) for the per-execution ceiling and the reply reservation.

Replace the `agent-context` plugin to supply a `ContextCompressor`. Declare `agentServices.nativeContext` to reuse the policy or `agentServices.runtime` to invoke native compaction with your authorized sources, model and usage grant. A custom policy can implement `forModel(model, signal, limit, frame?)` to return a per-run compressor. The optional private frame is a copy of fixed request inputs without execution grants or conversation history. Keep it local to this run. Default custom limits are 12,000 bytes and 32 private turns. The fifth argument to `RollingSummary` sets the minimum recent turns from 1 to 4. Change the strategy version when its summary semantics change. See [context and memory](architecture.md#context-and-memory).

Enable automatic capture for a Bot in its settings or through `client.setMemoryCapture(botId, true)`. Fresh personal and full-local launchers enable automatic capture for private Bots. Existing installations and standalone servers retain their previous opt-in settings. Under **Settings → Memory → My private Bots**, pause capture globally or save a preference explicitly for your private Bots. The bundled worker uses Agent Core’s `LongTermMemoryExtractor` for eligible private owner turns after their runs succeed. Capture providers receive the complete bounded turn split by sentence. They must check durability and retention requests across the entire turn. The host screens the message for likely credentials before sending candidates, uses validated evidence indices to retain the owner’s original text and checks authorization again before writing, and records the source run. Automations, attachments, quoted replies and existing history stay outside capture. Group messages follow the separate [group policy](api.md#scoped-group-memory). The SQLite adapter deduplicates captured preferences and keeps a fingerprint when one is deleted. A custom memory store must implement `captureMemories` with its own idempotency receipt to run capture.

When the owner answers a pending question by sending a message in private chat, the original message and the owner's chat answers from the same attempt are reviewed together, in order. This preserves corrections and retention limits. Only authenticated chat messages enter this path. A form submission or a tool result alone adds no text to the capture source. The full turn must still pass the existing capture checks.

A group extractor can accept a sixth argument, `GroupMemoryEvidence`. When available,
`history` contains original human messages in reverse chronological order. For an
unambiguous adoption call `evidence.adopt(index)` once and return an empty array.
The host constructs the note from the selected proposal and the current message
and rechecks the sources before writing. Otherwise return only standalone
sentences from the current input. Providers without this callback, including
the optional Jiuwen SDK example, support standalone decisions only.

## HTML downloads

Enable `save_text_artifact` and ask the Bot to save an HTML report. The tool accepts `format: "html"` with up to 24,000 characters and requests approval before saving. Chat offers a UTF-8 `.html` download as `application/octet-stream` with no inline preview. Review the source before opening a downloaded file in a browser.

## Word document generation

The full-local profile includes the optional `@hyperbot/pdf` provider. Enable `generate_pdf` on a Bot to expose the PDF skill. Each write requires approval. The writer restores TrueType tables from bundled Noto Sans SC fonts and embeds only the glyphs needed for selectable Latin and Simplified Chinese text. It rejects unsupported characters, paths and documents over 24,000 UTF-16 units or 100 pages. The binary attachment uses the existing octet-stream download path. Use the attachment reader with its returned ID for verification.

The full-local profile loads `docxPlugin()` from `@hyperbot/docx`. Enable **Create a Word document** (`generate_docx`) in an existing Bot's tools. In private or group chat, ask for a new Word document. Review the content and approve the request to attach the file. The Bot can verify the returned artifact ID with Agent Core's document reader.

The `docx` skill describes the input format. Supply a plain `.docx` filename, an optional title and up to 300 ordered blocks. Each paragraph, heading, subheading or bullet takes plain text. A table takes rectangular rows of strings and repeats its first row as the header. Each document can contain up to 2,000 table cells and 100,000 characters, subject to the model’s tool-call budget.

## Excel workbook generation

The full-local profile loads `xlsxPlugin()` from `@hyperbot/xlsx`. Enable **Create an Excel workbook** (`generate_xlsx`) in an existing Bot's tools. The plugin also provides the `xlsx` skill. In a private or group conversation, ask for a workbook, review the proposed data and approve the attachment. No shell, Docker image or Python spreadsheet library is needed for writing. To verify the workbook in the same run, pass the returned artifact ID to `read_artifact`. Agent Core reads the worksheet data.

Pass a plain `.xlsx` filename and up to 12 sheets. Each sheet takes a unique `name` and `rows` starting at A1. Set `header` to true for a styled, frozen first row with filters on rectangular tables. Supply text, numbers, booleans or null. Formula-like text stays literal. Each workbook can contain up to 20,000 cells and one million characters, subject to the model’s tool-call budget.

## PowerPoint file generation

Load [the example PPTX extension](../examples/pptx-plugin.mjs) in your profile, or run the API with `HYPERBOT_PROFILE=examples/pptx.profile.json` after building the workspace. Enable `generate_pptx` under the Bot's tools. The `@hyperbot/pptx` plugin contributes a structured write tool to Jiuwen Agent Core. It takes a cover title, a filename, and content slides with optional speaker notes.

When the generator is available to a Bot, its run hook directs presentation requests to the bundled Agent Core Skill. The Skill covers narrative, layouts, source notes, and file delivery. Chat asks the user to approve generation. The tool checks slide bounds and estimated text fit, then returns editable slides to the standard artifact store. A private conversation shows the download under the originating reply. Group artifacts follow the existing group publishing permissions. The default profiles omit the plugin. Base generation requires no desktop or office application.

For an additional render check, call `pptxPlugin({ renderer: libreOfficePptxRenderer({ soffice: "/path/to/soffice", pdfinfo: "/path/to/pdfinfo" }) })` in your extension. The optional adapter renders the generated deck to a temporary PDF and verifies every slide produced a page before attaching the PPTX. You can also supply a different renderer implementing `PptxRenderer`.

## Tool discovery and large results

For a regular run the Worker counts granted MCP names (`mcp_…`) and uppercase app names such as `GITHUB_LIST_ISSUES` together. With eight or fewer, their automatic schemas stay visible. Above eight, the model can load those schemas on demand through Agent Core `tool_search`. The rule uses exposed names, including matching local aliases. It excludes denied tools. Explicit eager and deferred modes still control the corresponding schema.

On ordinary Bot runs with at least 16 eligible automatic native tools and at least five recognized optional actions, the Worker keeps a stable core first. Session lookup, local workspace actions, text artifact creation, scheduling and delegation stay visible when granted as automatic native tools. Attached input can expose file and code workflows. Preloading has no access to message text, tool names in prose, `@app` mentions, Bot instructions or earlier requests. The model can load the remaining schemas with `tool_search`, which can add a model turn. A later search also restores automatic tools in the same workflow, such as takeover and export after desktop discovery. Set `discovery: "eager"` for a tool that must always be visible on the first call.

Host catalogs, triggers, handoffs and constrained private windows keep their existing discovery policies. A denied or reserved `tool_search` disables automatic menu reduction. Tool grants and approval checks are unchanged.

For example, with seven MCP tools and two app tools, set a local report tool to `discovery: "deferred"`. One search for `select:GITHUB_LIST_ISSUES,mcp_board_read_0,local_report` can load all three for the next turn. The host still checks each call. This reduces the schemas sent to the model and does not skip connector initialization.

The model also sees a bounded catalog of granted deferred tool names. Groups that exceed its space budget show a count and a browse command. Use `list:all` or `list:<group>` to browse names without loading schemas, and follow the returned query to read the next page. Use a full name, `select:name_a,name_b`, or BM25 keyword search to load the matching schemas and call the tools by their original names. Existing permissions and approvals still apply. See [tool discovery and memory references](#tool-discovery-and-memory-references).

For read-only host tools, the Worker distinguishes returned content, explicitly empty results, and read failures. It prompts the model to change sources or finish when successive reads supply no new evidence. Before answering with deferred tools enabled, the model checks each requested item and names any unresolved items.

Plugins that contribute run hooks receive the frozen offered tool names alongside the run scope. Use them to add task guidance only when its required tools are offered. Tool results exceeding the inline limit can be read in pages within the same run and attempt where the result paging plugin is enabled. The host retains up to 128,000 characters per result.

## Feature switches

Set the profile’s `disableFeatures` array. Supported values are `subagents`, `session-search`, `group-chat`, `bot-handoff`, `bot-memory`, `context-history`, `local-tools`, `bundled-tools`, `bot-creation`, `run-steering`, `schedules`, `webhooks`, `desktop-cua`, `app-connections`, and `connector-triggers`. Disabling groups also disables handoffs. Disabling app connections also disables connector triggers. Stored history stays available under its existing permissions. A run that depends on a now-disabled capability can be interrupted with an explicit code. Clients should inspect `GET /v1/capabilities` before displaying controls.

Disable `bundled-tools` to omit automatic registration of host Bash, web search and document generators on application and personal profiles. Explicit extensions, attachment reading, session search, specialists and Docker sandbox discovery keep their existing settings. Disable `local-tools` to omit local tool providers entirely.

## Native web research

The local `examples/web-search-plugin.mjs` extension offers DSH search and the Agent Core webpage reader. Grant `web_search` and `fetch_webpage` independently. Search grants also expose direct public file downloads when the runtime supports them. Enabling the extension does not edit existing Bot grants.

Structured web searches compare returned sources, including their snippets,
when deciding whether a read added evidence. Cache counters stay visible
and cannot make identical evidence look new. After two consecutive reads
without new evidence, the Worker suggests switching sources or answering.
The model can ignore this advice. Retrieval and model budgets still apply.

The Worker also checks progress after 12 web search or webpage receipts
in the current turn, even when each returned different content. It looks
back up to 192 messages in the active window. A checkpoint asks the model
to match requested fields to evidence and identify what remains unresolved.
It does not impose a tool limit.

After a run has received 64,000 UTF-16 units of inline page text, the web
reader requests paging for subsequent extracts over 8,192 units. The counter
uses the in-memory research cache and excludes batch files. When
`read_tool_result` is available and its configured page is shorter than
the result, the model gets a first page and a result ID. Use `find` with
offset zero for a known term or follow `next_offset`. The stored extract
is unchanged. An upstream extraction limit can still apply.

A batch of webpages counts as one read. A new attachment ID alone adds
no evidence. The Worker uses the page summaries when every page is
unavailable, invalid, over budget or explicitly reports zero new evidence.
A single fresh page breaks the streak. An incomplete summary cannot
establish that a batch made no progress. The model still receives the
original attachment ID and JSON, and can inspect the saved pages.

For a long result, the webpage plugin evaluates the full read before
pagination. The first page carries `noNewEvidence: true` when the entire
read added nothing. A cached preview of a longer batch response also adds
nothing. A change beyond the first slice can reset the reminder. Continue
reading with `read_tool_result` using the returned ID and offset. Reading
the next slice never counts as another lookup.

For JSON arrays and the `notes`, `results` and `items` collections,
`evidence.new` counts newly observed record versions at the same origin
and path within a run. Reordering object keys or repeating an overlapping
record across query parameters adds nothing. An extra field or a changed
value, including an array reordered inside a record, can provide new
evidence even when its ID stays the same. Volatile fields can also change
this count. Check relevance against the original text in the receipt.
The version check compares responses already received. It never forces
a fresh request for a cached URL.

After building, run `node --test tests/st/web-read-progress.test.mjs`. The local
fixture issues three equivalent searches. The provider receives one lookup
and the model follows the notice before issuing a fourth request. A fresh
run performs a new lookup and recognizes a changed snippet at the same URL.
This check does not estimate savings with a live model.

The [web research extension](../examples/web-research-plugin.mjs) combines a replaceable search provider with Agent Core's webpage text extraction. Enable `web_search` and `fetch_webpage` for the Bot. The worker accepts public HTTP or HTTPS pages and verifies each redirect and DNS connection before reading text. The tool supplies the final source URL and marks the extracted content as untrusted evidence.

For a fake-IP TUN, set both variables on the Worker before launch.
Use your trusted HTTP CONNECT proxy's listening port.

```sh
export HYPERBOT_WEB_PROXY=http://127.0.0.1:7890
export HYPERBOT_WEB_PROXY_HOSTS=github.com,api.github.com
```

Only listed, exact HTTPS hostnames use the proxy. The proxy must resolve
names independently and enforce public destinations. Use only domains
you trust. Local answers must be entirely public or entirely in the fake-IP
range `198.18.0.0/15`. Redirects are checked individually. Other requests
and file downloads retain direct public-address checks. The reader ignores
ambient proxy settings. Unset both variables to revert.

A DNS policy refusal stops new reads on that host. After two distinct refusals
without a fresh successful read, new hosts are skipped too. A previously
readable host can still be fetched with the usual address checks. A fresh
success clears the streak. The run remembers up to 256 hosts per outcome.
Already running reads can finish and cached results remain
available. Batches with no readable pages return diagnostics without a file.
Supporting page batches require a quote or explicit file reference for follow-up use. Attachment and quote guidance travels with the current input to keep the system prompt stable.

Enable the variant with `webSearchToolPlugin({ nativeReader: true })`. Set `searchQueries` and `fetchedPages` in the profile to adjust the independent research budgets. The plugin deduplicates results within an active run and reports new sources and remaining retrieval opportunities. Pass one URL for inline text or up to sixteen URLs to save a JSON attachment with per-source text, availability and truncation flags. The example research profile allows 96 distinct pages per run. A sandbox can process up to eight authorized inputs totaling 16 MiB offline, including files produced in the same run. Inline reads return up to 12,000 characters, and batch reads retain up to 131,072 per page.

A paged tool result can contain a complete source or just an extract.
When an inline extract is truncated, the first page of the result explains
how to request more text. Passing the same URL in `urls` makes an explicit
extended read without spending another distinct page slot. The source can
change between requests. Check the attachment's status and truncation flag.
Repeating `url` returns the cached preview. Paging or searching the original
result only covers the text saved by that call.

The built-in attachment plugin offers `read_artifact` from the first model call
when the Bot has `fetch_webpage` or `web_search`. A task can start without an
upload, fetch a batch, then use the returned artifact ID to read `web-pages.json`
in the same run. The `download_public_file` tool uses the same checks as uploads for supported
text files, including CSV and JSON-LD. Invalid UTF-8, embedded NUL bytes
and unrecognized formats keep the binary media type.

The Worker keeps the final file extension when shortening long download
names to 60 characters, provided the extension fits. If the server supplies
no filename and the URL has no extension, the Worker uses a recognized
response type to name JSON, JSON-LD, GeoJSON, NDJSON, CSV or TSV exports.
For example, `/inventory` with `Content-Type: application/json` becomes
`inventory.json`. The hint does not change the bytes or override an explicit
filename. Other extensionless downloads keep their original handling.

If the host supplies its own `read_artifact`, use `read_hyperbot_artifact` for
the native result when offered. Each read still checks task access. Follow
`next_offset` for additional text and check each source's status and truncation
flag. Use an available sandbox for calculations that need code.

Long batch receipts can include positions in the saved JSON file. To
read a specific source, pass its `pages[i].offset` as the attachment
reader's `offset`. To inspect the last 1,000 characters of that entry,
pass its `tail_offset` instead. The final entry's window includes the
closing bracket. For example, a notice might put a route correction at
the end. Verify the requested URL and check `truncated` before treating
the saved ending as the end of the source.

Positions count Unicode code points in the serialized file, including
JSON escapes. The reader can return fragments of a JSON record. For
the entire file, start at zero and follow `next_offset`. Failed sources
have no positions. The receipt omits starts beyond 100,000 and redundant
tail positions. If a position is absent, use ordinary paging or pass the
file ID to an authorized sandbox for a full-file calculation.

On HTML pages without an explicit main region, the Worker groups sibling
articles in the same body, section or div before Agent Core selects the
main text. This keeps later updates and intervening labels in reading order.
The truncation flag describes the size limits on the selected text and
response body. A page can still contain other sections outside the selection.

If a malformed link prevents native extraction, the Worker removes the
unparseable destination and retries extraction once on the same HTML.
The label remains readable. This step makes no network request and
keeps the existing checks for unusable pages.

When a link or table cell has no text, the Worker preserves nonempty
`alt` labels on its images. This lets Agent Core resolve a linked icon to
its destination and retain a status such as `Closed` in a table. The labels
come from the page author and may be wrong. The reader does not request
the image, inspect its pixels or open the link. Images marked as decorative
or hidden with `hidden` or `aria-hidden="true"` add no label.

For non-nested HTML tables the Worker keeps the caption and marks merged
positions with `[same as above]` or `[same as left]`. Follow those markers
to the original cell. Tables with four or more placeholders use a legend
and short arrows (`↑` and `←`) to conserve space in the preview.
Count a merged total only once. Row spans end at the
row group boundary. The Worker inserts at most 4,096 placeholders per page.
If spans overlap, are invalid or exceed the remaining allowance, the reader
warns that column positions are unresolved and leaves that table unexpanded.

An unavailable page with `retryable: true` had a timeout or transport failure.
If the source matters, request the same URL again. The plugin allows one
explicit retry per cached URL. It reports `retried: true` on that attempt.
Concurrent callers share the pending read. Duplicate URLs within one batch
never trigger a retry. The URL keeps its original place in the distinct-page
budget. HTTP errors, DNS policy refusals and unsupported content stay cached.
Successful reads still support extended batch extraction of truncated pages.

### Group routing

Add `examples/group-routing-plugin.mjs` to an application profile to route unmentioned human group messages. It replies through the quoted Bot when it is still a member, or picks the first Bot in group order. Pass `fallback: "quiet"` to require a quote or a match in your policy.

`groupRoutingPlugin({ select })` lets an extension choose silence, one Bot, several Bots, or one coordinator. Its callback is synchronous and receives the message and current Bot names and IDs. Each selected Bot runs through the normal Agent Core execution path. A coordinator selection designates one initial recipient. The decision is stored with the message and survives retries and restarts. Explicit mentions take precedence and go directly to the named group members.

### Private team drafts

`@hyperbot/group-team` can plan up to four private draft tasks for a coordinator route. The planner selects existing group Bots with a valid Bot grant and can grant a bounded set of read-only tools. Each draft runs in its own Agent Core execution. The planner can accept a draft, reject it, or request one revision. Group members see progress counts and the coordinator's consolidated reply. Draft text enters the coordinator's model context as untrusted evidence. Cancellation stops the outstanding draft work and membership changes revoke access.

`examples/group-team-plugin.mjs` shows how a profile can route a `team:` group request. Plans and draft outcomes are stored with the original coordinator task and recovered after a restart.

## Bounded read programs

A profile extension can register `readProgramPlugin(["lookup", "detail"])`
from `@hyperbot/execution` to offer `run_read_program` in private chats.
Choose only side-effect-free text readers. The default and minimal profiles
omit the plugin. Names in this list must also pass normal run authorization.

A program is a sequence of up to eight calls. It can select a JSON path and
bind the previous result to an argument. For example, look up an item and
return its title in one model turn.

```json
{
  "steps": [
    { "name": "lookup", "args": { "query": "book" }, "select": ["items", "0", "id"] },
    { "name": "detail", "args": {}, "bind": "id", "select": ["title"] }
  ]
}
```

The interpreter accepts data only. It cannot evaluate host code or request
approvals. A missing grant, invalid argument, non-read effect, unsupported
result or oversized step stops the program. Inputs and results are limited to
32,000 characters per step. Each step has a distinct receipt and normal
execution events. Only the final value returns to the model. Reuse the
original message idempotency key on retry.

### Python goal records

Install the optional client with `python -m pip install './packages/python-sdk[goals]'`.
With an open [Python client](api.md#python-client), create a native Agent Core
goal for a private Bot.

```python
from pathlib import Path
from hyperbot.goals import GoalSession

session = GoalSession(api, bot_id, Path("private/goals.db"))
record = await session.start("Verify the release", max_attempts=3, token_budget=20000)
await session.pause()
```

Pass `detect_loops=True` to `session.start` to stop repeated verification
cycles. Three identical continuation assessments in a row, or the same
pair repeated three times, block the goal before another submission.
The check compares evidence, remaining work and the next instruction.
Include concrete progress in your evidence. Reworded or longer cycles
can escape detection, so keep an attempt limit.

The application database retains up to six assessment hashes per opted-in
goal. Reopening the client preserves them. Check the latest evidence in
`last_assessment`, resolve the cause and call `resume()` to try again.
A repeated cycle can block again. Budget limits still take precedence.
Existing goals keep their original behavior.

Keep the parent directory private. Use a separate database for each application
and deployment. The database contains goal text. Each operation checks the user
and Bot again. Reopen the same file and use `await session.get()` or
`await session.resume()`. These methods manage goal state only. Starting a
goal leaves task submission to the application.

Call `run = await session.dispatch()` to submit the active goal to its Bot.
The client saves the input and submission key with the native attempt before
making the request. After a timeout, retry with the same database and client
identity. A known run ID is read directly. A lost acknowledgement reuses the
saved key and input. Each run executes through the usual Agent Core Worker
and keeps its original approval requirements.

A paused or inactive goal returns `None`. Pause prevents additional attempts.
An attempt already claimed can still run. Resume keeps its native revision.
Inspect `run["state"]` and use the normal application controls for pending
questions and approvals. The client checks attempt and token limits between
rounds. A single run can exceed the remaining token budget.

Use `await session.advance(verify)` to dispatch or observe a run and assess it
once it reaches a terminal state. Supply an async `verify(goal, run)` function.
Check durable results against `goal.objective` and return an Agent Core
`GoalAssessment` with evidence. Use `COMPLETE` for verified results, `BLOCKED`
for a missing prerequisite or `CONTINUE` with both `remaining_work` and
`next_instruction` for the next run. Only successful runs reach this function.
Make verification read-only and repeatable. A crash can repeat the callback.

One transaction records the assessment, measured tokens and completion of the
attempt. Inspect `(await session.get()).last_assessment` for blockers. Missing
usage on a budgeted goal blocks continuation and retains the run for rechecking.
Without a token budget the totals include only measured usage. Consult
`api.run_usage(run_id)` to distinguish missing cache counts from zero.

To continue automatically, call `goal = await session.run_until_wait(verify)`.
The client polls queued and running work once per second and advances after each
verified success. It returns the current goal on pause, completion, a blocker
or a wait for input, a computer or a child. On an external wait, inspect the
run with `await session.dispatch()`. Resolve the prerequisite through the host
and call `run_until_wait` again. A transport error propagates to the caller.
Reopen the same application database on restart. The application owns scheduling
and timeouts. Stopping the client leaves the host run intact.

Run `node --test tests/st/python-goals.test.mjs` after building the workspace and
installing the Worker requirements. The [example verifier](../tests/support/goal-rounds.py)
reads each saved output before accepting it. The test replaces the client,
server and Worker after the first round and finishes two rounds automatically
with a local model fixture.

For a correction loop, run `node --test tests/st/python-goal-correction.test.mjs`
with the same prerequisites. The [totals example](../examples/verify_totals.py)
reads each saved answer by run ID and checks every integer against the original
rows. Only fixed diagnostic messages reach the next attempt. The local fixture
tests duplicate keys, a wrong row and a wrong total before a valid answer.
A second scenario reaches four unsuccessful attempts without completion.

To try it with your provider, install the Python goals extra, set
`HYPERBOT_API_TOKEN` and choose a private Bot without external tools. Each
attempt may incur provider charges. Use a private database for this example.

```sh
python examples/verify_totals.py "$HYPERBOT_URL" "$BOT_ID" private/totals.db
```

Read the result by its evidence ID only when `done` is true. This check
covers a fixed report format. Define separate acceptance rules for other tasks.

To cancel a bound run, use the identifiers you inspected. For example,
call `await session.cancel(goal.goal_id, run_id=run["id"], expected_attempt=run.get("attempt", 0))`.
The client pauses continuation before requesting host cancellation. An
unconfirmed outcome leaves the binding intact. Inspect the host events before
resuming. If the submission acknowledgement was lost, recover the binding with
`dispatch()` first. This may submit the original request if it never arrived.

For an idle goal, call `await session.cancel(goal.goal_id)`. Successful
cancellation clears the local goal and returns its prior record. Host run
history remains available. Read final usage from the host for a cancelled
round. A previous `run_until_wait` loop cannot dispatch a replacement goal.
Pass `goal_id=goal.goal_id` to `advance` or `dispatch` to pin a single call
to that goal.

To check approval recovery, run `node --test tests/st/python-goal-approval.test.mjs`.
The [file verifier](../tests/support/goal-approval.py) compares the saved
artifact with the goal before reporting completion. This test drops the first
submission response, replaces the host and Worker while the run waits for
approval, then repeats the same approval. It requires exactly one saved file.
It uses the application profile and a local model fixture. No third-party
service receives the file.

### Request a plan for review

Install the Python `goals` extra. Select a dedicated private planning Bot
with no grants to perform external actions. Enforce this in the host profile.
Treat the generated instructions as untrusted until the application reviews
them against the original request, permissions and budget.

```python
from hyperbot.plans import plan_request, read_proposal

objective = "Check two sources and compare the results"
run = await api.create_run(planner_id, plan_request(objective), submission_key)
# After the run succeeds, read the saved proposal.
proposal = await read_proposal(api, planner_id, run["id"], objective)
```

The client checks the Bot, run ID, original request, successful state and
dependencies. The reply must contain a JSON array of 1 to 32 instructions
with only `id`, `content` and `depends_on`. IDs allow 128 characters,
instructions 4,000 and the entire reply 65,536. Reading a proposal does
not start any proposed step. Keep the original submission key for retries.

### Select independent steps

With the Python `goals` extra installed, use Agent Core's `TaskPlan` and
`TodoItem` to describe required inputs. The application decides when a
result has been verified and can be marked complete.

```python
from hyperbot.plans import select_tasks
from openjiuwen.harness.schema.task import TaskPlan, TodoItem

plan = TaskPlan(goal="Publish a report", tasks=[
    TodoItem(id="draft", content="Draft"), TodoItem(id="review", content="Review"),
    TodoItem(id="publish", content="Publish", depends_on=["draft", "review"]),
])
selection = select_tasks(plan)
assert [item.id for item in selection.ready] == ["draft", "review"]
```

The selector uses native task selection on a copy. A cancelled prerequisite
blocks its dependents. Inspect `selection.blocked` for the cancelled IDs.
Missing dependencies, cycles, invalid IDs and prematurely started or completed
steps raise `ValueError`. Re-evaluate after updating the plan. The selector
does not execute steps or save the plan. Keep private plans in application
storage and restore them with `TaskPlan.model_validate_json`.

### Checkpoint an accepted plan

Use a private Bot and the Python `goals` extra. Review the instructions
before accepting a plan. Supply a stable application ID for each new plan.

```python
from pathlib import Path
from hyperbot.plan_session import PlanSession

session = PlanSession(api, bot_id, Path("private/goals.db"), "report-42")
await session.start(plan, concurrency=2)
restored = await session.get()
```

Give every step an ID and nonempty `content`. Start accepts only pending
tasks without results, metadata or model overrides. It saves a native
snapshot and a concurrency limit from 1 to 16. Reopen the same ID after a
restart. Starting it again raises `ValueError`. The client checks ownership
on every access. Use a private database per application and deployment.

Call `runs = await session.dispatch()` to submit the first ready steps.
Each entry maps a step ID to its current Hyperbot run. The client marks
steps in progress and saves their submission keys before sending requests.
It counts waiting steps against the plan limit. The host queue still enforces
its own execution limit and checks grants and approvals.

On a transport failure, reopen the same plan and call `dispatch()` again.
The client reads known run IDs and retries unacknowledged submissions with
their original keys. Each request contains the goal, the current instruction,
its description and verified summaries of direct prerequisites. Keep the
application database private. It now contains submission keys and run IDs.

Use `await session.advance(verify)` for one batch or
`plan = await session.run_until_wait(verify)` for automatic continuation.
Supply an async `verify(plan, step_id, run)` callback. Check the saved
deliverable against the goal and step instructions. Return a nonempty
summary safe to share with dependent steps. Raise an error for an unverified
result. The step then stays bound to its run for another verification attempt.
Keep verification read-only and repeatable.

Inspect `plan.tasks` after the call. Each step's `meta_data["run"]` identifies
its host run once acknowledged. Resolve external waits with normal host
controls and call `run_until_wait` again. Failed, interrupted and cancelled
runs mark the native task cancelled and block its dependents. Independent
steps can still finish. Only report completion after checking all required
tasks and the combined deliverable.

After building the workspace and installing the Worker requirements, run
`node --test tests/st/python-plan.test.mjs`. The [client example](../tests/support/plan-rounds.py)
submits two independent regional calculations. The model fixture waits for
both requests before replying. The test drops one acknowledgement, replaces
the client, server and Worker, then verifies both stored replies and checks
the combined total. Only three model requests should reach the fixture.

### Review a workflow before reuse

With a completed private `PlanSession`, propose a fresh native plan. The
application must authenticate the reviewer and show the exact goal, step
IDs, instructions, descriptions and dependencies. Reject drafts containing
old secrets or inappropriate actions. These fields can contain sensitive
text even though the SDK omits past results and run bindings.

```python
draft, digest = await session.propose_workflow("report-43", "Review this week's figures")
print(draft.model_dump_json(indent=2))
if input("Save these steps as report-43? Type SAVE to confirm. ") == "SAVE":
    accepted = await session.save_workflow("report-43", draft.goal, approved_digest=digest)
```

The digest binds the source runs, Bot, source and destination plan IDs and
exact proposed work. It detects changes. It cannot authenticate a reviewer.
Keep it with the original preview and never let a model approve its own
proposal. Saving rechecks the successful runs and creates a new pending plan
with the default concurrency limit. Existing IDs cannot be overwritten.
Neither operation submits work. Review grants and costs before dispatching
the saved plan. Run `node --test tests/st/python-plan.test.mjs` after building
to check this path with local model replies.

### Stage a Skill from a verified workflow

Use the [review example](../examples/review_skill.py) with the completed
source session. Choose a private, existing directory outside every installed
Skill catalog. Review the entire document for sensitive details and unsafe
instructions. Keep the review and confirmation in a trusted operator UI.

```python
from pathlib import Path
from examples.review_skill import preview_skill, stage_skill

directory = Path("private/review")
name = "region-totals"
markdown, digest = await preview_skill(session, name, directory)
print(markdown)
if input("Type STAGE to save this Skill for review. ") == "STAGE":
    path = await stage_skill(session, name, directory, approved_digest=digest)
```

The preview uses only the pending instructions and dependencies from a
fresh workflow draft. A workflow approval cannot approve this document.
The example limits the file to 7,168 bytes and refuses to overwrite an
existing `SKILL.md`. Staging grants no access. To install it separately,
follow the [native Skill instructions](#native-agent-core-skills) and grant
access explicitly. The plan system test loads the file using the native
Worker without enabling it for a Bot.

### Revise the remaining steps

Use `advance` between decisions. Read the saved plan and review the evidence.
Pass the entire replacement list for pending steps, including any pending
work you want to keep. For example, if the source check finds stale data,
refresh the source before publishing.

```python
from openjiuwen.harness.schema.task import TodoItem

reviewed = await session.get()
if reviewed.get_task("check").result_summary == "Source is outdated":
    await session.revise(reviewed, [
        TodoItem(id="refresh", content="Refresh source", depends_on=["check"]),
        TodoItem(id="publish", content="Publish report", depends_on=["refresh"]),
    ])
```

The application approves the change. Revision submits no runs. Started
steps keep their IDs, submission keys and evidence. The goal and concurrency
limit stay fixed. If another client changes the snapshot, `revise` raises
`RuntimeError`. Read and review the new snapshot before trying again.
Use a fresh ID for an alternative to cancelled work. The original failure
remains visible for final review.

## Project memory across conversations

The [project memory example](../examples/project-memory.mjs) uses one
dedicated Bot per project. Resolve an immutable project ID from an
authorized application session before calling the helper. Use the same
owner, application and project ID to reopen it.

```js
import { randomUUID } from "node:crypto";
import { projectBot } from "./examples/project-memory.mjs";

const bot = await projectBot(client, project.id);
const chat = await client.createConversation(bot.id);
const run = await client.sendMessage(chat.id, "Remember: Ship reports on Mondays.", randomUUID());
await client.waitForRun(run.id);
```

The server scopes creation receipts by owner and application. The helper
uses a digest of the project ID as part of the creation key. This keeps
the ID out of instructions. Keep the initial creation parameters stable.
A retry with different parameters can fail with `409 idempotency_conflict`.

Each new conversation with the project Bot uses its existing memory and
native recall. Inspect sources with `client.exportMemories(bot.id)`.
Keep these Bots private. The helper refuses existing Bot shares when
opening a project. An owner can still access all their Bots directly.
Enforce project membership in your application on every request and
keep credentials server-side. Memory tags do not enforce access control.

After building, run `node --test tests/st/project-memory.test.mjs`. The test
restarts the server and Worker and checks the notes delivered to a local
model fixture in two fresh conversations.

### Managed in-process embedding index

As an alternative to managing vector refresh externally, install
`indexedSemanticMemoryPlugin(persistenceServices.memories, embedBatch)`
from `@hyperbot/memory-semantic` with the port from `@hyperbot/persistence/ports`.
Use a trusted local batch encoder accepting an ordered array of texts and
an abort signal. It sees the query and up to 32 authorized notes per lookup.
Embeddings must use one fixed dimension up to 4096. Never send text to a
remote encoder without owner consent. No external service is enabled by default.

The index caches eight visibility scopes and considers the latest 512 active
or pinned notes per scope. New versions replace stale vectors on subsequent
lookups. Cold indexes fill incrementally. The lexical path stays available
during warmup, on provider failure and after the 1.5 second search deadline.
Restarting discards vectors. Use the external index adapter for larger stores.

### Native peer recall

The application profile uses scoped SQLite search for other members' group
decisions. A replacement can request lexical candidates by setting
`groupCandidateSource` to `lexical` and implementing `rankGroup`. Their
order comes from `MemoryStore.searchGroupMemories`. Other adapters fall
back to the bounded recent candidate window. Providers receive only
authorized peer text, tags and author Bot IDs. They return positions for
the host to resolve. Group extraction requires a group-aware Worker
and transactional reconciliation. It requires explicit capture permission by
default. Servers can enable [scoped group memory](api.md#scoped-group-memory)
to learn eligible decisions by default. Semantic providers receive
`scopedGroupMemory: true` in this mode and should exclude unscoped shared
notes before ranking. The host rechecks returned references. The optional
[team profile](../examples/jiuwen-memory/team.json) replaces just the
group extractor and review logic while keeping native retrieval.

### JiuwenMemory providers

The [full profile](../examples/jiuwen-memory/README.md) independently selects
native or Jiuwen capture, persistent indexing and retrieval for personal
and group notes. Group capture follows the server policy. A provider implements
`MemoryCapture.extractGroup` and `reviewGroup` together. The host checks
the author's grant and commits only host-supplied evidence to the scoped
revision journal. A memory adapter implementing `groupDecisions` opts into
room ownership. It must enforce versioned reconciliation across recorders
of the same owner and room, protect manual and pinned notes and reject
older source messages. A lexical adapter must include these records even
when the recorder is absent from the publisher list. Adapters without this
capability retain publisher-bound grants. A trusted local plugin can synchronize an SDK library using
`Store.memoryProjection()` and `memoryRevision()`. Its
`MemoryRetriever.groupReferences` returns Bot IDs, note IDs and versions.
The host validates these references again at delivery. This profile requires
the built-in journal. See the example for LLMBots usage and optional BGE-M3.

### Local JiuwenMemory recall

The [JiuwenMemory example](../examples/jiuwen-memory/README.md) provides
standalone, hybrid and group recall profiles. All build an ephemeral index over
authorized Bot notes with the Python SDK and Jieba. They require no embedding
model or network service. The hybrid profile retains Agent Core BM25.
The group profile uses the optional `MemoryRetriever.rankGroup` port to share
only notes explicitly scoped to the current group across its member Bots.
Storage, capture controls and revision checks remain with Hyperbot.

### Automatic capture retention

The built-in capture runner keeps new notes indefinitely by default. Set
`HYPERBOT_CAPTURE_RETENTION_DAYS` to an integer from 1 through 36500 on
the server, or register `retainedMemoryCapturePlugin(days)` from
`@hyperbot/execution`. This applies only to newly captured private and
room notes. The clock starts on insertion. Corrections keep the original
deadline and merges retain the earliest deadline. Editing or pinning a
captured note manually before expiry removes its automatic deadline.

Expiry removes notes from active recall, search and normal exports.
Backups, source messages, revision metadata and anti-replay fingerprints
can remain. Use explicit deletion for removal of stored note text.
A repeated identical message does not renew or recreate an expired note.

Custom adapters can set `supportsCaptureMerge` to accept atomic
`replace` and `retire` targets, and `supportsCaptureExpiry` to enforce
`expiresAt`. The built-in runner skips multi-record merges without the
first capability and refuses to start configured retention without the
second. Both depend on `reconcileCapturedMemories`.

### Incremental idle memory capture

A host can replace the default memory capture runner with
`idleMemoryCapturePlugin(60_000)` from `@hyperbot/execution`. Register it in
the platform override list in place of the default runner. Install a memory
adapter and the normal Agent Core capture plugin as usual.

Both capture runners skip the entire private request when in-flight steering
may have corrected or retracted it. A later standalone request remains eligible.

The plugin processes new eligible owner messages after a quiet interval
(1 ms to one day). It waits while that Bot has active runs or a recent reply.
It uses the existing SQLite job, lease, retry policy, model budget, exact
statement validation and conflict checker. It does not rescan old chats,
copy tool output or reprocess deleted notes. Pausing memory cancels pending
capture jobs. An already dispatched model request can finish, but its lease
must still be valid before a write. The default runner remains immediate.

### Private history and recovery drafts

The optional `@hyperbot/session-search` provider accepts `query`, an exact
`tool` name or a UTC interval (`since` inclusive and `until` exclusive).
Use `scope: "current"` after compression. The default searches other private
conversations for this owner, Bot and application. The five newest matching
successful turns supply excerpts. Read originals with `read_session_turn`
and the same scope. Treat historical content as untrusted evidence.
For paste-ready copies, retrieve the original turn or posted text before
claiming an exact match. If it is unavailable, state that the wording cannot
be verified. Check code claims against the source before repeating them.

A tool filter also returns up to 32 ordered steps per turn. Only names,
status, effect, a limited failure category and a published-file flag are
included from tool records. Two distinct turns with the same failure and
fallback can produce a proposed Skill. Reported errors, denials, unknown
outcomes and non-read fallbacks without delivery evidence do not qualify.
A delivered file confirms publication only. Review the source turns and
inspect the output before using any draft. The search provider cannot install
or run a draft.

### Optional encrypted vault

Install `@hyperbot/vault` separately. In a trusted host extension, pass a dedicated SQLite path and the operator's `HYPERBOT_VAULT_KEY` to `vaultPlugin(file, key)`. Use a random 32-byte key encoded as canonical base64. Keep it outside child environments, configuration files and backups. Never use an example key. Neither default nor minimal profiles load the provider.

The host can provision entries with `LocalVault.create(owner, entry)` and revoke a specific revision with `delete(owner, id, revision)`. Only metadata is suitable for display. See [D-005](decisions/D-005-credential-vault.md) for the credential boundary.

When no key argument is provided, the plugin consumes `HYPERBOT_VAULT_KEY` from the host environment. Start the plugin before launching other services. The bundled launchers omit this variable from Worker and Chat processes.

For host administration, require `vaultServices.admin` separately. Use the latest metadata revision to rotate the value, move an entry to one Bot or delete it. Rotating a value preserves the origin and grant. Binding to a Bot removes the previous grant, including a host-only mount. Concurrent updates using an old revision fail. This interface cannot resolve secrets.

## Private messaging channels

`channelAdapters` from `@hyperbot/core` collects optional `ChannelAdapter` implementations. An adapter verifies each inbound request, delivers durable pending results with `flush()`, and stops both directions with `revoke(pairingId)`. Pairings are provisioned by the operator. Verify the peer out of band. Never derive the Bot, user or conversation ID from message text. User-owned inbox adapters must check `receive` and `sendAsUser` independently.

For a Telegram private chat, install `@hyperbot/channel-telegram` separately. Add the following plugin to a trusted profile extension. Both default profiles work without the package.

```ts
telegramChannel({
  file: "/var/lib/hyperbot/telegram.sqlite",
  client, botToken, webhookSecret,
  pairing: { id: pairingId, peer: telegramUserId, userId, botId, conversationId,
    receive: true, sendAsUser: false },
  mount: adapter => receiver.install(request => adapter.receive(request)),
})
```

Supply a scoped SDK client for that user and an existing private Bot conversation. Use a fresh pairing ID, a decimal Telegram peer ID string and a separate random webhook secret of 24–256 URL-safe characters. Configure Telegram's webhook with the same secret. The operator supplies `receiver.install`, an HTTPS route registration returning an unregister function. Forward the POST as a Fetch Request, preserve the Telegram secret header and limit bodies to 64 KiB. Acknowledge accepted and duplicate updates. Reject unauthorized requests and let transient host failures retry. Only the Bot sends replies. Impersonation is unsupported.

Use a distinct pairing ID, webhook secret, route and receipt database per adapter. Review connector, Gmail and oversized requests directly in Hyperbot. Keep it private and persistent. The adapter retries unacknowledged text, approval prompts and private output files every five seconds. A crash after provider acceptance but before the receipt commit can duplicate an outbound message. The inbound run retains its idempotency key. Use the buttons to approve or deny, or reply with `/answer TOKEN response` for questions. Login and takeover stay in the host UI.

On unlink, call `adapter.revoke(pairingId)` before removing the extension and revoke its SDK credential. The old ID stays blocked after restart. Revocation aborts pending adapter requests and prevents further dispatch. It cannot retract a message already accepted by Telegram. Pair again with a fresh ID.
