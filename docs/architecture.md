# Architecture

Hyperbot is a TypeScript application runtime with a Python agent worker. An application can embed its execution queue or use the versioned HTTP API through the TypeScript SDK. The worker and a separately deployed desktop host use private protocols.

The composition model follows the [development goal](development-goal.md). `@hyperbot/runtime` is the base composition package. Feature plugins live in independently buildable `@hyperbot/*` workspace packages. Applications choose providers through profiles and start the selected transport. SQLite-backed conversation, approval, and Agent session providers participate in the host transaction. The HTTP plugin exposes the API and event streams.

```mermaid
flowchart TB
  subgraph Clients
    CLI["Personal CLI"]
    Chat["Chat reference app"]
    Task["Task workbench"]
    App["Custom application"]
  end
  Clients <-->|"HTTP and resumable SSE"| API["Optional application API"]
  Sources["Clock · signed webhook · Composio"] --> Execution["Execution and tool plugins"]
  API <--> Execution
  Execution <--> DB[("SQLite · durable state and event cursors")]
  Execution -->|"Loopback execution protocol"| Worker["Python · openJiuwen Agent Core"]
  Worker -->|"Scoped checkpoint and usage callbacks"| Channel["Private Agent Core state channel"]
  Channel <--> DB
  Execution --> Artifacts[("Artifact storage")]
  Execution --> Desktop["Desktop host · per-bot Linux desktops"]
  Execution --> Connectors["Composio or custom transport"]
  Worker --> Model["OpenAI-compatible model"]
```

| Location | Responsibility |
| --- | --- |
| [`@hyperbot/runtime`](../packages/runtime) | Plugin dependency resolution, activation, and lifecycle cleanup |
| [`@hyperbot/agent-core`](../packages/agent-core) | Agent Core transport, model and context providers, execution protocol, and Python worker |
| [`@hyperbot/mcp`](../packages/mcp) | MCP tools and text resources over Streamable HTTP, SSE, and local stdio, with host grants and approvals |
| [`@hyperbot/vault`](../packages/vault) | Optional host-only encrypted credential storage and scoped resolution. See [D-005](decisions/D-005-credential-vault.md). |
| [`@hyperbot/hooks`](../packages/hooks) | Scoped, declarative Agent Core run hooks and tool restrictions |
| [`@hyperbot/usage`](../packages/usage) | Optional model-call and reported-token policies for the Agent Core budget port |
| [`@hyperbot/steering`](../packages/steering) | Scoped in-flight instruction policy and Agent Core queue delivery |
| [`@hyperbot/subagents`](../packages/subagents) | Private specialist tools backed by the shared execution queue |
| [`@hyperbot/memory`](../packages/memory) | Candidate selection, distinct-note limits and rank fusion |
| [`@hyperbot/memory-sqlite`](../packages/memory-sqlite) | Transactional notes, revision history and full-text index |
| [`@hyperbot/memory-semantic`](../packages/memory-semantic) | Optional semantic search callback and cosine scorer |
| [`@hyperbot/session-search`](../packages/session-search) | Retrieval of authorized past turns outside the active conversation |
| [`@hyperbot/skills-filesystem`](../packages/skills-filesystem) | Discovery under approved directories |
| [`@hyperbot/skills`](../packages/skills) | Grant-scoped reading of operator-curated Skills using Agent Core |
| [`@hyperbot/automation`](../packages/automation) | Schedule polling and Webhook verification |
| [`@hyperbot/computer-protocol`](../packages/computer-protocol) | Shared desktop input, frame and wire validation |
| [`@hyperbot/computer`](../packages/computer) | Optional desktop host and Docker and socket adapters |
| [`@hyperbot/composio`](../packages/composio) | Composio account-bound transport and trigger adapter |
| [`@hyperbot/channel-telegram`](../packages/channel-telegram) | Optional Telegram Bot API adapter for paired private conversations |
| [`@hyperbot/persistence`](../packages/persistence) | Public runtime store contract and the bundled SQLite provider, migrations, and backups |
| [`@hyperbot/events`](../packages/events) | Profile-selected event notifications and subscription deadlines |
| [`@hyperbot/execution`](../packages/execution) | Queue, context preparation, tool registry, and the private Agent Core state channel |
| [`@hyperbot/platform`](../packages/platform) | Profile assembly and the embeddable TypeScript application entry point |
| [`@hyperbot/http`](../packages/http) | HTTP and SSE transport, request authorization, and capability routes |
| [`@hyperbot/core`](../packages/core) | Provider interfaces and shared Bot policies |
| [`@hyperbot/group-routing`](../packages/group-routing) | Choose which eligible group member handles an incoming message |
| [`@hyperbot/group-team`](../packages/group-team) | Select and coordinate a team plan for group work |
| [`@hyperbot/computer-shell`](../packages/computer-shell) | Opt-in command execution on a Bot's persistent Computer |
| [`@hyperbot/sandbox`](../packages/sandbox) | Docker computation and file output, with bridge networking by default |
| [`@hyperbot/web-search`](../packages/web-search) | Configurable DSH web search and public evidence retrieval |
| [`@hyperbot/pdf`](../packages/pdf) | Create approved PDF attachments with selectable text |
| [`@hyperbot/docx`](../packages/docx) | Generate and attach editable Word documents after approval |
| [`@hyperbot/xlsx`](../packages/xlsx) | Generate and attach editable Excel workbooks after approval |
| [`@hyperbot/pptx`](../packages/pptx) | Generate, validate and deliver editable slide decks |
| [`@hyperbot/local-app`](../packages/local-app) | Shared local-app sessions, credentials and proxy helpers |
| [apps/server](../apps/server/src) | Public API, desktop, and maintenance launchers |
| [`@hyperbot/contracts`](../packages/contracts) | Shared public types and the worker contract |
| [`@hyperbot/sdk`](../packages/sdk) | HTTP and resumable event-stream client |
| [packages/core](../packages/core/src) | Extension interfaces and default context policies |
| [packages/local-app](../packages/local-app/src) | Reference-app sessions, API proxy, and shared browser components |
| [apps/chat](../apps/chat) and [examples/task-app](../examples/task-app) | Optional local interfaces |
| [apps/computer-image](../apps/computer-image) | Linux desktop image and browser-control bridge |

