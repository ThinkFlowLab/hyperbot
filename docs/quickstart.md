# Run your first Bot

Use a macOS or Linux checkout of `main`. Choose the result you want.

- **Check installation without a key.** Follow the prerequisites and [verify the checkout](#verify-a-source-checkout). Stop when the fixture reply matches.
- **Keep a conversation across commands.** Complete the prerequisites, [prepare the source](#prepare-the-source-tree), configure a model and [start the personal service](#start-the-personal-service). The fixture is optional.
- **Open a browser.** Use the same source and model setup, then follow the [Chat walkthrough](tutorials/chat-checklist.md). This path starts its own API and Worker.

For Linux x64, check the [published releases](https://github.com/ThinkFlowLab/hyperbot/releases) for a matching archive before following the [v0.0.6-nightly.20270102 installation procedure](releases/v0.0.6-nightly.20270102.md). If the archive is unavailable, use the source instructions below. Keep code and documentation at the same revision.

## Prerequisites

Install Git, Node.js 24, pnpm 11.25.0 and Python 3.12 with `venv` and `pip`. On bare Debian, install `git`, `ca-certificates` and `curl` first. Install `xz-utils` to unpack the Node `.tar.xz` archive or choose the `.tar.gz` archive for your architecture. After installing Node, run `npm install --global pnpm@11.25.0`.

If your distribution lacks Python 3.12 or its `venv` or `pip` modules, install [uv](https://docs.astral.sh/uv/getting-started/installation/) with the standalone installer. Then run the following in the same shell. The installation check invokes `python3.12` by name.

```sh
uv python install 3.12
export PATH="$(uv python dir --bin):$PATH"
python3.12 --version
```

Check the versions, then clone once. If you already have a checkout, run the checks in its root and skip the clone.

```sh
node --version
pnpm --version
python3.12 --version
```

Expect `v24.x`, `11.25.0` and `Python 3.12.x`.

```sh
git clone --branch main https://github.com/ThinkFlowLab/hyperbot.git
cd hyperbot
```

## Verify a source checkout

Run this in the checkout before setting up a model account.

```sh
pnpm try:minimal
```

The command installs workspace dependencies, builds the platform and SDK,
and installs Python requirements in a temporary virtual environment. It
needs access to the package registries. The deployed minimal profile omits
optional adapters. An Agent Core Worker calls a local model fixture and the
check compares the reply and terminal event with the expected result.

The command reports installation and build time, then Worker startup time.
First imports in a fresh Python environment can take over a minute. This
local check waits up to two minutes for the Worker to start. If startup
times out, confirm Python 3.12 is on your path and check local CPU and disk
load before retrying. The reply check has its own deadline.

Look for `Verified local fixture reply` followed by a random reference code.
The check exits and removes the temporary deployment, Worker environment and
test database. Workspace dependencies and build output remain. The command
does not create a personal session, edit `.env` or call a paid model.

To practice a tool approval with a local fixture, follow the
[SDK rehearsal](sdk-first-app.md#practice-a-file-approval). It includes its own setup.

## Prepare the source tree

Run these commands from the repository root. `cp -n` preserves an existing configuration.

```sh
pnpm install --frozen-lockfile
pnpm build
cp -n .env.example .env
```

Install the Worker dependencies with one of these two methods. With Python 3.12 and pip, run

```sh
python3.12 -m venv .venv
.venv/bin/python -m pip install -r packages/agent-core/worker/requirements.txt
```

With uv, run

```sh
uv venv --python 3.12 .venv
uv pip install --python .venv/bin/python -r packages/agent-core/worker/requirements.txt
```

## Configure a model

Choose one route in the local `.env`. The interactive examples need tool calling. Requests to a hosted model may incur charges.

- **Default DeepSeek endpoint.** Set `DEEPSEEK_API_KEY`. Leave `HYPERBOT_MODEL_URL`, `HYPERBOT_MODEL` and `HYPERBOT_MODEL_KEY` unset for the defaults.
- **Another OpenAI-compatible endpoint.** Set the API base, exact model ID and endpoint key together. See the [local model example](getting-started.md#local-model-server) for a complete configuration.

Keep `.env` private. Restart the launcher after a change. For the browser walkthrough, [start Chat now](tutorials/chat-checklist.md#1-open-chat).

## Start the personal service

In terminal one, run

```sh
pnpm bot:serve
```

Wait for `Hyperbot personal Bot ready at` and leave the process running. The launcher starts a loopback API and Worker, then writes the current address and credential to a private session file. The API port can change on restart.

## Send and resume a message

Open terminal two in the same repository directory. If you set `HYPERBOT_PERSONAL_DIR`, use the same value here. Leave `HYPERBOT_API_URL` unset to use the local session.

```sh
pnpm bot "Suggest a short heading for my weekly release notes."
pnpm bot "Use that heading in a one-sentence introduction."
```

Check that the second answer includes the heading from the first. Both commands use the same private conversation.

If a tool asks for permission, inspect its arguments. At `Allow once? [y/N]`, press Enter to deny or type `y` to approve once. A pending request can print a resume command and exit with code 2. Run `pnpm bot --resume <run-id>` with the printed ID to continue the task. Sending the original text again creates a new submission.

Stop the service with Ctrl+C in terminal one. The launcher removes its session file and keeps the database. Restart it from the same data directory to continue. For `First start pnpm bot:serve.` or a missing conversation, check [the launcher, address and identity](reference/launchers.md#why-did-my-bot-disappear).

## Choose your next step

| Goal | Configuration | Verify |
| --- | --- | --- |
| Open Chat or Task Workbench | [Launch local Chat](tutorials/chat-checklist.md) or [register a separate app](getting-started.md#register-a-browser-application). | Sign in with the app's access key and open a conversation. |
| Build a custom client | [Run the SDK tutorial](sdk-first-app.md). | The example reads its finished reply from the conversation snapshot. |
| Review a tool request on current main | [Approve a file](sdk-first-app.md#approve-a-file-and-recover-a-lost-response). | Resume with the printed key and verify the downloaded Markdown file. |
| Use Bot memory | [Save a note or enable capture](sdk-guide.md#memory-and-context). | Open a new conversation with the same Bot and inspect the recalled context. |
| Add members and Bots to a group | Start the API with the application profile and follow [Group routing](api.md#groups-and-handoffs). | Observe each Bot's reply under its own identity. |
| Enable code execution | Build the [Sandbox image](sandbox.md) before starting the service. | Run a calculation with the desktop asleep. |
| Read mail or schedule a task | [Configure Composio and automation](automation.md). | Connect the user's account or inspect the first scheduled occurrence. |

For installation failures, missing tools or delivery issues, [look up the first error](errors.md#find-the-failing-step).
