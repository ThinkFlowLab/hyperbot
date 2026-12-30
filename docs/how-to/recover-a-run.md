# Recover a run after a disconnect

Use the last fact your client saved to decide what to do next. Start with the same deployment, application and user. A timeout tells you when the client stopped waiting. The server may already have accepted the operation.

| Last fact you have | First operation | What to retain |
| --- | --- | --- |
| Submission key, response lost | Replay the supported request with the original payload and key. | Returned run ID, or the original dispatch and steering receipt |
| Run ID | Read `runSummary(id)`. | State, current attempt and failure stage |
| Pending action | Reload `listActions(id)` before showing controls. | Exact pending action ID and intended decision |
| A saved reply or artifact | Check the task files and any group delivery receipts. | Artifact ID, delivery ID and published message ID if present |

## Read the current state

In Chat open **Task details** on the original task. For a personal CLI task use `pnpm bot --resume <run-id>`. For a Node application, save the following as `inspect-run.mjs` in the built checkout root. Run it with the original run owner's application credential in `HYPERBOT_APP_TOKEN` and the API address in `HYPERBOT_API_URL`.

```js
import { HyperbotClient } from "./packages/sdk/dist/index.js";

const id = process.argv[2];
if (!id) throw new Error("Usage: node inspect-run.mjs RUN_ID");
const client = new HyperbotClient(process.env.HYPERBOT_API_URL, process.env.HYPERBOT_APP_TOKEN);
const summary = await client.runSummary(id);
const { run, failureStage } = summary;
console.log({ id, state: run.state, attempt: run.attempt ?? 0, failureStage, error: run.error });
if (run.state === "waiting_user") {
  for (const { id, kind, status } of await client.listActions(run.id)) {
    console.log({ actionId: id, kind, status });
  }
}
if (run.state === "succeeded") {
  for (const file of await client.listArtifacts(run.id)) {
    console.log({ artifactId: file.id });
  }
  if (run.groupId) {
    for (const item of await client.listResultDeliveries(run.id)) {
      console.log({ deliveryId: item.id, status: item.status, artifactId: item.artifactId });
    }
  }
}
```

Run `node inspect-run.mjs RUN_ID` with the actual ID. The script reads records without printing prompts, result contents or action arguments. The records can change between calls. Refresh before taking action.

| Current state | Next step |
| --- | --- |
| `queued` | Check queue capacity with the operator if many tasks are waiting. Continue following this ID. |
| `running` | Reconnect to the event stream. A preview may change as tools run. |
| `waiting_user` | Open **Needs attention**. Inspect the proposed operation, answer the question or handle the requested takeover. |
| `waiting_computer` | Check [desktop capacity](../computers.md) and continue tracking the task. |
| `waiting_child` | Inspect the handoff or `listSubagents(id)`. A child may have its own pending action. |
| `succeeded` | Read `run.output` and the task files. Check group publication separately. |
| `failed` or `interrupted` | Read `failureStage`, `run.error`, [model diagnostics](../api.md#model-failure-diagnostics) and completed tool effects before choosing a retry. |
| `cancelled` | Stop the progress indicator. Check for files or external effects that completed before cancellation. |

## Restore the right stream

For a single run, resume `client.events(run.id, lastProcessedId, signal)`. Use zero for a new stream. Apply each event before saving its ID. Make applying an event twice harmless, for example by indexing it by run ID and event ID.

For a conversation, load `conversationRunSnapshot(chat.id)` and use **that snapshot's cursor** with its matching stream. A run cursor cannot mark your position in the conversation, group or action inbox. See the [snapshot example](../sdk-guide.md#stream-progress-reconnect-and-finish).

When a client aborts its wait, keep the run ID. If the user explicitly requests a stop, pass the attempt they saw to `cancelRun`. If a newer attempt is active, show it before asking for another decision.

## Recover an approval

Suppose the user approved `handover.md` and the connection dropped before the acknowledgement.

1. Reload the original run and its actions. If the same request remains pending, show its current arguments and ask the user to confirm the decision for that action.
2. If the action is gone, check the run and tool history. A later request needs its own review, even when it names the same file.
3. If the file exists, download the saved artifact. Replay the [reviewed-file exercise](../sdk-first-app.md#recover-the-original-task) with its printed key to try this behavior.
4. For an external write with an unknown outcome, inspect the destination before trying again. A request key for the Hyperbot submission does not establish what a third-party service committed.

## Find a missing result

In a private chat, inspect `listArtifacts(run.id)` and use `downloadArtifact(file.id)` for the intended file. A model may finish with text after a denied tool call. Check the tool outcome if no artifact exists.

For local **group** publication, the run owner can use `listResultDeliveries(run.id)`. A reply and a file may each have a receipt. An empty list means there are no saved receipts for this run. Check the actual producing Bot's run, especially after a handoff.

| Receipt or response | Action |
| --- | --- |
| `published` | Open the existing `messageId`. |
| `pending` | After confirming the destination and selected delivery, call `retryResultDelivery(run.id, deliveryId)` once. Inspect the returned status. It can still be `pending`. |
| `409 delivery_destination_unavailable` | Restore access to the original destination and recheck the receipt. |
| `503 artifact_content_unavailable` | Verify the original stored file is available and intact before retrying publication. |

Retrying a publication uses the saved output. If its response disappears, list receipts again. See [the Python example](../api.md#retry-group-delivery-from-python) for the same operation. External channel callbacks have their own delivery records.