## Embed the standard runtime

Start the Python Worker, then open the profile in your TypeScript application. The embedded entry point defaults to the single-user `personal` profile and accepts the same named profiles and local JSON profile files as the server.

```ts
import { openHyperbot } from "@hyperbot/platform";

const platform = await openHyperbot({
  database: "./data/hyperbot.sqlite",
  worker: { url: "http://127.0.0.1:8702", token: workerToken },
});

try {
  await runApplication(platform);
} finally {
  await platform.close();
}
```

The profile starts execution, scheduled work, and Bot memory capture where enabled. The embedding is trusted code and owns the authorization boundary for its users. Use the HTTP adapter and SDK for clients outside the host process.

Deploy `@hyperbot/platform` with `pnpm --filter @hyperbot/platform --prod --no-optional deploy --legacy DESTINATION` and select the `minimal` profile to omit the task sandbox, desktop host, Composio SDK, public HTTP API, and reference applications from an embedded installation. The Python Agent Core Worker remains required. Include the corresponding optional package to enable the built-in sandbox, desktop or Composio integration.

## Run lifecycle

1. An authorized client or trigger submits a task. The API records its identity, destination, input, bot profile version, and idempotency key before it schedules execution.
2. The dispatcher claims an execution lease, selects the model from the Bot profile revision or Worker default, and binds it to the run. It selects the permitted history, memory, and attachments at the run's cutoff and records the context policy version.
3. The worker streams output and requests tools. The server checks tool schema, scope, version, and approval requirements. It persists events and results for clients to replay.
4. A question, approval, or takeover can pause the run. A desktop operation can wait for capacity without holding an execution slot. A group handoff creates a child run under the receiving bot's identity.
5. The API settles the run and maintains separate receipts for result and artifact delivery. A failed delivery can be retried with the original output.

For short transport interruptions, a Worker keeps up to 512 regular
execution receipts. Once the regular pool has at least 256 entries,
successful steps can move to a separate in-memory pool of up to 1,024
packed receipts. Each packed result and its stream pieces must fit in
8 KiB of JSON. Both pools preserve the same execution ID, request
fingerprint, stream offsets and 180-second deadline after completion.
A replay does not extend the deadline. Active, failed, cancelled and
oversized steps stay in the regular pool. When that pool fills, the
Worker reports `worker_busy` for new steps and keeps existing receipts
available for replay. The host owns durable recovery across restarts.

