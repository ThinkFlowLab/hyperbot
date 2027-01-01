# Getting started

For a pinned prebuilt Linux x64 server and standalone client packages, follow the [release install guide](releases/v0.0.5.md).

## Full local app

For the default single-user setup, [create a checklist in Chat](tutorials/chat-checklist.md). After [preparing the source](quickstart.md#prepare-the-source-tree) and [choosing a model](quickstart.md#configure-a-model), run `pnpm build:chat` and `pnpm full`. This launcher starts the API, Worker and Chat, registers a local operator and saves the browser key. Skip manual registration and go to [using Chat](#browser-applications).

The full profile includes bundled plugins. `local_bash` can run without Docker on supported hosts. Build `hyperbot-sandbox:python3.12` only if you also want the Docker sandbox tools. See the [launcher comparison](reference/launchers.md) for addresses and data directories.

### Connect apps locally

For read-only GitHub access, configure a [native GitHub account](operations.md#native-github) on the server and choose its alias in **Connected apps**. This option works without a Composio project key.

With the default single-user `pnpm full` launcher, open **Chat settings → Connected apps**, follow the Composio link and paste your project API key into **Project API key**. Choose **Verify and save**. Chat checks project access with Composio and opens the app catalog immediately. A failed check leaves the previous key in place. The launcher stores the key as plain text in `composio.key` in the local data directory with owner-only permissions. Keep this directory private. Replace a saved key under **Composio project key**. Use the same project to keep existing account links valid.

Custom profiles, managed credentials, multi-user Chat and environment-based setups use the server configuration below. The local file is ignored in these modes. Never paste keys into messages.

For a downloadable file, approve the file tool and check the attachment in
the conversation. A file in the private shell workspace still needs an
export. A new personal Bot checks its tools before requesting transaction
details. Without booking and payment tools it should decline the transaction.
Existing Bots keep their saved instructions.

## Personal bot

Complete the [personal service setup](quickstart.md#start-the-personal-service) and keep `pnpm bot:serve` running. Each `pnpm bot` command uses the same private conversation. The launcher generates local credentials and starts the API and worker on loopback. Set `HYPERBOT_PERSONAL_DIR` to choose a data directory, or `HYPERBOT_PYTHON` to select a different Python 3.12 executable.

The terminal displays clarification questions and write approvals. If you leave a task pending, run `pnpm bot --resume <run-id>` to return to it. When using an existing endpoint, set `HYPERBOT_API_URL` and `HYPERBOT_API_TOKEN`. Set `HYPERBOT_BOT_ID` when multiple bots are available.

## Separate API and worker

Complete [source setup](quickstart.md#prepare-the-source-tree). Set these values in your ignored `.env` file before starting the services.

| Variable | Use |
| --- | --- |
| `HYPERBOT_API_TOKEN` | Deployment administrator credential. Generate a random value with `openssl rand -hex 32`. |
| `HYPERBOT_WORKER_TOKEN` | Shared secret for the API and worker. Generate a separate random value. |
| `DEEPSEEK_API_KEY` | API key for the official DeepSeek endpoint. |
| `HYPERBOT_MODEL`, `HYPERBOT_MODEL_URL`, `HYPERBOT_MODEL_KEY` | Deployment overrides for the model ID, API base URL, and explicit endpoint credential. |
| `HYPERBOT_DB` | Optional SQLite path. The default is `data/hyperbot.sqlite`. |
| `HYPERBOT_PROFILE` | Optional startup profile. Use `personal`, `minimal`, `application`, or a local [JSON profile](extensions.md#profiles). |

Export the configuration in each terminal. The standalone API, worker, and reference apps read their process environment.

```sh
set -a
. ./.env
set +a
.venv/bin/python packages/agent-core/worker/worker.py
```

Start the API in a second terminal.

```sh
set -a
. ./.env
set +a
pnpm start
```

The API defaults to `127.0.0.1:8701` and the worker to `127.0.0.1:8702`. To change the worker address, set `HYPERBOT_WORKER_PORT` on the worker and `HYPERBOT_WORKER_URL` on the API. Start with the default `personal` profile for private conversations. Select `HYPERBOT_PROFILE=application` for group chat and shared workspaces.

## Browser applications

Use the [full local app](#full-local-app) for a single-user Chat session. For an existing API or Task Workbench, [register a browser application](#register-a-browser-application) first.

### Tasks and files

Open **Needs attention** for approvals, questions, and computer requests. In the Workbench, create a standalone task or link it to a private conversation, inspect its execution history, and download delivered files. Two apps authorized for the same user can work on the same task.

With one active task, use the square stop button in the empty message box. Start typing to adjust the task or send a follow-up. If several tasks are active, open **Task details** on the one you want to stop.

In a private chat, send `/status` with **Steer** for an immediate progress report. Use `/stop` or `/cancel` the same way to stop the current task and leave queued messages alone. Send each command by itself, without files or a quote. Ordinary messages such as “never mind” follow your delivery setting and can also answer an open question. Custom clients can set `replyOptions.progress.mode` to `"off"` on a new message to suppress progress notices.

Open **Task details** (•••) beside a task for its trajectory, computer, instructions and files when available. Files generated in a group appear with the matching Bot reply. If the reply is missing or hidden, look on the original task card. To let the group use a private file in follow-ups, choose **Not shared ▾** next to the file, then **Share with the group**.

With context history enabled, you can ask for changes to an earlier file in the same chat. Quote the original message or include the filename to select a specific version. The Bot can inspect up to eight earlier files, including uploads and generated files. In a group with several people, only shared files are available for follow-ups.

While a reply streams, Chat switches to plain text after 6,000 characters. Markdown and group mentions appear when the reply finishes.

In group chat, Chat highlights `@Name` for member Bots. When a Bot uses the public invitation tool, the teammate’s progress appears below the inviting reply. A highlighted name alone has no effect. After the round finishes, select **Activity** or the Bot names below your message to inspect a completed run or handoff. Failures and requests for approval stay visible.

### Permissions and usage

In **Chat settings → Permissions**, choose a Bot to inspect its tools and provider rules. Select **Revoke** and confirm to remove a tool, location or connection grant. Profile policies are read-only here.

In **Chat settings**, **Model usage** shows calls, reported tokens and cached input. Choose the last seven days, this week or this month (UTC), then group by source, Bot, routine or model. The share bar and daily chart use reported tokens. A dash means cached input was unavailable. Quotas show only your visible contribution to a shared limit. **Trajectory** shows run timing for the current thread or all accessible runs. On a phone, open the navigation menu first. Both entries require a server with resumable execution and a credential with the `bots` or `groups` scope.

### Attachments and mentions

Use **+** beside the message to attach files and the up arrow to send. Type `@` at a word boundary and filter group Bots by name. Use the arrow keys and Enter or Tab to select, or Escape to keep your draft. When a group message mentions one Bot and another can take over, **+** opens a menu. Choose **Handoff Bot** to focus the teammate selector or **Attach files** to upload a file when uploads are available.

In an empty private chat, choose a prompt to start an editable draft. Review it before sending. In a group, type **@** or select **Mention a Bot** in an empty group. Repeat to select up to eight Bots. With one Bot selected, use **Handoff Bot** beside its name when handoff is available. Select a name above the message to remove that mention. Use **Group files** to attach a file to a new message or reference an existing file.

In Chat, **Load earlier messages** keeps your current message in view as
image previews load. While you type a clarification, background replies
appear when you leave the answer field. Your draft stays in the card.

### Bot settings and follow-ups

In Chat, select **+** at the top of the sidebar to create a Bot or group. Select the search icon to find an existing conversation. In **New Bot**, expand **Customize instructions & tools → Start from a template** to try meeting notes, research or editing instructions. Review the name, instructions and tools before creating the Bot. Templates leave tool selection unchanged.

Select your name at the bottom of the sidebar to open **Chat settings**. Choose **Light**, **Dark** or **System** and set the send shortcut to **Enter** or **Ctrl / ⌘ + Enter**. Shift + Enter always adds a line. These preferences stay in this browser.

In Chat, open the Bot settings and save a **Time zone** for private chats and new schedules. Confirm the detected zone or choose an IANA name such as `Asia/Shanghai`. You can override it for each schedule. Changing or clearing the setting leaves existing schedules and pending proposals unchanged.

Under **Queued messages**, **Queue** keeps private follow-ups separate by default. Choose **Send Immediately** to use the send shortcut or arrow to steer the active task. The other button lets you **Queue** or **Steer** once. If steering is unavailable, for example with a local harness, a quote, an attachment or more than 2,000 characters, the follow-up stays separate. Group shortcuts are unchanged.

In a Bot’s **Settings**, select the avatar to preview the square crop. Choose **Undo** to discard a replacement or removal, or **Save profile** to apply it. Location has separate controls. **Tools** shows how many tools are enabled and saves each switch immediately. Under **Memory**, use **+ Add memory** for a note on this Bot or **My private Bots** for shared preferences.

To copy notes, choose **Settings → Memory → Import memories**. Paste one note per line, a bulleted list or a JSON array from `exportMemories`. Choose **Preview notes**. Edit or deselect oversized entries, check visibility, tags and pinning, then choose **Import selected**. Previewing makes no changes. The owner can import up to 100 ordinary notes per batch. Duplicate text is skipped. Expiring, group-scoped and structured notes need separate handling.

### Connected accounts and group access

Open **Settings → Tools → Manage apps** to configure Composio and connect accounts without leaving the Bot’s settings. The current Bot is selected for grants. Close the app panel to return to your filters and drafts.

Chat loads the app catalog when you open **Connected apps**. Typing a new search clears the category filter. Select **Connect** and authorize your account. Return to Chat. If the account is still pending, choose **Refresh after authorizing**.

When a Bot asks you to connect an app, choose **Open Connected apps** to find that app. Once the requested account is active, choose **Continue chat** to return to the pending request.

When an account shows the automatic access message, ask your own Bot directly in private chat. The Bot can search the app’s full catalog without a separate grant for each action. Verified reads run directly. Review the arguments before approving a write, deletion or action with unknown effects. If you linked multiple accounts for the same app or the server uses an explicit policy, select the account and grant access manually.

For example, after connecting GitHub, ask “Which repositories can I access?” The Bot can list repositories without a username or repository name. Ask for “only repositories I own” to exclude other accounts’ repositories. The list depends on the permissions you gave GitHub. Sharing this account-wide list with a group requires an individual grant in **Advanced**.

For group access, choose **Manage** on the app card and open **Manage group access and restrictions**. With an explicit policy or multiple accounts, open **Grant Bot tool access**. Check the Bot and group under **Scope**. Choose **Allow group reads** to share the listed reads with members through that Bot. This can include private repositories. Only actions the server classifies as reads appear in the bundle. Retrying adds missing permissions and preserves existing restrictions.

Use **Advanced** for individual actions or fixed arguments. Review existing grants under **Manual permissions**. Revoking a manual private grant disables automatic access to that action for that Bot and account.

Personal and application profiles require the `connections` scope. Managed servers use `HYPERBOT_COMPOSIO_API_KEY` to load the app catalog. Some apps need a custom authentication configuration in Composio. [Server settings](operations.md#configuration)

If Gmail is not yet connected, ask your Bot to search for specific messages in private chat. The conversation shows the query and opens Composio authorization. Choose **Search once** to run the pending query. After linking, new private requests use the account’s automatic tools when available.

### Sidebar and drafts

The Chat sidebar marks pending decisions before unseen failures, working
tasks and unread replies, in that order. While the tab is in the background,
its title counts pending decisions and unread threads. Return to a thread
to clear its unread indicator. The indicators stay in this tab only.

The second line shows an unsent draft first. Clearing or sending it restores
the latest message preview. Drafts stay in this tab and disappear on reload.

Right-click a Bot or group, select **⋯** or press Shift+F10 on its row to
copy its conversation ID, open a new window or mark it read or unread.
The selected Bot uses the active conversation. Other Bots use their default
conversation. A manual unread mark stays in the title until you open that
thread or mark it read. Use the arrow keys to navigate and Escape to return.

Pin a row to keep it at the top. Choose **Move to new section** and enter a
new or existing section name. To restore a hidden row, search for its name
and choose **Show in sidebar**. These settings are local to this user and browser.

### Register a browser application

Use this procedure with a separately managed API. The default `pnpm full` launcher already handles registration. The example assumes a standalone API on port 8701. Replace the URL if necessary and set `HYPERBOT_API_URL` on the app server to the same address.

Create an application and a credential for a human user. For a local development instance, use the built SDK from a Node.js shell script in the repository root.

```js
import { HyperbotClient } from "./packages/sdk/dist/index.js";

const admin = new HyperbotClient("http://127.0.0.1:8701", process.env.HYPERBOT_API_TOKEN);
const user = await admin.createUser("Local operator");
const app = await admin.createApplication("Local Chat", ["bots", "groups", "computers", "connections"]);
const token = await admin.issueAppCredential(app.id, user.id);
console.log(token);
```

Run the script with `node --env-file=.env your-script.mjs`. The script prints a secret. Run it in a private terminal and store the resulting token server-side in `HYPERBOT_CHAT_CREDENTIAL`. Generate a separate `HYPERBOT_CHAT_ACCESS_KEY` of at least 24 characters for browser sign-in, for example with `openssl rand -hex 32`. For the Workbench, register a second app for the same user and set `HYPERBOT_TASK_CREDENTIAL` and `HYPERBOT_TASK_ACCESS_KEY`. Give each application only the scopes it needs.

Export `.env` in the terminal that starts each app, as shown above.

| App | Start | Open |
| --- | --- | --- |
| Chat | `pnpm build:chat && pnpm chat` | [localhost:8710](http://127.0.0.1:8710) |
| Task Workbench | `pnpm build:task && pnpm task` | [localhost:8720](http://127.0.0.1:8720) |

Open the application URL and sign in with the matching browser access key. Confirm the displayed identity. See [which credential goes where](reference/launchers.md#which-credential-goes-where) if the expected Bots are missing.

### Multiple users

The reference apps default to a single access key. To allow multiple users, issue each user an application credential and generate an independent access key. Put the entries below in a server-side JSON file and set its absolute path as `HYPERBOT_CHAT_ACCOUNTS_FILE` or `HYPERBOT_TASK_ACCOUNTS_FILE`.

```json
[
  { "credential": "<app credential for Alice>", "accessKey": "<access key for Alice>" },
  { "credential": "<app credential for Bob>", "accessKey": "<access key for Bob>" }
]
```

The plugin keeps browser sessions in memory. Users sign in again after a plugin restart. Bot profiles, memberships, and conversations remain in the base.

## Model providers

With `DEEPSEEK_API_KEY` set, the Worker defaults to `https://api.deepseek.com` and `deepseek-flash`. When migrating an existing deployment, clear any previous `HYPERBOT_MODEL_URL`, `HYPERBOT_MODEL`, and `HYPERBOT_MODEL_KEY` settings so the official defaults take effect. For an explicit OpenAI-compatible endpoint, set all three overrides with a credential for that endpoint. Set `HYPERBOT_MODEL_ACCEPTS_IMAGES=0` for a text-only model or `1` for a vision-capable model. Hyperbot assumes vision for official DeepSeek V4 and later unless the catalog indicates otherwise. Setting `0` disables images across routes. Model previews fit within 4096 pixels per side, 8 MP and 8:1. Uploads remain unchanged. Images above 40 MP require a smaller crop. [DeepSeek API documentation](https://api-docs.deepseek.com/)

### Local model server

Complete the [source setup](quickstart.md#prepare-the-source-tree). Keep your model server on the same machine as the Worker. For Ollama, start the app or run `ollama serve`, then use a second terminal to fetch a tool-capable model and confirm its ID.

```sh
ollama pull qwen3:8b
curl -fsS http://127.0.0.1:11434/v1/models
```

In the repository's `.env`, set these four values. Replace the model name with the exact `data[].id` returned by your server. Use the API base URL including `/v1` and omit the final `/models` or `/chat/completions` path.

```dotenv
HYPERBOT_MODEL=qwen3:8b
HYPERBOT_MODEL_URL=http://127.0.0.1:11434/v1
HYPERBOT_MODEL_KEY=ollama
HYPERBOT_MODEL_ACCEPTS_IMAGES=0
```

A custom endpoint requires both a model ID and a non-empty key. The Worker sends the key as a bearer token. Use a placeholder such as `ollama` only if the server ignores authentication. Otherwise use that server's credential. Leave `DEEPSEEK_API_KEY` blank for this setup.

Start `pnpm bot:serve` and wait for `Hyperbot personal Bot ready`. In another terminal in the same checkout, run `pnpm bot "Reply with a short greeting."` and check for a reply and a request in the local server log. After changing `.env`, restart both the API and Worker by stopping and restarting the launcher. For [separate processes](#separate-api-and-worker), export the updated values before restarting them.

Other OpenAI-compatible servers use the same settings. Check the actual port and model ID with `GET /v1/models` before starting Hyperbot.

| Server | Example API base |
| --- | --- |
| vLLM | `http://127.0.0.1:8000/v1` |
| llama.cpp server | `http://127.0.0.1:8080/v1` |
| LM Studio | `http://127.0.0.1:1234/v1` |

By default, HTTP works only on loopback (`127.0.0.1`, `localhost` or `[::1]`). Use HTTPS elsewhere. The Worker fixes `verify_ssl=True`, so an untrusted self-signed certificate fails verification. The Worker reads `context_length` or `context_window` from the model catalog. If the server omits both and Agent Core has no known limit for that model, the window is unknown. Test streaming and tool calls with your chosen model and server. A successful greeting verifies only basic generation.

## Manage approvals and private chats

### Save an approval rule

When the host registers a review plan for your Bot and Chat application, an eligible build or test request offers **Save scoped rule**. Choose **Ask first** to require approval for matching calls, or confirm **Never ask** to allow that exact plan in future private runs. Decide the current request separately. Ask first takes priority if both rules exist.

In **Chat settings → Permissions**, select the Bot to change the review mode or remove individual rules. Removing a Never ask rule switches unmatched calls to manual review. Other explicit rules still apply. The default installation keeps approvals manual.

### Auto-approve your own requests

If your host offers **Auto-approval**, open **Chat settings → Permissions**, select your Bot and turn on **Owner requests**. Confirm once. Repeat for each Bot you trust. Switch it off in the same place to restore normal checks.

The switch starts off. It can allow file publication, external writes, pull request merges and desktop actions on your new private and group requests without another prompt. A Bot can act on instructions found in shared history, attachments or web pages. Only enable this if you accept that risk. Other members' requests, scheduled work, questions and human takeovers keep their existing checks. You still need to connect your account and grant access to tools.

### Delete a private chat or Bot

On a host with private archives, use the sidebar actions for an owned Bot. **Delete conversation** archives the open private conversation. **Delete Bot** archives the Bot and its private conversations. Both actions ask for confirmation. Stored runs, files and saved memories remain. You cannot restore the chat in the app. Use **Hide from sidebar** for a reversible change on this browser.

## Local agent harnesses

The default `pnpm full` launcher lets its local Chat operator use agents installed on the
Hyperbot server. Sign in to the native CLI as the user running Hyperbot. Hyperbot starts
the installed executable directly. No ACP bridge or separate runner is required. The picker recognizes Codex (`codex`), Claude Code (`claude`),
Cursor Agent (`cursor-agent`, ID `cursor`), Gemini CLI (`gemini`), OpenCode (`opencode`),
Pi (`pi`) and GitHub Copilot (`copilot`).

1. Refresh Chat. Open **Create → New Bot**, enter a name, and choose **Runtime → Local harness**.
2. Select an installed agent. **Sign-in** checks the server user's CLI automatically. After
   signing in on the server, choose **Recheck**. Neither action sends a model prompt.
3. Choose **Test reply** to send a short request to the configured model. This may use
   your quota. **Availability** shows whether the CLI returned the requested text within
   30 seconds and how long a successful check took.
4. Choose **Create and chat**. To try a group, create a second Bot and mention both by name.

In a group, start a line with `@everyone` for an ordered round or `@Name` to invite a specific Bot. A round can address up to eight Bots. For a larger group, remove the broadcast and choose a smaller set. If you type another address after selecting someone, choose **Include** to add that Bot or remove the extra address. Quoting a reply keeps the source visible when you select a different recipient.

With two or more recipients, check **Reply mode** before sending. Chat defaults to **In sequence** whether you type addresses or choose Bots from the picker. Use this for work where the writer needs a draft or the reviewer needs the writer’s result. Choose **In parallel** for independent answers. For a sequence, use the first-speaker menu to move a Bot to the front. During a round, the progress line shows finished tasks. Expand the activity under the request to inspect individual runs.

For predictable delivery, put the names together at the start, such as `@Writer @Reviewer`. Completing a name in the middle of a sentence keeps it in the text. With the standard router, the selector can distinguish a reference from a request to participate. If a leading @name has no unique match, select a Bot to correct it or send without a reply.

For ordinary messages in an eligible group, the selector can leave an explicit request for silence unanswered. This uses one routing call. Direct addresses, recipients you select and replies to a Bot take priority. Check the recipient preview before sending.

Group owners can turn on **Mentions only** in **Group settings** to keep casual conversation from starting tasks. Pick a Bot, type its @ address or quote its answer to ask a follow-up. Use **Public role in this group** to explain each Bot's responsibility in the member list and mention picker. Everyone in the group can read the label. The speaker selector can use it when someone asks for a role by name. Each Bot also receives its own current label when answering in that group. Changing the label leaves its roles in other groups alone. For example, give one Bot the label **Copy editor** and ask the copy editor to check a draft.
Use the exact spelling when names differ only by case. Local and built-in Bots can invite
one another. A request without explicit recipients may use an extra CLI call to choose
the speakers. If the decision takes longer than four seconds, the initial Bot answers.

Codex, Claude Code, Cursor Agent and GitHub Copilot can report sign-in directly.
OpenCode lists credentials, Pi lists available models and Gemini exposes limited local
OAuth metadata. **Configuration found** alone cannot confirm access. A custom provider may
work even when the CLI reports **Signed out**. You can create a Bot without testing.

The test uses a fresh workspace without your Bot instructions, history, memories or files.
It creates no Hyperbot chat. Your CLI and provider may retain the test request.

Hyperbot checks absolute `PATH` entries, common user install directories and macOS Homebrew
paths during discovery without running commands or checking credentials. Refresh after installing a CLI.

Set `HYPERBOT_LOCAL_HARNESSES=codex,claude` to allow only those IDs. Use `*` for installed agents
or an empty value to disable the feature. Restart after changing that setting. Outside the default
launcher, enable it explicitly for the local administrator. Other app credentials have no access.

Only enable agents you trust. They run as the server user and can use local sign-in state or send
data to their providers. Each session uses a private directory and receives instructions, history,
notes and input over stdin or an authenticated loopback connection. Gemini requires temporary workspace trust and an admin policy
denying tool calls. Hyperbot does not sandbox CLIs. Review their plugins and global settings.
Only the operator can start a local turn. Scheduled runs, Computer, unrestricted host shell access and
model selection are unavailable. Restore a missing CLI to retry or create a new Bot to change runtimes.

Codex runs with a separate temporary `CODEX_HOME`. Hyperbot links the CLI's file-based
sign-in and keeps each chat's session files in `hyperbot-sessions/<workspace>` under
your original Codex home. New turns stay outside your personal Codex session index.
Hyperbot leaves past sessions in place. The first turn after upgrading starts a fresh
CLI session with authorized chat history. If you use an OS keychain tied to a specific
Codex home, run **Test reply** to check authentication. Provider retention still applies.

### Workspace permissions

In **New Bot** or **Bot settings → Tools**, choose a workspace permission for a
built-in Bot, Codex, Claude Code or Pi. This requires the bundled local tools on
Linux with bubblewrap or macOS with Seatbelt. A host configured with a shared
`HYPERBOT_LOCAL_WORKSPACE` cannot offer that directory to a local harness.

| Setting | What the Bot can do |
| --- | --- |
| Chat only | Reply without running workspace commands or editing scratch files. |
| Ask every time | Show each command or patch for approval, including any verification command. |
| Auto in isolated workspace | Run commands and edit scratch files automatically. New Bots in Chat default to this mode. |

The local shell works offline with system tools. Ask the Bot to check for Python,
Git or a compiler before building. It cannot use your home directory or sign-in
credentials. If confinement fails, the command cannot run. A local harness uses
Hyperbot's tools for these operations. The CLI process itself remains trusted.
Built-in Bots also apply the setting to sandbox Bash and Python when available.
Computer access and connected apps have separate controls.

A private chat can continue working with the same files while the host runs.
Groups use fresh scratch for each run. A new chat, a changed CLI authorization
or a host restart starts fresh. Changing modes stops active runs and resets the
workspace. Existing local Bots keep chat-only execution until you opt in.
Existing built-in Bots keep their previous sandbox access.

Ask for a download before leaving the workspace. Review **Export a workspace file**
to attach a file, including a binary such as a ZIP, to the conversation. Download
it from Chat. Exported files remain available after the scratch directory expires.

### Local tool access

For Codex, Claude Code and Pi, expand **Hyperbot tools & connected apps** in New Bot.
Select **Ask for clarification**, **Connected apps and MCP tools**, or both. All Bots start with
these switches off unless you select them. Change them in **Bot settings → Tools**.
**Test reply** stays tool-free. The CLI handles general tasks. Hyperbot does not add
clock, web search, page fetch or PowerPoint tools. Some CLI modes
restrict their own tools, so these tasks may be unavailable. Attachments still work.

Hyperbot disables inherited third-party connectors in the CLI for these turns,
including when you turn off connected apps. A disconnected account cannot fall back
to a personal MCP server. If Hyperbot cannot isolate the profile, the turn fails.
This includes Cursor with configured MCP servers and Copilot with installed plugins.

In Chat, the live status, expanded **Steps** and write approvals identify the source.
For example, `Gmail · Hyperbot connector · a***@example.com` identifies a private
account. Match the label or short account number in **Connected apps**. Group steps
omit the account label. The data returned by a shared tool may itself identify people.

- A private Bot can use the owner's [connected apps](api.md#connected-app-catalog) under
  the same account and grant rules as a built-in Bot. Tool results go to the CLI and its model.
- In groups, share a read with the specific Bot and group under **Manage apps**. Private
  grants, grants for other groups and connector writes are excluded. MCP grants follow
  the same audience checks.
- Hyperbot handles write approvals and clarification questions in Chat. Respond before
  the CLI's tool timeout or the two-minute turn deadline. A restart interrupts pending
  local actions. Check the target service before retrying an uncertain write.
- Changes to the authorized tools or their bindings start a fresh CLI session on the
  next message. The CLI or its provider may retain previously delivered information.

Hyperbot opens an authenticated MCP endpoint on loopback only when tools are offered.
It accepts requests during the active turn from the session's CLI, with at most 32 calls
per turn. The server keeps connector credentials and checks tool arguments and grants.
Codex uses app-server thread configuration, Claude Code uses a private launch config
and Pi loads a temporary extension. Nothing is installed in your CLI's global settings.
Use a recent CLI version supporting the corresponding native interface.

### Following a task in Chat

Click the status next to a running task to expand its steps, elapsed time and tool
count. For a finished private reply, click **Steps** next to its timestamp. In a
group, open **Activity** for your request and expand a Bot's status. Other members
can see the shared reply without access to your private trajectory.

Local and built-in Bots use the same controls. A local agent may report thinking,
planning, retrying or writing. The activity list shows phase names and timing.
It excludes internal reasoning, command arguments and tool results. Short phases
may finish between updates and remain visible in the expanded history.

Answer questions and review writes in the task card. After a private task fails
or stops, **Edit and retry** restores the text for review. Send it when ready.
Reattach files or quote the source again if needed. Check for any previous
side effects before retrying.

### Streaming replies

Chat previews the answer as the CLI sends text. Reloading Chat restores the preview.
The final message appears after the CLI succeeds and Hyperbot verifies access again.
Cancellation or a failure clears the preview. Text already displayed may have been seen
by members of the conversation. Replies that start with JSON or a code fence wait for
completion to keep inline downloads out of the preview.

Codex uses its bundled app-server over stdio. Hyperbot disables Codex analytics for
the child process. Older Codex versions that reject the app-server command can only
chat with completed messages and no workspace tools. Gemini starts a new process per turn and resumes the saved
session. No ACP bridge is required.

Local CLI turns have no fixed end time. Hyperbot stops a turn after 30 minutes
without progress. Assistant text, work phases and the start or return of a
Hyperbot tool call reset that timer. Retry notices alone do not. Built-in Bots
allow 30 minutes for the first model output and for model network inactivity.
Worker heartbeats keep an active step connected. Individual tools, provider
quotas and the profile's tool iteration budget still apply.

With history enabled, Codex, Claude Code and Pi can keep the same process for
follow-up messages. Each process belongs to one chat. Hyperbot keeps at most
three idle processes across these CLIs for up to two minutes. It rechecks access
on every turn and resumes the saved session after an idle process exits.
A cancelled or failed turn discards that process. Changes to CLI configuration
may require restarting Hyperbot to take effect immediately.

For chats with history enabled, Hyperbot starts OpenCode’s built-in server on
`127.0.0.1` with a random password per process. Each chat has a separate process.
Hyperbot keeps up to two idle servers for 60 seconds to speed up follow-ups.
A restart or idle timeout preserves the native session. If the CLI exits before
announcing a server, Hyperbot uses `opencode run` with the available text events.

### Sending and receiving files

Attach a text file and ask “Summarize this as a downloadable report.md”. Click the returned
filename to download it. In a group, publish the result to let other members download it.
Hyperbot checks file access when sending and resuming a chat.

- Text and extracted documents share a 100,000-byte UTF-8 input budget per message. The
  document reader requires the Worker for formats such as PDF, DOCX, XLSX and PPTX.
- Codex, Claude Code, OpenCode, Pi and Copilot can receive PNG, JPEG and WebP images
  with a compatible model (8 MiB total). Gemini and Cursor accept text input only here.
- When Codex reports a completed image generation through its app server, Chat shows
  a preview. In a private chat, select the image to open the original. Hover over the
  preview or tab to its controls to download it or, when enabled, reference it in your
  next message. On touch screens the controls are visible by default.
  A turn can attach up to four PNG, JPEG or WebP images
  (8 MiB total). Images stay with the reply after a refresh or restart.
- An inline reply can return up to four UTF-8 files (TXT, Markdown, CSV, TSV, JSON, YAML, XML or
  LOG), each up to 100,000 bytes. Keep them small enough for the CLI’s 256 KiB output
  limit. The model must follow the requested file format. Hyperbot never imports a local
  path printed by the CLI.

### What a local Bot remembers

With context history enabled, Hyperbot binds a native session to the operator, application,
Bot and private chat or group. A restart keeps this binding. A new private chat starts a
separate session. When starting fresh, Hyperbot supplies up to 32 recent private turns from
SQLite within the context budget. Groups receive up to eight recent messages so the Bot
sees activity between mentions. The CLI controls how much earlier session context it keeps.

Hyperbot drops the binding after a failed or cancelled CLI turn. If the CLI has lost a session,
retry the failed message to start fresh. Changes to the Bot profile, group membership,
previously supplied note content or access to a referenced file can also start a new session.
Keep private details out of Bot instructions because groups see them too.

Hyperbot sends up to five relevant notes, including eligible owner preferences, to the CLI and
its provider. In private chat, send `remember: I prefer mint tea.` Then open a new chat
with the same Bot and ask which tea you prefer. To remove the note, send
`forget: I prefer mint tea.` using the exact saved text. Both shortcuts also support Chinese.

Open **Settings → Memory** to view, add, edit, pin or delete notes and see revision history.
Notes default to private. **Only group** limits a note to one group. **Private chat and all Bot
groups** shares it across the Bot’s chats. Deletion stops retrieval. Prior messages remain.

**Learn preferences from my private chats** defaults off for local Bots. It uses Hyperbot’s
memory model on eligible private messages only. Manual notes and commands work without
that model. Turning off **Use saved memories** pauses recall and learning.

Hyperbot disables Codex memory use and generation
for the session. It sets `CLAUDE_CODE_DISABLE_AUTO_MEMORY=1` for Claude Code. These
settings apply only to the launched processes. Support depends on the CLI version.
Global instructions such as `~/.codex/AGENTS.md`, login state and CLI configuration may
still be shared. Deleting a note or archiving a chat does not erase transcripts already
stored by a CLI or provider. Other CLIs may keep their own memories.
Use a dedicated operating system account for work that needs separate credentials or data.
