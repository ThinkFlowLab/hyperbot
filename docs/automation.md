# Automation and integrations

Schedules, webhook deliveries, and Composio events all enter the regular run queue. Configure the executing bot, instruction, and destination on the rule. Use `automationDestinations(botId)` to list eligible private conversations and groups.

Leave the destination unset to keep results in the task. Set `conversationId` to deliver to a private chat owned by the same user and bot. Set `groupId` to deliver in a group and optionally add a `handoffBotId` from that group. The server validates the destination on submission and again before execution and delivery. Event payload fields are data. The rule determines the instruction, bot, and destination.

## Schedules

```ts
const schedule = await client.createSchedule({
  name: "Weekday briefing",
  botId: scout.id,
  groupId: group.id,
  handoffBotId: writer.id,
  instruction: "Prepare the daily release briefing.",
  startAtLocal: "2030-01-07T09:00",
  timeZone: "Asia/Shanghai",
  cadence: "weekdays",
}, randomUUID());

await client.runScheduleNow(schedule.id, randomUUID());
```

Choose `once`, `daily`, `weekdays`, or `weekly`. The local start time uses an IANA time zone. For a repeated hour during daylight saving transitions, Hyperbot uses the earlier instant. For a skipped time, it advances to the next valid local time. The API returns `nextRunAt` in UTC.

Use `setScheduleEnabled` to pause or resume and `scheduleHistory` for recent occurrences. The scheduler skips missed occurrences during downtime and avoids overlapping runs for the same schedule. An idempotency key on creation or **Run now** recovers the original rule or occurrence if a response is lost.

### Read connected apps on a schedule

In **Automations → Schedules**, create or edit a schedule and choose a private conversation in **Deliver to**. Select only the apps needed under **Connected apps**. When a Bot proposes a schedule in chat, review the app names on its approval card. These permissions apply to future runs of that schedule. Existing schedules start without added app access.

For example, when both mail accounts are connected, grant reads to an existing private schedule and test delivery in the original conversation.

```ts
await client.updateSchedule(privateSchedule.id, { readApps: ["gmail", "outlook"] }, randomUUID());
await client.runScheduleNow(privateSchedule.id, randomUUID());
```

The host binds each app to its current account. It verifies the action schema and read-only classification before a dynamic read. A write or unclassified action still needs its own approval. Explicit Bot restrictions remain in force. The schedule cannot start a new login.

If an account is disconnected or ambiguous, the run history shows **Authorization revoked**. Reconnect the account, edit the schedule, review the selection and save again. Clear the selection or pass `readApps: []` to revoke the additional access. Changing the selection cannot add permissions to an already queued run. Group, standalone and webhook runs do not inherit this access.

### Follow-ups from a conversation

The default, personal, and full-local profiles load `conversationSchedulesPlugin` without `botIds` when schedules and local tools are enabled. Any Bot whose tool grants enable `schedule_follow_up` can then propose a follow-up. The personal launcher grants it to a new Bot, and the full-local launcher enables it on its Bot. An existing personal Bot keeps its grants, so enable `schedule_follow_up` for it in the Bot tool settings. An extension that registers its own `conversation-schedules` plugin replaces this default.

To offer follow-ups only to specific Bots, add `conversationSchedulesPlugin` with their IDs to a profile with schedules and local tools enabled. Listed Bots can propose follow-ups without a `schedule_follow_up` grant.

```js
import { conversationSchedulesPlugin } from "@hyperbot/automation";

export default {
  apiVersion: 1, id: "chat-follow-ups", version: "1",
  plugins: [conversationSchedulesPlugin({ botIds: ["your-bot-id"] })],
};
```

Ask an enabled Bot to follow up once or on a recurring schedule. The approval card shows the instruction, local time, time zone, and cadence. After approval, the Bot's schedule and the tool receipt are saved in the same transaction. The schedule uses the current Bot and conversation or group. Manage it alongside other schedules. If a one-time follow-up comes due during downtime, the scheduler runs it once after restart. Application permissions and destination membership are checked again before the run and delivery. [OpenMausBot routine schedules and check-backs](https://github.com/milind-soni/OpenMausBot/blob/main/docs/routine-schedules.md#check-back-later)

The tool is available in interactive conversations initiated by the Bot owner. Scheduled runs, webhook runs, and delegated runs cannot use it to start another schedule. Extensions can replace the `automationServices.conversationSchedules` provider to supply their own durable schedule registration.

## Webhooks