The Worker and the Python SDK's optional goals dependency pin the same
openJiuwen release. Version 0.1.23 caches callback signatures using the
underlying function for bound methods, so the cache can release the owner.
The Worker clears the two signature caches only on 0.1.21, which retained
finished Agents and their host clients. Run the Worker stream tests when
upgrading Agent Core to check owner lifetime and replay.

For paused runs from 0.1.21, the Worker reconstructs the earlier publication
only when the seven new Agent Core fields retain their 0.1.23 defaults.
It verifies the previous fingerprint and translates the matching checkpoint
in memory for that invocation. Changes to tool grants, the Bot configuration
or the saved state still invalidate the continuation.

The native Runner also holds registered callbacks. When a PersistentAgent
stream closes, the Worker clears the outer DeepAgent and inner ReActAgent
callback managers for that invocation. Each manager uses an instance
namespace. Another run with the same Bot ID keeps its own callbacks.
Paused executions resume through a new instance using host state.

A fresh enqueue has attempt `0`. Eligible retries retain the run ID and create a new attempt. A client can bind cancellation, retry, or a run-specific takeover to the attempt it displayed.

### Private specialists

A private chat can launch a research or review specialist. Each child runs through the standard PersistentAgent entry point in a separate execution session. The host owns the parent relationship because the pinned PersistentAgent execution mode rejects nested subagents. A spawn starts fresh. With history enabled, a fork receives prior completed turns and the parent's current user request as background. The parent performs connector reads and passes any needed results explicitly through the assignment or selected files. Only explicitly selected input artifacts pass to children. Children receive a read-only subset of the parent’s tools, cannot spawn descendants and skip automatic memory capture.

The host creates a child and closes its originating tool call in one SQLite transaction. Each name is unique within a parent attempt. Up to two specialists can be active at once. `wait_agent` persists the outstanding call and releases the execution slot. Child settlement completes that call and makes the parent runnable. After a restart a child interrupted during execution can return an interruption status and the parent can report partial evidence. A parent cancellation stops its children. The parent publishes the conversation reply. Group handoffs retain their existing routing and delivery rules.

For a failed read-only assignment, inspect the terminal state from `wait_agent`.
Keep successful sibling results. If the request still permits the read and
the budget covers it, the coordinator can call `spawn_agent` once under a
fresh name with just the missing assignment. A repeated name returns the
original ID and an error. Respect cancellation and seek operator input for
uncertain effects. This is guidance for the coordinator. The host does not
automatically retry the work or impose a one-replacement limit.

After `pnpm build`, run `node --test tests/st/specialist-reassignment.test.mjs`
to inspect this sequence with a local provider and one execution slot.
`listSubagents` preserves each outcome. `runUsage` reports separate receipts
for the coordinator, successful sibling, failed read and replacement.

## Context and memory

The Worker places trust, tool policy and output format ahead of turn-specific context in the system prompt. Tool descriptions supply usage details. A paused approval from an older Worker can resume only when the reconstructed publication matches its saved fingerprint.

The host selects authorized private turns by conversation, identity, order and context budget. Before a new turn, the Worker imports the selected exchanges into the PersistentAgent window as ordered user and assistant messages. Older summaries are labelled as historical data. Both compaction and normal execution use the same role layout for their shared prefix. Tool continuations resume the saved window without importing the exchanges a second time.

The model receives the current request verbatim in its own turn, alongside any notes, quotes and file references. It interprets corrections, topic changes and replies from the conversation. Neither a phrase match nor a routing decision supplies consent. The host enforces tool approvals separately.

Interrupted private tasks contribute the original request and a status notice in chronological order. For `action_expired`, the notice includes the error code and up to four tool names with their expired action kinds from the current attempt. It omits partial output, tool arguments, user answers and raw diagnostics. An uncertain tool outcome still requires verification before retry. Cancelled tasks and interrupted automations are excluded. Session search and specialist forks still use completed turns.

Group history stops at the triggering message. The group adapter uses Agent Core's temporary background marker and verifies the entire assembled page against the authorized group result. It represents the active Bot's own plain messages as assistant turns. Other participants keep their attributed group lines. Complete, verified pages stay in the run and attempt checkpoint so tool resumptions retain dialogue without a second import. Incomplete pages and mismatched windows retain the native layout. Explicit quotes can add an older message. Standalone tasks have an independent context. When older history needs compaction, the default strategy invokes Agent Core's `ContextEngine` with `FullCompactProcessor`. The API validates sources, stores the resulting summary alongside exact recent turns, and can carry the summary between private runs. An extension can replace the host context policy. Run context records the selected policy, budget, and references.

