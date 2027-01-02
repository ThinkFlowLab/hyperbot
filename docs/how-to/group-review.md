# Review a draft with two Bots

Use a handoff when a reviewer needs to see a writer's draft. For independent answers, mention both Bots and choose **+ → Ask in parallel**. This example uses synthetic release facts so you can check that the reviewer notices an unsupported claim.

Start [Chat with `pnpm full`](../tutorials/chat-checklist.md#1-open-chat) or use a deployment with the application profile, group chat and handoffs. The person setting this up needs access to Bots and groups.

## Set up the room

1. Create two built-in Bots with **New Bot → Customize instructions & tools**. Select **None** under tool presets for this text exercise. Use distinct names.
2. Give **Writer** the instructions “Draft a short release notice. Include pending checks in the handoff.” Give **Reviewer** the instructions “Check each claim against the release facts. Return a corrected notice and one reason for the correction.”
3. Choose **+ → New group**, name it `Release review` and choose **Create group**. Open **Members** and use **Add Bot** and **Add** for each Bot. Check both names appear in the room before sending anything.

## Run a handoff

Type `@` and select **Writer** from the suggestions. Keep Writer as the only direct mention. Open **+** beside the message field and choose **Hand off to → Reviewer**.

> Draft a notice from these facts. REL-17 passed. REL-21 is still awaiting a reload test. The proposed headline is “All checks passed”. Include the headline and both facts in your handoff for review.

Open **Activity** or the Bot names below the message. Check that Writer ran first and Reviewer received the handoff. Look for a corrected final notice that keeps REL-21 pending. If the review is inaccurate, inspect the facts Writer passed along. The routing can succeed even when the model makes a factual mistake.

## Compare independent answers

In a new message, select both **Writer** and **Reviewer** with `@`. Chat normally asks them in selection order. Choose **+ → Ask in parallel** for this comparison.

> REL-17 passed and REL-21 is untested. Independently suggest one accurate headline.

Check the two runs under the same message. They can finish in either order. This is useful for comparing suggestions. Neither speaker needs the other's output.

| Intended behavior | Chat selection | SDK input to `postGroupMessage` |
| --- | --- | --- |
| One response | Mention Writer | `mentionedBotIds: [writer.id]` |
| Two responses in order | Mention Writer, then Reviewer | `mentionedBotIds: [writer.id, reviewer.id], replyMode: "sequential"` |
| Two independent responses | Mention both and choose **+ → Ask in parallel** | `mentionedBotIds: [writer.id, reviewer.id], replyMode: "parallel"` |
| Review an earlier step | Mention Writer and select Reviewer for handoff | `mentionedBotIds: [writer.id], handoffBotId: reviewer.id` |

See the [complete group request](../api.md#groups-and-handoffs) and [routing rules](../api.md#group-turns) for unaddressed messages and ordered turns. Use a new request key for the second exercise.

## Check scope and recover

- **No group option.** Check the `group-chat` capability, the app's `groups` scope and the active [launcher](../reference/launchers.md). If **Hand off to** is missing from **+**, check that exactly one Bot is addressed and another eligible Bot is a member.
- **A file is absent from the review.** The receiving Bot runs with its own access. Check the attachment's audience. Use **Not shared → Share with the group** only when every member should have access. Mentioning a Bot does not share private credentials.
- **A Bot failed.** Open the affected run. For an eligible failed child, the SDK exposes `canRetryHandoff` on the run summary. If the answer already exists, [check the publication receipt](recover-a-run.md#find-a-missing-result) before asking the Bot to write again.

For repeat decisions, see [group settings](../api.md#group-settings) and [group memory](../api.md#group-decisions).
