# Run your first Bot

This tutorial starts a single-user Bot from the v0.0.5 source on macOS or Linux. You will send a message, continue the same conversation and locate the next integration point. For the prebuilt Linux x64 server, follow the [release installation procedure](releases/v0.0.5.md).

## Prerequisites

Install Git, Node.js 24, pnpm 11.25.0 and Python 3.12 with `venv` and `pip`. On bare Debian, install `git`, `ca-certificates` and `curl` first. Install `xz-utils` to unpack the Node `.tar.xz` archive or choose the `.tar.gz` archive for your architecture. After installing Node, run `npm install --global pnpm@11.25.0`.

If your distribution lacks Python 3.12 or its `venv` or `pip` modules, install [uv](https://docs.astral.sh/uv/getting-started/installation/) with the standalone installer. Then run the following in the same shell. The installation check invokes `python3.12` by name.

```sh
uv python install 3.12
export PATH="$(uv python dir --bin):$PATH"
python3.12 --version
```

The personal service needs a model with tool calling. Use the default DeepSeek endpoint or a [local model server](getting-started.md#local-model-server).

## Verify a source checkout

On the current main branch you can check your installation before setting
up a model account. Run this from a fresh checkout.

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

## Start the personal service

```sh
git clone --branch v0.0.5 https://github.com/ThinkFlowLab/hyperbot.git
cd hyperbot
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

Set `DEEPSEEK_API_KEY` in the local `.env` file or follow the [local model instructions](getting-started.md#local-model-server). Run `pnpm bot:serve` in this terminal. The personal launcher creates local credentials and starts the API and Worker on loopback. Keep that process running.

## Send and resume a message

On main, you can also [use the SDK with this running launcher](sdk-first-app.md)
to approve and download a file in a separate tutorial account. Keep the
personal session file private.

In a second terminal, open the repository directory and run:

```sh
pnpm bot "Suggest a short heading for my weekly release notes."
pnpm bot "Use that heading in a one-sentence introduction."
```

Both commands use the same private conversation. The second answer should use the first heading. If a tool requests input or permission, the terminal shows the pending action. Use `pnpm bot --resume <run-id>` to return to a waiting task in a later terminal session.

## Choose your next step

| Goal | Configuration | Verify |
| --- | --- | --- |
| Open Chat or Task Workbench | [Register the application and issue its credential](getting-started.md#browser-applications). | Sign in with the app's access key and open a conversation. |
| Build a custom client | [Run the SDK tutorial](sdk-first-app.md). | The example reads its finished reply from the conversation snapshot. |
| Review a tool request on current main | [Approve a file](sdk-first-app.md#approve-a-file-and-recover-a-lost-response). | Resume with the printed key and verify the downloaded Markdown file. |
| Use Bot memory | [Save a note or enable capture](sdk-guide.md#memory-and-context). | Open a new conversation with the same Bot and inspect the recalled context. |
| Add members and Bots to a group | Start the API with the application profile and follow [Group routing](api.md#groups-and-handoffs). | Observe each Bot's reply under its own identity. |
| Enable code execution | Build the [Sandbox image](sandbox.md) before starting the service. | Run a calculation with the desktop asleep. |
| Read mail or schedule a task | [Configure Composio and automation](automation.md). | Connect the user's account or inspect the first scheduled occurrence. |

If startup fails, check model configuration and Worker health in [Operations](operations.md). If a Bot reports few tools, inspect the loaded profile, Bot grants and connected account. Deferred tools expose their schemas after discovery. See [Errors and recovery](errors.md) for file and delivery failures.
