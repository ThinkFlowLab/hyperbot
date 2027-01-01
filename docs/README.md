# Hyperbot documentation

Hyperbot runs persistent Bots for your application. A Bot can answer in a conversation, wait for a person to review a file, and finish while the client is disconnected. The TypeScript host stores the task and its results. A Python Worker runs openJiuwen Agent Core. Chat and Task Workbench are optional clients.

## Start here

Choose **one** starting point. The source examples on this page target `main`. For a pinned deployment, match the [published version](https://github.com/ThinkFlowLab/hyperbot/releases) to its [release guide](releases/v0.0.6-nightly.20270102.md) and use the docs at that tag.

| I want to… | Start with | How I know it worked |
| --- | --- | --- |
| Check a fresh checkout without a model key | [Run `pnpm try:minimal`](quickstart.md#verify-a-source-checkout) | A random reference code matches the local fixture reply. |
| Review a write without a model key | [Run `pnpm try:sdk`](sdk-first-app.md#practice-a-file-approval) | Approving downloads `handover.md`. Declining leaves no file. |
| Use my own model in a terminal | [Start a personal Bot](quickstart.md#start-the-personal-service) | A follow-up reuses the heading from the first answer. |
| Use the browser | [Make a release checklist in Chat](tutorials/chat-checklist.md) | Reopen the conversation and download the approved checklist. |
| Build a client | [Node conversation](sdk-first-app.md#connect-to-a-model) · [Python task](tutorials/python-run.md) | Read the saved result when the original client exits. |
| Run a service for other people | [Separate API and Worker](getting-started.md#separate-api-and-worker) · [Register clients](getting-started.md#register-a-browser-application) | Check readiness and sign in as an application user. |

## Find a page by task

| Area | Begin with | Go further |
| --- | --- | --- |
| Chat | [Create a Bot and save a file](tutorials/chat-checklist.md) | [Review a draft with two Bots](how-to/group-review.md) · [Run an installed CLI](getting-started.md#local-agent-harnesses) |
| Memory | [Choose history or memory](concepts.md#what-persists) | [Inspect recalled context](sdk-guide.md#memory-and-context) · [Group decisions](api.md#group-decisions) |
| Client integration | [Choose an integration boundary](concepts.md#choose-an-integration-boundary) | [TypeScript](sdk-guide.md) · [Python](api.md#python-client) · [HTTP and SSE](api.md#api-map) · [Trusted host](../examples/trusted-host/README.md) |
| Execution | [Follow a message](concepts.md#follow-one-message) | [Reconnect and recover a run](how-to/recover-a-run.md) · [Steer ongoing work](sdk-guide.md#submit-work-and-steer-an-active-run) |
| Files and tools | [Upload and deliver files](sdk-guide.md#files-and-delivery) | [Office generation](extensions.md#powerpoint-file-generation) · [Sandbox](sandbox.md) · [Persistent computers](computers.md) |
| Integrations | [Configure a connected app](getting-started.md#connect-apps-locally) | [GitHub](operations.md#native-github) · [Search](extensions.md#web-search) · [Webhooks and schedules](automation.md) |
| Plugins | [Package ownership](architecture.md) | [Build an Agent](../examples/agent-starter/README.md) · [Replace a plugin](extensions.md#replace-a-plugin) |
| Operations | [Choose a launcher and check access](reference/launchers.md) | [Configuration](operations.md#configuration) · [Backup and restore](operations.md#backup-restore-and-migrations) · [Changelog](../CHANGELOG.md) |

## When something goes wrong

- **No connection or sign-in fails.** Match the [URL and credential](reference/launchers.md#which-credential-goes-where) to the process, then [probe the API](reference/launchers.md#check-the-running-api).
- **A task appears stuck or a file is missing.** Start with the [run ID and current state](how-to/recover-a-run.md#read-the-current-state). Check publication separately from execution.
- **An API request failed.** Look up [errors and recovery](errors.md), [HTTP routes](api.md#api-map) or a [TypeScript signature](sdk-reference.md).

## Develop and verify

Read the [development conventions](../AGENTS.md), [testing taxonomy](development/testing.md), [roadmap](development-goal.md) and [design decisions](decisions/README.md). Choose a check from the [verification map](../.agents/skills/hyperbot-verify/features.md) or [browser and SDK acceptance guide](browser-acceptance.md). The [advanced catalog](advanced-browser-benchmark.md) defines expected product behavior. For evaluation conditions and scoring see [GAIA](benchmarks/gaia-2023/README.md), [memory evaluation](memory-evaluation.md) and [execution nightly](benchmarks/execution.md).

Browse all [tutorials](tutorials/README.md) · [how-to guides](how-to/README.md) · [reference](reference/README.md) · [explanations](explanation/README.md).