The Worker sizes the serialized summary prompt with Agent Core's request
counter before each call. It adds a margin for multibyte text because
character counts can understate actual provider usage. It prefers
complete exchanges and can divide an oversized message into slices. Each batch carries the
previous digest as historical data. The adapter verifies the selected
messages at the processor boundary before allowing inference. Every helper
call uses the same scoped budget and produces its own usage receipt.
Only the final digest can be saved against the full source list.

On DeepSeek routes with a thinking switch, a gateway may count reasoning
against the completion limit even when thinking is disabled. Rolling
batches reserve at least 2,048 output tokens or a quarter of the window,
whichever is smaller. The requested digest length stays the same. A
metered private pass can retry a length-truncated response once per Worker
request with half the input allowance. It resumes at the last complete
cursor, discards the partial response and charges both calls against the
same budget. A second truncation falls back to recent turns.

Native strategy version 3 asks for a short handoff with decisions, corrections,
next actions and the meaning of identifiers. It rejects truncated responses,
tool calls and digests that would need slicing. Earlier snapshots remain
readable. The loader only carries a completed v3 summary across private model
changes after checking the conversation, owner, application, Bot, strategy
and ordered source IDs. A new model still sizes its own history window.

SQLite schema 79 adds per-schedule check programs, cursors and counters. Checks use synchronous local snapshots. A silent tick advances the due time without creating a run. Cursor updates, the next due time and any wake share the schedule dispatch transaction. The third consecutive check failure pauses automatic dispatch and enqueues one sanitized alert.

SQLite schema 78 stores one in-progress handoff per private conversation.
After each nonfinal batch the Worker saves the digest and cursor under the
active execution lease. To resume, it checks the summary route and a hash of
the consumed input including any partially consumed message. A changed
prefix starts a new pass. If a fallback reply moves the recent window,
the loader recovers the overlapping original slice before checking the
cursor. When the prefix exceeds 1,024 turns the host forwards consecutive
chunks and carries the digest between calls. Progress expires after
24 hours and the next successful summary snapshot clears it. Group runs, automations and hosted
requests cannot access this slot.

Without a reusable digest or pending work the loader reads up to 1,025
recent turns, including one overflow turn. A denied or failed batch can
leave the run with only recent messages. Check `fallbackFrom` on its
context snapshot. Passing all text to a model still allows semantic
omissions. Keep critical constraints in the durable goal.

Run `node --test tests/st/rolling-compaction.test.mjs tests/st/model-history-window.test.mjs tests/st/history-checkpoint.test.mjs`
after building to check source coverage, restart behavior and tool availability.