```ts
const hook = await client.createWebhook({
  name: "Release notifications",
  botId: scout.id,
  instruction: "Summarize the release event.",
  payloadFields: ["reference", "status"],
  authentication: "hmac-sha256",
}, randomUUID());
```

Deliver an `application/json` body to `POST /v1/hooks/:id` with `X-Hyperbot-Event-Id`. Expose the receiver through HTTPS with your reverse proxy. Keep API management routes on the trusted side of the proxy.

| Mode | Request authentication |
| --- | --- |
| `hmac-sha256` | `X-Hyperbot-Timestamp` in Unix seconds, within five minutes of server time. `X-Hyperbot-Signature` is `v1=` followed by the lowercase hex HMAC-SHA256 of the timestamp, a newline, the event ID, a newline, and the exact body bytes, using the issued secret as the key. |
| `bearer` | `Authorization: Bearer <secret>`. Available when capabilities include `webhook-bearer`. |

To start a task only for successful releases, add
`condition: { field: "status", equals: "success" }` to the example.
The field must appear in `payloadFields`. The server compares a literal
top-level key and a nonempty string of up to 256 UTF-16 code units.
It does no trimming, case folding, type conversion or path traversal.

After authentication and destination checks, a valid new event with a
missing or unequal value returns `204`. It creates no run or delivery
receipt and leaves the event ID available. Accepted IDs retain the replay
and conflict rules below even if the changed payload fails the condition.
Changing a condition requires a new registration key.

A new matching or unconditional event returns `202` and a run ID. An authenticated replay of the same event ID and bytes returns `200` with that run. Different bytes under the same event ID return `409`. Use `webhookHistory` to inspect accepted events. Rotate the secret with `rotateWebhookSecret` or stop ingress with `disableWebhook`. The secret is issued only on creation or rotation. If a creation receipt is lost, replay the original creation key to recover the rule, then rotate its secret.

Use `rotateWebhookSecret(id, { idempotencyKey, replacement })` for retryable rotation when capabilities include `webhook-rotation-idempotency`. Generate 32 random bytes and encode them as 64 lowercase hex characters. Reuse the key and replacement until the rotation is confirmed. For HTTP, send the key in `Idempotency-Key` and the replacement in the JSON body. A later rotation supersedes an earlier receipt and returns `409` if it is replayed. Rotation receipts and bearer credentials are stored as digests.

## Composio

The server caches discovered tool names for five minutes per toolkit and authentication configuration. A static policy takes precedence. Disconnecting an account or revoking a grant takes effect independently of this cache.

Set `HYPERBOT_COMPOSIO_API_KEY` and `HYPERBOT_PUBLIC_URL` on the API process. Add a toolkit policy to pin allowed tools or configure event subscriptions. Expose `/v1/connections/callback` for account linking. To receive events, register `/v1/hooks/composio` in Composio and set `HYPERBOT_COMPOSIO_WEBHOOK_SECRET`. Use the authorization config ID from your Composio project.

```sh
export HYPERBOT_PUBLIC_URL='https://hyperbot.example.com'
export HYPERBOT_COMPOSIO_TOOLKITS='{"github":{"authConfigId":"ac_example","tools":{"GITHUB_GET_A_REPOSITORY":"read","GITHUB_CREATE_AN_ISSUE":"write"},"triggers":["GITHUB_COMMIT_EVENT"]}}'
```

1. Call `connectToolkit("github")` or use **Connected apps** in Chat. Open the authorization URL and use `connectionLinkStatus` to confirm the link belongs to the current session.
2. Call `grantConnection` for the bot and tool. For a repository, bind `owner` and `repo` in `fixedArguments`. A private grant is scoped to its owner. A group grant requires the group owner's selection and remains subject to each caller's access.
3. Call `createConnectorTrigger` with the connected account, event type, trigger configuration, and allowed payload fields. Use a stable creation key to recover a lost response. For an unknown outcome under a custom transport, confirm the remote subscription before retrying.
4. Use `listConnections`, `listConnectorTriggers`, and `connectorTriggerHistory` for status. To finish a failed remote revocation, repeat `revokeConnection` or `disableConnectorTrigger` with the original local ID. Revocation or disable takes effect locally immediately.

For GitHub automations, select **Manage** in **Connected apps** and expand the account’s access controls. Select a Bot and scope, then choose a preset. Issue comments post to the top-level issue or PR conversation. PR reviews and inline comments have a separate opt-in preset including changed-file lookup when available. Neither preset grants edit or delete access. Each button lists the operations actually available. Existing grants are preserved. For a single repository use **Advanced** to bind fixed arguments on an individual tool. For requests that need approval, check the operation, repository and exact arguments before selecting **Allow once**. After a partial failure check the grants list or retry to add only missing tools.

