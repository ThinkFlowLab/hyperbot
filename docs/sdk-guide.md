# TypeScript SDK guide

Use `@hyperbot/sdk` to connect a trusted application process to the Hyperbot HTTP API and server-sent event streams. This guide follows the lifecycle of a Bot from configuration to result delivery. For a first integration, run the [standalone conversation example](sdk-first-app.md). For exact parameter types, optional arguments and overloads, use the [generated method reference](sdk-reference.md) and [wire contracts](../packages/contracts/src/index.ts).

## Install the client

Use Node.js 24. If your server runs from source, [pack both client packages from the same checkout](sdk-first-app.md#approve-a-file-and-recover-a-lost-response). For a published release, download the SDK and matching contracts package into your client project.

```sh
gh release download v0.0.5 --repo ThinkFlowLab/hyperbot --pattern 'hyperbot-sdk-*.tgz' --pattern 'hyperbot-contracts-*.tgz'
```

Add the local dependency override to your project's `pnpm-workspace.yaml`. Merge it with existing overrides in an established workspace.

```yaml
overrides:
  "@hyperbot/contracts": "file:./hyperbot-contracts-0.0.5.tgz"
```

```sh
pnpm add ./hyperbot-sdk-0.0.5.tgz ./hyperbot-contracts-0.0.5.tgz
```

## Authenticate and inspect the deployment

Issue an [application credential](getting-started.md#register-a-browser-application) for the application, user and scopes that need access. Store it in the application's trusted process. A browser frontend can sign in to that process with its own session. Provider keys and the Composio project key belong on the Hyperbot server.

```ts
import { HyperbotClient } from "@hyperbot/sdk";

const client = new HyperbotClient(apiUrl, appCredential);
const user = await client.currentUser();
const capabilities = await client.capabilities();
```

Application credentials can inspect identity and capabilities. `client.health()` calls the owner-only `GET /v1/health` route and throws `HyperbotHttpError` with status `403` and code `owner_required` for an application credential. Use the [public readiness probe](reference/launchers.md#check-the-running-api) to check a service.

Supply the third argument `{ origin }` if the registered application uses an origin allowlist. Check deployment capabilities before rendering feature controls. To determine which tools an individual Bot can use, also inspect its tool settings, active connections and grants. Execution can still require an approval for the specific request.

## Bot instructions and model selection

```ts
const bot = await client.createBot("Atlas", "Write short release notes and cite the source of each change.");
const profile = await client.getBot(bot.id);
await client.updateBot(bot.id, {
  instructions: "Group changes by user impact. Ask for the version if it is missing.",
  expectedVersion: profile.profileVersion,
});
const chat = await client.createConversation(bot.id);
```

To use a [local harness](api.md#local-agent-harnesses), select its ID before creating the Bot.
Check availability so a missing selection cannot create a built-in Bot by accident.

```ts
const { localHarnesses } = await client.capabilities();
const codex = localHarnesses?.find(item => item.id === "codex" && item.available);
if (!codex) throw new Error("Put codex on the Hyperbot server PATH");
const reviewer = await client.createBot("Reviewer", "Review text for clarity.", {
  harnessId: codex.id, idempotencyKey: crypto.randomUUID(),
});
```

Reuse the same conversation to resume the local session. To [exchange files](getting-started.md#sending-and-receiving-files)
with the Bot, use the standard message and artifact methods.

```ts
const chat = await client.createConversation(reviewer.id);
const brief = await client.uploadArtifact("brief.txt", new Blob(["Offer mint tea."]), crypto.randomUUID());
const { runs } = await client.postMessage(chat.id, {
  input: "Edit the brief and return a downloadable report.md", artifactIds: [brief.id],
}, crypto.randomUUID());
const result = await client.waitForRun(runs[0].id);
for (const file of await client.listArtifacts(result.id)) {
  const blob = await (await client.downloadArtifact(file.id)).blob();
  console.log(file.name, blob.size);
}
```

Local Bots use Hyperbot’s [saved notes](getting-started.md#what-a-local-bot-remembers).
Call `client.listGroups({ botId: reviewer.id })` for eligible group audiences.
Automatic capture requires per-Bot opt-in and only processes private messages.

Bot instructions customize behavior. Agent Core and the runtime supply context, tool descriptions and access checks. Use `listModels()` to find available IDs. Pass `modelId` to `updateBot` to select one or `null` to inherit the deployment default. After a version conflict, read the current profile and reconcile edits before writing. Inspect the model bound to a particular execution through its run context.

### Route work by complexity

The [quote example](../examples/quote-routing.mjs) selects between two
operator-configured Bots using a structured request. One amount goes to
`deepseek-flash`. Multiple amounts request a comparison from `deepseek-pro`.
The application profile's native adaptive reply policy disables thinking
for the short extraction and enables it for the comparison. Model support
depends on the provider.

```js
import { submitQuotes } from "./examples/quote-routing.mjs";

const routes = { single: singleBot.id, comparison: comparisonBot.id };
const run = await submitQuotes(client, routes, [530, 211, 362], submissionKey);
```

Use dedicated Bots with equivalent data permissions and no external tools.
Keep their profiles stable. Discovery and submission are separate operations,
so enforce model restrictions at the host. Persist the chosen route, request
and key together for retries. Run `node --test tests/st/quote-routing.test.mjs`
after building to check selection and replay against a local provider. The
fixture verifies request settings and model attribution. It cannot establish
live answer quality or cost savings.

### Check a quote with a separate Bot

After the quote run succeeds, use the [review example](../examples/quote-review.mjs)
with a dedicated private reviewer. Store the route IDs, original prices and
author run ID in the authenticated application. Keep the reviewer fixed for
replay and authorize both Bots for the same data. Use no external tools,
shared notes or unrelated memory. The host enforces access at each request.

```js
import { reviewQuotes } from "./examples/quote-review.mjs";

const decision = await reviewQuotes(client, { ...routes, reviewer: reviewer.id },
  [530, 211, 362], run.id, AbortSignal.timeout(60_000));
if (decision.accepted) console.log(decision.cents);
```

The reviewer gets the prices in a fresh run. The application compares each
answer to the exact minimum and withholds the amount on disagreement.
Use `runUsage` with each returned ID for separate receipts. With a fixture
provider, `node --test tests/st/quote-review.test.mjs` checks a cold restart,
self-review, shares and two agreeing wrong answers. A separate Bot does
not guarantee a different provider or independent human judgment.

## Control trusted host work

Use a distinct external ID per task and a stable queue ID per session. A later request joins the queue independently of updates to the current task.

```ts
const first = await client.queueHostExecution(request, sessionId);
const next = await client.queueHostExecution(followUp, sessionId);
const receipt = await client.steerHostExecution(first.externalId, correction, key, first.run.attempt ?? 0);
const updates = await client.hostExecutionSteering(first.externalId, receipt.attempt);
const withdrawn = await client.withdrawHostExecution(next.externalId, next.run.attempt ?? 0);
```

Check the returned run state before treating a withdrawal as successful. Keep observing the original execution after steering. See [host controls](api.md#trusted-host-execution) for scope and delivery guarantees.

## Submit work and steer an active run

| Method | Use it when… | Result |
| --- | --- | --- |
| `sendMessage(chat.id, input, key)` | You need a text turn in a known private conversation. | One `Run` |
| `postMessage(chat.id, message, key)` | Your composer supports attachments, quotes or steering. | A `MessageDispatch` with the stored message, runs and an optional steering receipt |
| `createRun(bot.id, input, key, options?)` | Your application creates a task directly, optionally with a conversation or attachments. | One `Run` |
| `controlConversation(chat.id, "status", key)` | Read the current task’s status without calling the model. Use `"cancel"` to stop it. | A `MessageDispatch` with a stored reply |
| `steerRun(run.id, text, key, attempt)` | The operator targets a known active attempt. | A `RunSteeringReceipt` |
| `postGroupMessage(group.id, message, key)` | A member posts to a group or requests a handoff. | A `GroupDispatch` |

Generate an idempotency key once per user action and persist it before submitting. If the response is lost, retry the same operation with the same payload and key. Generate a fresh key for a new message.

In a private chat, Enter normally steers active work. When one open-ended question is pending, Chat sends its `answerToActionId` with the answer so the same task resumes. Use **Queue** for a separate turn. The SDK equivalent is `postMessage(chat.id, { input, steerIfActive: false, answerToActionId: null }, key)`. **Remove from queue** calls `cancelRun(run.id, run.attempt, { onlyIfQueued: true })`. **Edit queued message** withdraws it and restores the draft for resubmission. Cancelled runs remain in history.

For **Steer**, pass `steerIfActive: true` on a text message. The service checks the active conversation, eligibility, grants, quotes and attachments. A returned steering receipt belongs to the original run. When steering interrupts a model request, keep observing that run. Clear the previous preview on a `run.output_changed` event with a null delta and render the revised reply as it arrives. If the response contains new runs, track those IDs instead. A `pending` receipt records submission; query `runSteering(run.id)` to check subsequent receipt by the Worker.

### Controls in a custom client

Bind a status button to `client.controlConversation(chat.id, "status", key)`. Use a separate button for cancellation. To cancel a particular run, use its run ID. Send every message from your text field as `input`, including `/stop`. The SDK no longer exports `parseChatCommand`.

For groups, check `(await client.groupChat(group.id)).structuredAudience` before enabling the new controls. Map the selected users to Bot member IDs. A typed or pasted name grants no authority. The standard profile defaults to one speaker when automatic replies are enabled. Choose `audience: "all"` for a broadcast or `audience: "collaborate"` for model-led invitations and delegation. Use a fresh key when changing recipients. See [group turns](api.md#group-turns) for replay and membership rules.

For a new request, use [reply options](api.md) to set reasoning effort and progress. The same fields work in a group. To choose the public speakers yourself, supply IDs and the reply order. A Bot’s text alone never invites another speaker.

```ts
await client.postGroupMessage(group.id, {
  input: "Draft the note, then review it.",
  audience: "selected",
  mentionedBotIds: [writer.id, reviewer.id],
  replyMode: "sequential",
  replyOptions: { toolMode: "text", progress: { mode: "off" } },
}, key)
```

## Stream progress, reconnect and finish

For a command-line client, `waitForRun(run.id, onEvent, signal)` provides bounded reconnection on transient errors.
To resume after restarting your client, pass the last processed event ID for the same run as the fourth argument.
The cursor defaults to zero and must be a nonnegative safe integer. The callback receives only later events.
If the connection closes inside an event, even during final replay, `waitForRun` reconnects
from the last complete event. After three retries without progress, an unfinished frame
raises `HyperbotHttpError` with code `incomplete_event`. A run event or snapshot for
a different run raises `invalid_response`. Check the server and saved run ID before retrying.

```ts
const completed = await client.waitForRun(run.id, event => {
  renderProgress(event);
  saveCursor(run.id, event.id);
}, signal, loadCursor(run.id) ?? 0);
```

These application helpers run synchronously. If your handler must await storage, use
`for await` with `client.events(run.id, cursor, signal)`. Save the cursor after processing
each event and handle replays if the client stops before saving. Keep cursors separate
by deployment, identity, run and stream. Resuming observation leaves the original run
and any pending approval unchanged.

The raw event iterators, including `conversationEvents` and `actionEvents`, raise
`HyperbotHttpError` with code `incomplete_event` if the response ends inside a data frame.
Keep the complete events already processed. Reopen that stream from its own last
committed cursor, even when the interruption occurred inside a UTF-8 character.
If no complete event arrived, reuse the starting cursor.

For a conversation view, fetch a snapshot and subscribe from the matching cursor.

```ts
const snapshot = await client.conversationRunSnapshot(chat.id);
renderRuns(snapshot.runs);
for await (const event of client.conversationEvents(chat.id, snapshot.eventCursor, signal)) {
  await applyEvent(event);
  saveCursor(chat.id, event.id);
}
```

Here, `renderRuns`, `applyEvent` and `saveCursor` belong to the client application. Commit each cursor after applying the event. Keep separate cursors for conversation, group and action streams. Render `run.output_changed` as a preview. On completion reconcile the bubble with durable `Run.output` using the run ID. For execution diagnostics, consult `executionEvents`, `runSummary` and `runUsage`.

| Run state | Client behavior |
| --- | --- |
| `queued`, `running` | Show progress and offer supported steering or cancellation. |
| `waiting_user` | Read `listActions(run.id)` or subscribe to `actionInbox`. Present the actual question or proposed operation. |
| `waiting_computer`, `waiting_child` | Show the pending resource or child and continue tracking the original run. |
| `succeeded` | Render the stored answer and retrieve its visible artifacts and deliveries. |
| `failed`, `interrupted`, `cancelled` | Retain the conversation and inspect the run summary before offering recovery. |

For a clarification use `resolveAction(id, { decision: "answer", text })`. For an approval submit the user's `approve` or `deny` decision. Resume observing the same run after the decision. Aborting a local `AbortSignal` stops the client wait. Use `cancelRun` with the observed attempt when the user requests a server-side stop.

## Private specialists

The coordinator uses the [Bot model](#bot-instructions-and-model-selection).
To route specialists separately, register this replacement in a profile extension
with the subagents feature enabled.

```ts
import { specialistModelsPlugin } from "@hyperbot/subagents";

export default {
  apiVersion: 1, id: "model-routing", version: "1",
  plugins: [specialistModelsPlugin({ specialist: "worker-small", review: "review-large" })],
};
```

For both spawn and fork, a research or review override takes priority over
`specialist`. If the selected ID is missing or unavailable in the model catalog,
the child inherits the coordinator's model. The host saves the choice with the
child at creation. Later catalog changes and restarts preserve that binding.
Inspect `(await client.runUsage(root.id)).byModel` for the combined breakdown.

The [stock rule extension](../examples/stock-rule-plugin.mjs) routes research
to `stock-reader` and review to `stock-reviewer`. It also gives the coordinator
a read-only boundary test for a declarative rule. No generated code runs and
the example places no orders.

After `pnpm build`, run `node --test tests/st/stock-specialists.test.mjs`. Two
readers supply the reorder point and pack size. The host rejects a third
active child. The coordinator waits, tests an incorrect rule that orders at
five units, corrects it and requests a fresh review. Specialists cannot
delegate again or run the coordinator's test. Only the final rule appears
in chat. After restart, expect ten coordinator calls, two reader calls
and one reviewer call. The local provider scripts each decision. This
checks routing and accounting without measuring live model quality.

To separate participants using the same model, inspect the
[run usage breakdown](api.md#model-usage-by-run) after completion.

```ts
const report = await client.runUsage(root.id);
const coordinator = report.byRun?.find(row => row.runId === root.id);
const specialists = report.byRun?.filter(row => row.runId !== root.id);
const tools = report.tools?.filter(row => row.started > 0);
```

Each model breakdown partitions the same totals. Count tokens once and
keep tool execution times separate.

For a private chat, query the [conversation cache report](api.md#cache-measurements)
with the conversation ID. The default interval starts on the first day of
the current UTC month. Python clients can call
`await client.conversation_usage(conversation_id)`.

```ts
const { cache } = await client.usage({ conversationId: chat.id });
if (cache) {
  console.log(cache.measuredCalls, cache.calls, cache.hitRatio);
  console.table(cache.byModelPurpose);
  console.log(cache.changes);
}
```

The `personal` and `application` profiles let the model call `spawn_agent`, `fork_agent`, `list_agents`, `send_message`, `interrupt_agent` and `wait_agent` in private chat. The `minimal` profile disables specialists and previous-session search. Operators can also disable `subagents` or `session-search` independently.

A spawned specialist receives a standalone assignment. Set `artifact_ids` to pass selected authorized inputs or files produced by the current task. Private intermediate files and unrelated runs are excluded. Include any required identifiers, inputs and output format in the task. Use a fork when the specialist also needs completed turns from the parent conversation.

```ts
const root = await client.sendMessage(conversation.id,
  "Use a research specialist and a review specialist. Compare their findings and report gaps.",
  crypto.randomUUID());
const final = await client.waitForRun(root.id, undefined, signal);
const specialists = await client.listSubagents(root.id);
for (const child of specialists) {
  console.log(child.name, child.role, child.state);
}
console.log(final.output);
```

The model chooses whether to delegate. To observe work in progress, call `listSubagents(root.id)` when the parent reports `waiting_child`. Each record includes `id`, `name`, `role`, `mode`, `state`, `output` and `error`. Use `client.events(child.id)` for event replay, `client.steerRun(child.id, text, key)` for an instruction, or `client.cancelRun(child.id)` to stop one specialist. `runUsage(root.id)` includes child calls. Avoid adding child usage a second time.

## Memory and context

To create a temporary private note, use the dedicated endpoint. The server
checks the deadline against its own clock. [Expiration](api.md#temporary-bot-memories)
limits future recall and does not erase previous messages.

```ts
const expiresAt = new Date(Date.now() + 3_600_000).toISOString();
const temporary = await client.addExpiringMemory(bot.id, "Use the draft agenda.", expiresAt);
```

To save every active note, call `exportMemories` as the Bot owner. The SDK
collects all [export pages](api.md#bot-memory-export) before returning.
If the Bot's notes change during export, retry the entire call. The file
contains private and shared notes. Keep it in a private directory.

```ts
import { writeFile } from "node:fs/promises";

const notes = await client.exportMemories(bot.id);
await writeFile("notes.json", JSON.stringify(notes, null, 2), { mode: 0o600, flag: "wx" });
```

Chat checks **Learn preferences** for new private built-in Bots when capture is installed. Existing Bots retain their policy. In the SDK use `createBot(name, instructions, { personalCapture: true })` for the same behavior. The personal default stops on group membership, sharing or global opt-out. Passing false explicitly excludes a Bot. Omitting it inherits the owner setting. Keep this field stable on idempotent retries.

Use `setMemoryUse(bot.id, false)` to pause Bot recall, history search and capture without discarding notes. Check `memoryUse(bot.id)` before resuming. Direct owner management and current conversation context remain available. This cannot retract context already sent to a model.

`addMemory`, `listMemories`, `updateMemory`, `deleteMemory` and `memoryHistory` manage Bot-owned notes. Supply `expectedVersion` when editing concurrently. Use `setMemoryCapture(bot.id, true)` to enable extraction for that Bot. An authorized Bot can actively recall notes with `search_bot_memory`. Group requests only receive notes eligible for the shared context.

In an owner’s private conversation `read_bot_memory` returns the current note and its revision provenance. By default `search_sessions` searches earlier private conversations of the same caller, application and Bot. It cannot search another Bot by supplying a conversation ID.

- Start with a literal `query`. The first page prioritizes the best matching turn from each conversation. Repeat the same search with `next_offset` as `offset` while more matches remain. The default `limit` is 12. The response may contain fewer turns to fit the tool budget. Narrow the date range if more than 100 literal matches exist.
- Pass a returned `session` alone to browse that conversation from newest to oldest, or add a `query` to search within it. If all phrases miss, Agent Core may rank related excerpts using up to six index terms shared across the query and its alternatives. This also covers phrases written without spaces in Chinese. Verify partial matches and clipped previews in the original turn.
- When a hit refers to a nearby turn, pass its `session` and its turn `id` as `around`. The first result is the hit, followed by neighbors at increasing distance, older first at each distance. Use `limit` and `offset` for paging. This lookup uses the bounded prior-chat timeline. An unavailable anchor, a scope mismatch or additional search filters return no turns.
- To recover a detail missing from the current chat after compaction, use `scope: "current"` on both `search_sessions` and `read_session_turn`. Current-chat and tool timeline searches retain the five-result limit. Original reads return up to 4,000 Unicode code points per side. Continue with the same ID and scope, passing the read result's `next_offset` as `offset` until absent.

These tools require conversation history and local tools.

Use a stable fact key and an ISO UTC timestamp when a fact has a lifecycle.
Include the current version on every update. The original audience stays fixed.

```js
const fact = { key: "office", state: "planned", effectiveAt: "2030-01-01T00:00:00.000Z" };
const note = await client.addMemory(bot.id, "Move to Lisbon", { fact, tags: ["travel"] });
await client.updateMemory(bot.id, note.id, {
  expectedVersion: note.version, text: "Office in Lisbon",
  fact: { ...fact, state: "current", effectiveAt: new Date().toISOString() },
});
await client.addMemory(bot.id, "Weekly demo on Friday", { groupId: group.id });
```

For a saved preference missing from the current context, the Worker prompts the Bot to search its notes first and narrow unrelated results using a distinctive term. An older conversation may contain a superseded preference.

Use `runContext(run.id, attempt)` to inspect the selected history, compaction policy and recalled notes for an attempt. Applications providing their own history should follow the [trusted host execution contract](api.md#trusted-host-execution).

### Private Bot preferences

The human owner can set one preference for private Bots within the signed-in
application. Capture extracts separate Bot notes. It never writes the shared
preference. Use the [owner policy](api.md#owner-memory) to pause capture
without deleting existing notes.

Pass `preferenceBotIds: [bot.id]` to `updateOwnerMemory` for a shared preference
limited to selected owned private Bots (at most 100). An empty array pauses sharing.
Use `null` for all private Bots. Omission retains the current audience. Eligibility
is rechecked when a task resumes. Group membership and Bot sharing always disqualify
the recipient. Other notes remain independent.

```ts
await client.updateOwnerMemory({ capture: true, preference: "Use metric units." });
await client.setMemoryCapture(bot.id, false); // Exclude one Bot from capture.
await client.updateOwnerMemory({ preference: "" }); // Remove the shared text.
```

### Location access

In Chat, open **Settings → Profile → Location**. Enter a place or click
**Use my current location** once. The latter saves coordinates and accuracy.
A browser denial leaves the previous grant unchanged. The SDK can use a
manual place without any browser permission.

```ts
await client.setBotLocation(bot.id, { source: "manual", place: "Lisbon" });
const saved = await client.botLocation(bot.id);
await client.setBotLocation(bot.id, null); // Revoke future access.
```

The [location grant](api.md#saved-location) belongs to this Bot, owner and
application. The read-only tool returns saved data. Scheduled work cannot
prompt the browser, and group runs do not inherit private location access.

## Files and delivery

```ts
import { randomUUID } from "node:crypto";

const file = await client.uploadArtifact("brief.txt", new Blob(["Q4 priorities"], { type: "text/plain" }), randomUUID());
const message = { input: "Summarize the attached brief.", artifactIds: [file.id] };
const dispatch = await client.postMessage(chat.id, message, randomUUID());
const run = dispatch.runs[0];
if (run) {
  const done = await client.waitForRun(run.id, undefined, signal);
  if (done.state === "succeeded") console.log(done.output);
}
```

Attach the returned file ID to the intended message. Check the selected model's image-input support when sending images. To use a file referenced by an earlier message, explicitly include its authorized attachment ID. `listArtifacts(run.id)` enumerates visible results. `downloadArtifact(id)` returns a standard `Response`; use `arrayBuffer()` for binary content. If execution succeeded but delivery failed, inspect `listResultDeliveries` and retry the pending delivery using its receipt.

## Integrate additional capabilities

| Capability | Integration sequence |
| --- | --- |
| Automatic teams | Check for `automatic-teams`, call `createAutomaticTeam(name, homeBotId, key)` and mention Home with `postGroupMessage`. Read the updated roster after delegation via `listGroupMembers`. [Owner and reuse rules](api.md#groups-and-handoffs) |
| Groups and handoff | With the application profile, call `createGroup`, `addGroupMember` and `postGroupMessage`. Specify `mentionedBotIds` for direct mentions or `handoffBotId` for an intended recipient. Synchronize with `groupChat` and `groupEvents`. [Routing rules](api.md#groups-and-handoffs) |
| Group settings | Check for `group-settings` and read `groupSettings(id)`. Owners can rename a group with `updateGroupSettings(id, { name })` and pause learning with `{ learningEnabled: false }` when available. Pass `includeSettings: true` to `groupEvents` for live updates. [Group settings](api.md#group-settings) |
| Connected apps | Use `connectorToolkits` to find a toolkit and `connectToolkit` to obtain an authorization link. After the user connects, verify `connectionLinkStatus` and inspect `listConnections` for automatic private access. For group reads, intersect `readTools` with `listConnectionTools` and pass `readOnly: true` to `grantConnection`. The host checks account, tool and group scope. [Connector setup](automation.md) |
| Schedules and webhooks | Select a permitted `automationDestinations` entry. Use `createSchedule` or `createWebhook`, then query `scheduleHistory` or `webhookHistory`. Specify the local time and IANA time zone for schedules. [Automation guide](automation.md) |
| Persistent Computer | Check `botComputer` and call `wakeComputer` when needed. Use `computerFrame` to observe it. Use a short-lived lease from `takeOverComputer` for input, then `returnComputer` to resume the pending run. [Computer guide](computers.md) |
| Host-owned execution | Submit the versioned task with `submitHostExecution` and observe `hostExecutionEvents`. For host-owned tools, claim the request with `claimHostTool` and complete it with `resolveHostTool`. Retain the original execution ID and expected attempt on retry. [Host example](../examples/trusted-host/README.md) |

## Handle failures

For a working diagnostic client and a lost-response walkthrough, see [Recover a run](how-to/recover-a-run.md).

A successful HTTP request can return a failed run. Read `const run = await client.getRun(runId)`
and use `run.error` for recovery logic. For `execution_failed`, show a hint
from [`run.lastModelFailure`](api.md#model-failure-diagnostics) when present.
Keep a generic fallback and inspect completed actions before repeating a write.

Handle failures of the HTTP request separately.

```ts
import { HyperbotHttpError } from "@hyperbot/sdk";

try {
  await client.getRun(runId);
} catch (error) {
  if (error instanceof HyperbotHttpError) {
    console.error(error.status, error.code, error.feature);
  } else {
    throw error;
  }
}
```

Branch on the stable error code when handling revoked access, an unavailable feature or a stale version. Network failures and local cancellation can surface as other exceptions. If a write's outcome is unknown, reconcile it using its original key or saved run ID. See [Errors and recovery](errors.md) for deployment, tool and delivery failures. The [first application tutorial](sdk-first-app.md) includes complete client initialization and a working completion check.

## Conversation constraints

Send a single line in a human chat message to keep an instruction or question
active beyond the recent history window. A key uses lowercase letters, digits,
underscores or hyphens, starts with a letter and has at most 32 characters.

```text
/constraint format: Answer in CSV
/correction format: Use TSV instead
/question deadline: Which Friday?
/resolve deadline: Confirmed for this week
```

Reusing a key supersedes its previous entry. Resolve it with a reason to end
it. The ledger uses original messages and acknowledged private steering as
its durable record. Entries stay within the sender, application and conversation.
Private specialists inherit the parent's scope. Group handoffs use shared chat
messages only. Automations and service accounts cannot create ledger entries.

The host snapshots whole entries, newest first, within 500 UTF-8 bytes and the
remaining request capacity. Keep entries short. These are user instructions
and cannot authorize tools or change execution permissions.
