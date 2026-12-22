# Getting started

For a pinned prebuilt Linux x64 server and standalone client packages, follow the [release install guide](releases/v0.0.3.md).

## Full local app

After the [quickstart](../README.md#quickstart) build and `pnpm build:chat`, run `pnpm full` to start the API, Worker, and Chat with web search and the other bundled plugins. `local_bash` is available without Docker; build `hyperbot-sandbox:python3.12` only if you also want the Docker sandbox tools. Details are in the [README](../README.md#full-local-app).

### Connect apps locally

With the default single-user `pnpm full` launcher, open **Connected apps**, follow the Composio link and paste your project API key into **Project API key**. Choose **Verify and save**. Chat checks project access with Composio and opens the app catalog immediately. A failed check leaves the previous key in place. The launcher stores the key as plain text in `composio.key` in the local data directory with owner-only permissions. Keep this directory private. Replace a saved key under **Composio project key**. Use the same project to keep existing account links valid.

Custom profiles, managed credentials, multi-user Chat and environment-based setups use the server configuration below. The local file is ignored in these modes. Never paste keys into messages.

## Personal bot

Complete the [quickstart](../README.md#quickstart) and keep `pnpm bot:serve` running. Each `pnpm bot` command uses the same private conversation. The launcher generates local credentials and starts the API and worker on loopback. Set `HYPERBOT_PERSONAL_DIR` to choose a data directory, or `HYPERBOT_PYTHON` to select a different Python 3.12 executable.

The terminal displays clarification questions and write approvals. If you leave a task pending, run `pnpm bot --resume <run-id>` to return to it. When using an existing endpoint, set `HYPERBOT_API_URL` and `HYPERBOT_API_TOKEN`. Set `HYPERBOT_BOT_ID` when multiple bots are available.

## Separate API and worker

Install and build as in the quickstart. Set these values in your ignored `.env` file before starting the services.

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

In the Chat sidebar, **Model usage** shows calls, reported tokens and cached input. Choose the last seven days, this week or this month (UTC), then group by source, Bot, routine or model. The share bar and daily chart use reported tokens. A dash means cached input was unavailable. Quotas show only your visible contribution to a shared limit. **Trajectory** shows run timing for the current thread or all accessible runs. On a phone, open the navigation menu first. Both entries require a server with resumable execution and a credential with the `bots` or `groups` scope.

In an empty private chat, choose a prompt to start an editable draft. Review it before sending. In an empty group, choose **Mention a Bot** to select who should respond. Use **Group files** to attach a file to a new message or reference an existing file.

In Chat, **Load earlier messages** keeps your current message in view as
image previews load. While you type a clarification, background replies
appear when you leave the answer field. Your draft stays in the card.

Create an application and a credential for a human user. For a local development instance, use the built SDK from a Node.js shell script in the repository root.

```js
import { HyperbotClient } from "./packages/sdk/dist/index.js";

const admin = new HyperbotClient("http://127.0.0.1:8701", process.env.HYPERBOT_API_TOKEN);
const user = await admin.createUser("Local operator");
const app = await admin.createApplication("Local Chat", ["bots", "groups", "computers", "connections"]);
const token = await admin.issueAppCredential(app.id, user.id);
console.log(token);
```

Run the script with `node --env-file=.env your-script.mjs`. Store the resulting token server-side in `HYPERBOT_CHAT_CREDENTIAL`. Generate a separate `HYPERBOT_CHAT_ACCESS_KEY` for browser sign-in. For the Workbench, register a second app for the same user and set `HYPERBOT_TASK_CREDENTIAL` and `HYPERBOT_TASK_ACCESS_KEY`. Give each application only the scopes it needs.

Export `.env` in the terminal that starts each app, as shown above.

| App | Start | Open |
| --- | --- | --- |
| Chat | `pnpm build:chat && pnpm chat` | [localhost:8710](http://127.0.0.1:8710) |
| Task Workbench | `pnpm build:task && pnpm task` | [localhost:8720](http://127.0.0.1:8720) |

In Chat, create a Bot or group. In **New Bot**, expand **Start from a template** to try meeting notes, research or editing instructions. Review the name, instructions and tools before creating the Bot. Templates leave tool selection unchanged. Use **+** beside the message field to attach files and the up arrow to send. Type `@` at a word boundary and filter group Bots by name. Use the arrow keys and Enter or Tab to select, or Escape to keep your draft. You can also use **@ Mentions**. Open **Needs attention** for approvals, questions, and computer requests. In the Workbench, create a standalone task or link it to a private conversation, inspect its execution history, and download delivered files. Two apps authorized for the same user can work on the same task.

In a Bot’s **Settings**, select the avatar to preview the square crop. Choose **Undo** to discard a replacement or removal, or **Save profile** to apply it. Location has separate controls. **Tools** shows how many tools are enabled and saves each switch immediately. Under **Memory**, use **+ Add memory** for a note on this Bot or **My private Bots** for shared preferences.

Open **Settings → Tools → Manage apps** to configure Composio and connect accounts without leaving the Bot’s settings. The current Bot is selected for grants. Close the app panel to return to your filters and drafts.

**Connected apps** is available by default in the personal and application profiles for Chat credentials with the `connections` scope. Set `HYPERBOT_COMPOSIO_API_KEY` on the Hyperbot server using a key from your own Composio project to load its app catalog. Each user authorizes their own connected accounts in Chat. Return to Chat after authorization to open **Grant Bot tool access**. If the account is still pending, choose **Refresh after authorizing**. For existing accounts, choose **Manage** on the app card. Check the Bot and scope, then enable a suggested set in one step. GitHub separates reads, issue creation and comments. Gmail, Google Calendar, Google Drive, Slack and Notion have lookup presets. Other apps can suggest up to six lookup actions by name. Review the actions before enabling them. Existing grants keep their restrictions. Use **Advanced** to search individual tools and set fixed arguments. A grant can apply to private conversations or a selected group. New GitHub grants for repository, issue and pull request lookups, issue and pull request lists, and pull request file lists run as reads. Other discovered tools require approval for each execution. Explicit server policy takes precedence. Remove and grant an older lookup again to switch it from approval to read access. Toolkits that require custom authentication need a Composio project auth configuration before they can be connected. [Server settings](operations.md#configuration)

In **Grant Bot tool access**, choose a Bot and scope to see which suggested actions still need access. Retrying adds only missing grants. Actions marked **restricted** keep their fixed arguments.

For a private Gmail lookup, ask your Bot to search for specific messages. The conversation shows the query and opens Composio authorization if the Gmail account needs to be connected. Choose **Search once** to run that query and continue the existing task.

The Chat sidebar marks pending decisions before unseen failures, working
tasks and unread replies, in that order. While the tab is in the background,
its title counts pending decisions and unread threads. Return to a thread
to clear its unread indicator. The indicators stay in this tab only.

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

With `DEEPSEEK_API_KEY` set, the Worker defaults to `https://api.deepseek.com` and `deepseek-flash`. When migrating an existing deployment, clear any previous `HYPERBOT_MODEL_URL`, `HYPERBOT_MODEL`, and `HYPERBOT_MODEL_KEY` settings so the official defaults take effect. For an explicit OpenAI-compatible endpoint, set all three overrides with a credential for that endpoint. Set `HYPERBOT_MODEL_ACCEPTS_IMAGES=0` for a text-only model or `1` for a vision-capable model. Official `deepseek-flash` supports images. [DeepSeek API documentation](https://api-docs.deepseek.com/)