The receiver validates the original signed body and binding before enqueuing work. Delivery retries reuse an accepted run ID. Tool writes still require approval from an authorized operator.

If a provider trigger is reused for a new rule destination, Hyperbot records when the new binding takes effect. Events created before that binding can recover an existing receipt, but cannot start a new run at the new destination. Hyperbot uses the creation timestamp in the verified Composio payload for this check. [Composio event payloads](https://docs.composio.dev/docs/setting-up-triggers/subscribing-to-events)

## Retry and delivery

Operator retries reuse the run ID and keep the original event or schedule context. Use `retryAutomation(runId, key, expectedAttempt)` for eligible runs. If output already exists, retry its delivery. If external writes or computer inputs have already been sent and their outcome is uncertain, inspect the external state first. The runtime surfaces these cases without replaying the operation.

The history APIs can return the latest status with `{ includeLatest: true }`. A run can be successful with its group reply still pending. Use `listResultDeliveries` and `retryResultDelivery`, or open the corresponding task in Chat or the Workbench.

### Reproduce a delayed result

Run `pnpm build` and then `node --test --test-name-pattern="scheduled brief" tests/st/automation-conversations.test.mjs`. The [fixture](../tests/st/automation-conversations.test.mjs) advances only the schedule runner clock by about three days. It restarts the HTTP server and Agent Core Worker twice against one temporary database. A scheduled brief records a batch ID. A signed webhook supplies the count in a separate run in the same private conversation.

The first model attempt for the webhook fails. After restart the operator checks retry eligibility and sends the same retry key twice for attempt zero. The Worker uses the earlier brief and the allowed event field to prepare the file. Replaying the event and approval leaves one schedule occurrence, one webhook run at attempt one, one final reply and one downloadable file containing `A73 = 42`. The test uses local services and a fixture model. It measures neither wall-clock uptime nor third-party delivery.

## Application profile acceptance

- Group scenarios verify the selected Bot's reply identity and its visible context. A handoff limits the second Bot to the selected artifacts. After an interrupted publication, replay delivers one reply and one attachment to the initiating group. [Group routing](../apps/chat/test/advanced-product-group.e2e.mjs) · [Handoff and recovery](../tests/st/handoff.test.mjs)
- The conversational follow-up test approves a weekly schedule in `Asia/Shanghai` and advances the scheduler through two automatic occurrences. Each result appears in the proposing group with the same Bot identity. Removing and re-adding the Bot leaves a pending proposal closed. [Conversational schedules](../tests/st/conversation-schedules.test.mjs)
- Signed Webhook and simulated Composio requests reject invalid signatures. Concurrent retries of a valid delivery return the same run ID. Revoking a connection or grant stops affected queued work and prevents paused tools from executing. [Webhooks](../tests/st/webhooks.test.mjs) · [Composio](../tests/st/composio.test.mjs)

## Silent schedule checks

Install `scheduleChecksPlugin` from `@hyperbot/automation` in a profile with schedules. Use synchronous, trusted, read-only snapshots from a local cache. Refresh that cache outside the scheduling transaction. The program is a list of up to 25 source names. It cannot run arbitrary code, fetch a URL or invoke other Bot tools.

```ts
scheduleChecksPlugin(new Map([["issues", {
  effect: "read",
  granted: scope => scope.botId === botId && scope.userId === ownerId && !scope.groupId && !scope.appId,
  snapshot: () => latest ? { key: latest.id, prompt: "Review the new issue" } : false,
}]]));
await client.testScheduleCheck(schedule.id, ["issues"]);
// Only after the owner confirms the selected sources
await client.setScheduleCheck(schedule.id, ["issues"], true);
```

A preview leaves the cursor, counts and destination unchanged. Return false, null, undefined, an empty string or `{ wake: false, summary }` for a silent tick. True uses the scheduled instruction. A string or `{ prompt, key?, summary? }` wakes the destination. Use stable keys for deduplication across restarts. The cursor retains the last 64 keys within 64 KiB. After three consecutive errors, one alert is queued and automatic checks pause. Resume after repairing the source. **Run now** explicitly runs the original instruction.

In Chat, open **Automations**, find the schedule and expand **Silent check**. Select the permitted sources and choose **Test check**. Review the preview, confirm the change and choose **Save check**. Changing the selection clears confirmation. The summary shows checks and wakes. To restore prompt-only dispatch, clear all sources, approve and save.