The TypeScript history budget applies before the run. The native policy derives a [per-run history budget](extensions.md#model-aware-history) from the selected model window, with room for output and tool work. Unknown capacities retain the 32,000-byte fallback. This estimate covers the history envelope only. The host checks the full source list against authorized turns before passing a digest and its new turns to the Worker. A missing or reordered source invalidates reuse. Longer chats increase the size of the stored source list. Within an active run, the replaceable `nativeWindowPlugin` gives PersistentAgent its own model-window limit for long tool sequences. The Worker manages rollover and stores the native checkpoint through the host's window port. The SQLite adapter compresses large checkpoints and request copies when beneficial. Existing JSON records remain readable. PersistentAgent refuses ContextEngine offloaders, so Hyperbot maps host `effect: "read"` tools (and helpers such as `read_tool_result`) onto PA-11's read-only retention classifier and can stub oversized read results at the pre-model boundary before a capacity rollover. It checks older results before the latest batch and counts each candidate with Agent Core. If a preview fits, Core rebuilds the request once. Otherwise the original window remains available for rollover. [Window plugin configuration](extensions.md)

Each bot has a separate memory store. Private memories apply to the owner's private chats. Shared memories can be recalled by eligible group or shared-bot tasks. With [scoped group memory](api.md#scoped-group-memory), a shared note requires an exact match to the group on its original revision. SQLite filters before ranking, and the host rechecks the audience at delivery. The host selects eligible notes and promotes pinned entries. Agent Core ranks the remaining notes and their tags in memory with BM25. Selected notes travel with the current request as background data, following OpenMausBot's per-turn recall pattern. The current explicit request takes precedence over a remembered preference. Continuations recheck required memories and attachment access before running. Native compaction and background preference extraction use the model recorded on the source run. [OpenMausBot recall design](https://github.com/milind-soni/OpenMausBot/blob/main/docs/memory.md#recall-before-each-turn)

An empty owner search in a private chat can return a short topic index.
It projects up to five tagged private notes from the first twenty active
entries (pinned first). The model can open a note by ID for evidence.
Hints carry revision references for revocation, with no second persistent
copy of the index. Groups, host executions and delegated callers do not
receive this private index.

`search_bot_memory` and automatic recall both use the scoped SQLite index. Index updates commit in the same transaction as the note. Startup resumes a partial index backfill in batches of 256. The index normalizes text and tags and adds overlapping Han character pairs. Automatic recall keeps up to 100 recent or pinned candidates plus five older matches. Explicit search preselects up to 128 lexical matches for Agent Core. Both paths can merge versioned semantic results by reciprocal rank and return at most five distinct notes. The Bot owner can inspect a current note and its last ten revision records using `read_bot_memory` in private chat.

A memory source can carry a fixed group audience and a versioned fact state. Only current facts enter automatic recall. Group-specific notes stay in the granted group, including pinned notes, full-text matches, semantic caches and tool results. Shared notes without a group retain their existing visibility.

With the application profile, the native Worker classifies standing
decisions after successful group turns. Only the original recorder can
capture the message. An explicit first mention selects the recorder.
For the owner's own messages, the original routing decision can also
select it. If Core schedules the recorder again as an ordered speaker,
both runs must have capture consent. Other speakers do not inherit it.

Core labels each sentence in the full turn. A refusal vetoes all selections.
The second extraction call verifies a proposed standalone decision against
the full turn and can only veto the selection. For a single owner
statement adopting an earlier proposal, the Worker
can spend the remaining extraction call on recent human messages in the
same group. The host considers up to eight earlier messages within fifteen
minutes and supplies at most four eligible human messages, newest first.
History stops at an unsafe or inaccessible human turn and cannot cross a
learning pause. The model sees that history only for an adoption review.
The Worker presents messages in chronological order and maps the result
back to the original evidence positions. For one possible source the
model answers a yes/no question. With more sources it must label every
message, including the final approval, and identify an unbroken chain of assent.
An objection, topic change or acknowledgment alone breaks that chain.
The host validates the selected position, rechecks membership and evidence,
then stores the proposal and approval verbatim with chronological source IDs.
A different authorized recorder can correct [room decisions](decisions/D-006-group-decisions.md).
The journal checks group, owner, source order, version and manual changes.

Peer reads require an active reader and receiving Bot. The host includes
room-owned decisions even after the recording Bot leaves. Older grants and
other members' notes still require an active publisher. Revocation cannot
retract content already delivered to a model. The SQLite FTS5 query applies
these conditions before the 128-hit limit. It searches original
text and tags, prioritizes distinctive terms, and breaks equal scores using
FTS rank and revision recency. When several notes only match the same
partial set of query terms, the native ranker abstains. Up to three peer
references join the normal five-note budget. Only current, unexpired
versions with a matching group grant survive the final read. See
[provider choices and benchmarks](../examples/jiuwen-memory/README.md).

Explicit search keeps the first result and normally returns the next two in rank order. If the requested results all closely resemble the first note and cover no additional query terms, the last slot can show another ranked note. It must match both a covered term and a missing term. For this check, each note must share at least 80% of the larger token set with the first note, including tags. A one-result search and automatic recall keep their original order. This step uses the existing ranking and makes no additional provider calls.

A semantic provider is optional. The default lexical path can miss paraphrases with no matching terms. `search_sessions` retrieves completed private turns independently of the active window. The current conversation requires explicit `scope: "current"`. The same scope is checked again for each page of `read_session_turn`. This search reads conversation messages, separate from Agent Core's archived tool windows for one run. Session results never create a saved preference by themselves. [Configure retrieval](extensions.md#semantic-memory)

In group chats, `search_sessions` retrieves earlier messages in the same room and `read_session_turn` opens the original text. The host checks membership and memory access on each call. Both tools stop before the triggering message. Agent Core's group port supplies the recent context, including verified reply IDs and queued request markers. The Worker hides the automatically added `search_group_messages` tool and declines stale calls without reading history. When session search is disabled the Bot can still use the authorized turn context.

For prior-chat text search, the store selects up to 100 recent literal matches within the authorized history and checks for overflow. The session search plugin ranks only those previews in a request-local SQLite FTS5 index. It favors repeated phrase matches and short excerpts, then surfaces one match per conversation before repeats. Literal substrings remain available even when token boundaries differ or FTS5 is unavailable. Each page rechecks scope. The index is discarded after ranking and requires no embedding model or additional service.

### Incremental consolidation

The capture runner checks each selected statement against up to eight
candidates in the same scope. Earlier selections from the same turn take
part before any writes. Agent Core's `MemUpdateChecker` identifies repeats
and corrections. Invalid or incomplete evidence fails closed. When two
or more records conflict, a second metered classification must agree on
every target, including the records to keep. Only original evidence can
supply the new text.

SQLite checks the version, author, audience, provenance, source order and
pin state of every target in one transaction. One failed check cancels
the entire proposed merge. One record retains its ID. Superseded records
expire immediately, with revisions linked by the correcting run. A
manual change or pin protects a note from automatic replacement. Room
ownership permits a different authorized recorder in that room. Private
capture stays with the original Bot.

This is incremental. Untouched historical duplicates, candidates outside
the review window and ambiguous corrections may remain. The design draws
on [Mem0 batch deduplication](https://github.com/mem0ai/mem0/blob/01e71093f862b7a76d83384433f7be3a955da06e/mem0/memory/main.py#L1016)
and [Hindsight per-facet comparison](https://github.com/vectorize-io/hindsight/blob/fc7ea87f381ddba852e4038da6d8fb1539415ec7/hindsight-api-slim/hindsight_api/engine/consolidation/prompts.py#L139).
Neither service receives memory data.

When SQLite applies a correction, it keeps the old normalized text fingerprint
reserved for that Bot. A delayed extraction cannot add the old preference as
a second note. Agent Core can still propose a reversal for the same note.
The host checks the source run order and note version before accepting it.
This protection applies to corrections made after the upgrade. It cannot
reconstruct earlier discarded fingerprints or identify every paraphrase.

### Native memory rail evaluation

The openJiuwen 0.1.21 ReAct `MemoryRail` was evaluated with the real rail callbacks and a recording in-memory backend. Two rail instances with the same user and distinct scope IDs requested separate recall results. On the resume path the rail skipped a fresh lookup. After a successful answer, it submitted the original request and assistant output to a background `LongTermMemory.add_messages` call even with its long-term memory features disabled. The probe stopped at that backend call.

Hyperbot keeps the native extraction, conflict checking, and ranking components behind its memory ports. The host checks a Bot's capture setting, limits the source to eligible human turns, applies writes through version checks, and revalidates the selected note IDs before resuming a task. A future rail adapter needs to preserve those checks and the source-run links when reading or writing through the host.

## Execution and recovery

Jiuwen Agent Core PersistentAgent runs every Bot task. It keeps a stable session for each conversation and Bot, with a checkpoint per execution. Desktop tools return accessibility text, browser structure and screenshots. Image-capable models see tool images in their next model call. The host stores image data for the duration of the run so a paused task can resume after a restart.

The `@hyperbot/agent-core` worker starts and resumes tasks through the PersistentAgent API. In openJiuwen 0.1.23, PersistentAgent builds a DeepAgent, which uses ReActAgent internally for the model and tool loop. Engine selection stays inside Agent Core. [PersistentAgent factory](https://github.com/openJiuwen-ai/agent-core/blob/v0.1.23/openjiuwen/harness/persistent_agent/factory.py#L51) · [DeepAgent engine construction](https://github.com/openJiuwen-ai/agent-core/blob/v0.1.23/openjiuwen/harness/deep_agent.py#L1652)

Agent Core applies its first-token and idle-token timeouts to model streams. Reasoning, answer text and tool call fragments count as model progress. The host refreshes its transport idle timer when it receives data from the worker. During quiet steps, the worker sends a negotiated NDJSON heartbeat every ten seconds. These heartbeats only refresh the transport timer.

The Worker uses Agent Core's native abort for active model execution. A user cancellation immediately removes ordinary tool and model access. The execution's lease can still commit its cancelled checkpoint and final event while the Worker shuts down. The Worker falls back to cancelling its Python task when native abort cannot finish within its deadline.

The Agent Core state channel binds an ephemeral port on `127.0.0.1`. The Worker receives a short-lived grant for the active execution or model budget. The queue drains before the listener closes, and a resumed execution receives a fresh grant.

The SwarmChat AI colleague execution driver uses the same openJiuwen PersistentAgent APIs for execution and permission resumption. [JiuwenSwarm execution driver](https://github.com/openJiuwen-ai/jiuwenswarm/blob/4680e5914c5ecef743a13202af57d5985f9e2a26/jiuwenswarm/server/jiuwenmate/execution_driver.py#L89)

A tool rejected before dispatch can return a denied receipt without creating an action. This includes an invalid progress report. The host can still continue the task at the iteration limit. A denial on a prepared tool or an approval request blocks further automatic rounds for that attempt. Every new tool request goes through the same permission checks.

When native finalization has a separate tool-free answer and no continuation rounds remain, the last tool iteration stays available for a verified action. This applies to a single round even when no checkpoint exists. A private draft still requires the normal approval and delivery checks.

Private task checkpoints carry reported milestones separately from tool results. When the progress tool is available, two distinct successful actions observed at least a minute apart can trigger a reminder before the normal milestone count. The model decides whether there is a new finding to report. A replay retains its original observation time for this check. Automatic check-ins stay in the conversation. Progress acknowledgments consume no checkpoint receipt slots and do not reset repeated-work detection. A changed observation still breaks the loop.

The first milestone reminder after action results asks the model to check selection criteria, exclusions and the reference time for relative dates. For bulk changes it asks for evidence that each selected item qualifies and a lookup when a required field is missing. This shares the existing progress turn. During automatic continuation the Worker asks for verified search coverage and a resume point. When a checkpoint contains a returned page and a result handle, the Worker can suggest a targeted lookup through an available reader. These hints do not authorize actions or mark an outcome as verified.

For each carried receipt, the host keeps dispatch status (`ok`) separate from explicit errors in the full JSON response (`reportedFailure`). The Worker presents dispatch status as `returned` to the model. An absent error flag gives no guarantee of success. A batch that failed partway through needs a state check before any missing changes can be retried. The flag has no effect on access to the original result, approvals or retry policy.

Queued jobs keep their IDs after restart. The server resumes a dispatched attempt when it has a committed result or a compatible checkpoint. If the API restarts during a stream and the attempt has neither, the server records the interruption, clears the preview, and keeps both events available to the SDK from its prior cursor. After committing that state, startup asks the Worker to cancel the original execution ID. A process-local continuation becomes unavailable when its worker exits. A write or desktop operation with an unknown result is recorded for verification. Inspect the external result before taking another action.

`runSummary` exposes an interrupted external write as `tool_outcome_unknown` with failure stage `tool`. Chat displays that the tool outcome needs verification. The original owner can replay an identical approval and recover its receipt. A completed run can also have pending group delivery receipts. The owner can retry those receipts after restart, and duplicate requests return the same published result. The SDK's live run feed exposes the updated delivery status. [Interrupted write test](../tests/st/persistent-agent.test.mjs) · [Concurrent approval and delivery test](../tests/st/handoff.test.mjs)

SQLite stores metadata, leases, messages, and events. Artifacts use separate byte storage with a digest. A desktop profile is stored in its own volume. See [operations](operations.md) for backups and [extensions](extensions.md) for alternative providers.

Recovery checks in PR CI open a v1 database with the current SDK, replay its persisted run and event cursor, and check access from a separate application. The storage migration tests restore a paused task into a profile with new memory and artifact providers and complete its original approval. When a replacement changes a tool contract or identity, the saved approval closes with `continuation_unavailable`. [Legacy data replay](../tests/st/headless.test.mjs) · [Storage migration](../tests/st/storage-migration.test.mjs) · [Provider compatibility](../tests/st/server-extension.test.mjs)

### Agent Core boundary checks

| Area | Runtime boundary and evidence |
| --- | --- |
| Execution and rollover | The Worker runs native streaming, suspension, continuation, and cancellation. The host checks permissions and records checkpoints, tool receipts, and terminal state. The default history profile’s `nativeWindowPlugin` test checks the archived window and counts actual tool invocations across the rollover. [Execution tests](../tests/st/persistent-agent.test.mjs) |
| Model, context, and budget | The host binds the model and authorized history. The Worker runs `FullCompactProcessor` under a scoped budget grant. The API stores summary source IDs and can use exact recent turns when the helper is denied. The regression checks that a blocked helper makes zero provider calls while the task still answers. [Context](../tests/st/context.test.mjs), [model selection](../tests/st/bot-profiles.test.mjs), and [usage](../tests/st/usage.test.mjs) |
| Memory | Per-Bot recall, provenance, opt-in capture, conflict updates, deletion, and revocation are exercised through the API. In-flight continuations recheck their selected memory before sending another prompt. [Memory tests](../tests/st/memory.test.mjs) |
| Scoped capabilities | Agent Core loads Skills, runs hooks, invokes MCP, accepts steering, and parses attachments through profile-selected services. Tests exercise Bot and application grants, approval and lifecycle checks, and authorized PDF, DOCX, and XLSX contents with real Worker processes. [Skills](../tests/st/skills.test.mjs), [hooks](../tests/st/run-hooks.test.mjs), [MCP](../tests/st/mcp.test.mjs), [steering](../tests/st/steering.test.mjs), and [attachments](../tests/st/attachment-reader.test.mjs) |

Required PR CI publishes the deterministic cases as `base-test-results`. The separate [DeepSeek workflow](../.github/workflows/deepseek.yml) verifies native compaction, memory capture and recall, budget limits, and granted tools against `deepseek-flash` when configured.

Adaptive reply pacing leaves history selection and memory ranking to the configured plugins for every private message. The headless benchmark records submit-to-first-SDK-delta distributions for greetings and follow-ups at 0, 1,000 and 10,000 saved notes.

### Memory deadlines

SQLite schema 72 adds a nullable UTC deadline to each Bot note. Existing
notes remain undated. The store filters expired rows before ranking, search
limits and page offsets. A deadline crossed between export pages invalidates
the cursor. Ordinary edits preserve the deadline. Expiration stops new
retrieval. It leaves revision history and stored data intact. Owners can
still delete an expired note by ID.

### Durable owner statements

With capture enabled the host uses Unicode sentence boundaries and rejects
oversized or credential-bearing turns before model review. A turn must fit
within 2,000 characters, five sentences and 400 characters per sentence.
All eligible statements, including questions and temporary exceptions, reach
the selected extractor together. This can increase helper calls and model
input compared with filtering first-person phrases on the host.

A private capture keeps its place across retries and restarts. The queue
also considers earlier unfinished runs, since their capture jobs appear
only at completion. Private writes wait across chats for the same Bot.
Group writes follow the owner's message order across recorders in the
same room. A long-running turn can delay later writes in that scope.
Steered turns and turns excluded by a learning pause do not hold up the
queue. The host checks eligibility again before saving.

For deepseek-flash on the supported DeepSeek and LLMBots endpoints,
the memory extractor and conflict checker request zero temperature.
This setting leaves chat generation unchanged. Provider results can
still vary.

Agent Core's native extractor classifies stable owner facts, preferences
and corrections. Both private and group classifiers consider the final
value for a corrected subject while retaining independent facts and
distinguishing temporary exceptions. When the private extractor selects
only part of a turn, the remaining helper call checks all sentences for
retention requests and stable facts.
Only selections confirmed by both passes can be saved. If the second
call is unavailable, the partial selection is discarded. A timeout on
the first call can instead use the second attempt for a shorter
classification of the same evidence. A rejected fragment is never
resubmitted in isolation. Only validated source positions can proceed to
conflict and revision checks. Natural-language opt-outs and uncertainty
depend on the model. Disable capture for a deterministic privacy boundary.
For Han queries the default lexical ranker requires a matching word or
character pair. In a private preference query, a topic match takes priority
over results matching only the generic preference term. Pinned notes and
independently sourced semantic matches remain eligible. Test with `tests/unit/memory-quality.test.mjs`.
The extractor can attach four short topic aliases to each selected original
sentence in the same model call. Only the exact source statement becomes
note text. Automatic revisions replace the previous aliases atomically.
