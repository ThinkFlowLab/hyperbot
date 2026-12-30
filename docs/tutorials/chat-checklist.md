# Create and download a checklist in Chat

Turn two release notes into a Markdown file, review the proposed write and find the result after reloading Chat. This walkthrough uses the built-in runtime on `main`, manual approval and a model with tool calling. It needs no Docker image, connected app or desktop. A hosted model may charge for requests.

For a scripted approval without a model account, use [`pnpm try:sdk`](../sdk-first-app.md#practice-a-file-approval).

## 1. Open Chat

Complete [source setup](../quickstart.md#prepare-the-source-tree) and [model configuration](../quickstart.md#configure-a-model). In the same checkout, run

```sh
pnpm build:chat
pnpm full
```

Keep the terminal open. Open **Chat UI** from its output. On first startup, copy **Chat access key (sign-in)** into **Access key** and choose **Continue**. On later starts, use the [saved browser key](../reference/launchers.md#which-credential-goes-where). The default launcher registers the local Chat user for you.

## 2. Give one Bot permission to save text

1. Select **+** at the top of the sidebar, then **New Bot**. Enter `Editor`. Leave **Runtime** on **Built-in** if shown.
2. Expand **Customize instructions & tools**. Enter `Write release checklists using only facts in the message. Preserve ticket IDs.`
3. Under **Tools for this Bot**, select **None**, then check **Save text files** (`save_text_artifact`). Choose **Create and chat**.

This gives Editor a tool it can request. The default manual review still lets you decide whether this particular write should proceed.

## 3. Check the draft before saving

Send the following in the private chat.

> Draft a two-item checklist in this chat. REL-17 fixes duplicate reminders. REL-21 keeps attachments after reload. Both need testing. Leave both unchecked. Do not save a file yet.

Look for the two IDs and two unchecked items. If one is missing, correct the draft in the same thread. Once it looks right, send

> Use save_text_artifact to save that checklist as release-check.md in Markdown. Include only the two unchecked items, one per line. Return the file.

A useful request preview looks like this. Wording can vary with the model.

```markdown
- [ ] REL-17 Verify that each reminder appears once.
- [ ] REL-21 Reload the chat and verify that attachments remain available.
```

Check the filename and contents. Choose **Allow once** if both match. Choose **Deny** for an unexpected operation or incorrect file, then ask for the correction. An answer that only prints Markdown in the message has not demonstrated file delivery.

## 4. Verify the result after reload

Wait for the task to finish. Open the file attached to the result, download it and check both IDs in the downloaded copy. Reload Chat and reopen Editor. Find the same result in the conversation or open **Task details** beside the original task. Download it again without sending another request.

The file belongs to the original task. Your local download is a copy. To test a revision, quote the original message and request a new file named `release-check-v2.md` with REL-17 checked. Review that write separately and compare the two files.

## If the expected step is missing

| Symptom | Check |
| --- | --- |
| Chat says it has not been built | Run `pnpm build && pnpm build:chat` from the same checkout and restart `pnpm full`. |
| No write request | Check **Settings → Tools → Save text files**, model tool support and [approval settings](../getting-started.md#auto-approve-your-own-requests). Look for a completed file or a pending request before asking again. |
| Browser closed at the prompt | Sign in as the same user and open **Needs attention**. Review the current request. |
| Task succeeded but the file is hard to find | Check the original task's files and tool outcome. A denied write can still end with a text reply. See [recovery](../how-to/recover-a-run.md#find-a-missing-result). |

Stop the launcher with Ctrl+C when finished. Restart `pnpm full` with the same data directory to return to the session data. To try collaboration, [review a draft with two Bots](../how-to/group-review.md).
