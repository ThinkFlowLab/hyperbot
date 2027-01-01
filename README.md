<h1 align="center">
  <img src="docs/assets/readme-banner.svg" width="960" alt="Hyperbot">
</h1>

<p align="center"><strong>A lightweight, plugin-based platform for building bot applications.</strong></p>

<p align="center">
  <a href="#benchmarks">Benchmarks</a> ·
  <a href="#quickstart">Quickstart</a> ·
  <a href="#plugins">Plugins</a> ·
  <a href="#runtime-configuration">Configuration</a> ·
  <a href="docs/architecture.md">Architecture</a> ·
  <a href="docs/README.md">Docs</a> ·
  <a href="https://thinkflowlab.github.io/hyperbot/">Live dashboard</a>
</p>

<p align="center">
  <a href="https://github.com/ThinkFlowLab/hyperbot/actions/workflows/ci.yml"><img src="https://github.com/ThinkFlowLab/hyperbot/actions/workflows/ci.yml/badge.svg?branch=main" alt="Hyperbot CI"></a>
  <a href="#benchmarks"><img src="https://img.shields.io/badge/GAIA%202023%20Validation-89.1%25%20(147%2F165)-2ea44f" alt="GAIA 2023 Validation: 89.1% (147/165)"></a>
  <a href="https://thinkflowlab.github.io/hyperbot/#bench"><img src="https://img.shields.io/badge/Nightly%20Bench-live%20dashboard-6c50eb" alt="Nightly Bench live dashboard"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-Apache--2.0-blue" alt="Apache-2.0 license"></a>
</p>

Each Bot has its own instructions, memory, tools, and Computer. In chat it can search its saved preferences and agreements across conversations. Build on the TypeScript SDK, HTTP API, or resumable SSE. The headless runtime uses openJiuwen Agent Core's `PersistentAgent` and ships with optional Chat and Task Workbench apps.

<p align="center">
  <img src="docs/assets/chat-conversation.png" width="960" alt="Hyperbot Chat: a multi-turn conversation where Atlas drafts a launch plan, saves it as a Markdown checklist after approval, and answers a follow-up from the earlier turns">
</p>

[Run your first Bot](docs/quickstart.md) · [Build your first SDK app](docs/sdk-first-app.md) · [Install v0.0.6-nightly.20270102](docs/releases/v0.0.6-nightly.20270102.md) · [Watch the Chat demo](docs/assets/demo.mp4?raw=true)

## Highlights

- **Strong results on public benchmarks.** 89.1% on GAIA 2023 Validation with `deepseek-flash`. See [Benchmarks](#benchmarks).
- **Persistent Bots with memory.** Each Bot keeps its own instructions, versioned memory and scoped retrieval, with Chinese-aware full-text search across conversations. This works out of the box with no BGE or other external or local embedding model required.
- **Chat formatting.** Bot replies render Markdown tables, code blocks and inline or display LaTeX locally. Wide tables and equations scroll within the reply.
- **Tools, files and approvals.** Web search, webpage fetch, local PDF, Word and Excel reading, editable Word, Excel and PowerPoint generation, and file delivery in chat. Write and desktop actions ask for approval.
- **Local sandbox and Computers.** `local_bash` runs under DeepSeek Harness OS confinement (bubblewrap/Seatbelt) without Docker. Docker sandbox tools and persistent per-Bot desktops are optional.
- **Local agent harnesses.** A Bot can run an installed CLI such as Codex, Claude Code, Cursor Agent, Gemini CLI, OpenCode, Pi or GitHub Copilot through the bundled native runner, with Hyperbot-owned sessions and scoped memory.
- **Plugin architecture.** `@hyperbot/runtime` manages plugin lifecycle, and profiles assemble the packages an application needs. TypeScript SDK, HTTP API and resumable SSE.
- **Transparent nightly evaluation.** GAIA runs on a schedule, and the [dashboard](https://thinkflowlab.github.io/hyperbot/#bench) publishes accuracy trends, level breakdowns, latency, token cache rates and tool diagnostics.

## Benchmarks

Hyperbot's peak scheduled nightly run with `deepseek-flash` scored **147/165 = 89.1%** on GAIA 2023 Validation (Level 1 94.3%, Level 2 89.5%, Level 3 76.9%), [run 51402111213](https://github.com/ThinkFlowLab/hyperbot/actions/runs/51402111213).

<p align="center"><img src="docs/assets/gaia-benchmark.png" width="900" alt="GAIA 2023 Validation benchmark comparison: Hyperbot 89.1% vs Gemini CLI, OpenHands, Codex, MiroThinker-1.7 and Claude Code with recent frontier models"></p>

<p align="center"><sub>Compared with recent agent products and harnesses on the same 165-question GAIA 2023 validation split: <a href="https://github.com/OpenHands/openhands-index-results/blob/main/alternative_agents/acp-gemini/Gemini-3.1-Pro/scores.json">Gemini CLI</a> + Gemini 3.1 Pro, <a href="https://github.com/OpenHands/openhands-index-results/blob/main/results/GPT-5.5/scores.json">OpenHands</a> + GPT-5.5, <a href="https://github.com/OpenHands/openhands-index-results/blob/main/alternative_agents/acp-codex/GPT-5.5/scores.json">Codex</a> + GPT-5.5, <a href="https://github.com/OpenHands/openhands-index-results/blob/main/results/claude-fable-5/scores.json">OpenHands</a> + Claude Fable 5, <a href="https://github.com/MiroMindAI/MiroThinker">MiroThinker-1.7</a>, and <a href="https://github.com/OpenHands/openhands-index-results/blob/main/alternative_agents/acp-claude/claude-opus-4-7/scores.json">Claude Code</a> + Claude Opus 4.7. See the <a href="https://thinkflowlab.github.io/hyperbot/#bench">live Nightly Bench dashboard</a> and <a href="docs/benchmarks/gaia-2023/README.md">GAIA evaluation notes</a>.</sub></p>

On the full 500-question LongMemEval_S, Hyperbot scored **431/500 = 86.2%** with **94.7% evidence recall**, using native SQLite FTS5 cross-conversation search with no BGE, embedding model or vector database. All 500 questions completed on the first pass, with no timeouts or reruns.

<p align="center"><img src="docs/assets/longmemeval-benchmark.png" width="900" alt="LongMemEval_S full 500-question benchmark comparison: Hyperbot 86.2% with SQLite FTS5 and no BGE vs Hindsight, Mem0, Honcho, Zep, Mastra, Supermemory and full-context Claude Haiku 4.5"></p>

<p align="center"><sub>Published full 500-question LongMemEval_S results with recent models: <a href="https://arxiv.org/abs/2512.12818">Hindsight</a> + Gemini 3 Pro, <a href="https://github.com/mem0ai/memory-benchmarks">Mem0 OSS</a> + GPT-5, <a href="https://plasticlabs.ai/blog/research/Benchmarking-Honcho">Honcho</a> + Claude Haiku 4.5 (also the full-context Claude Haiku 4.5 baseline), <a href="https://www.getzep.com/research/memory-benchmarks/">Zep</a> + GPT-5.4, <a href="https://mastra.ai/research/observational-memory">Mastra</a> + Gemini 3 Flash, and <a href="https://supermemory.ai/research/longmembench/">supermemory</a> + Gemini 3 Pro. See <a href="docs/memory-evaluation.md">memory evaluation notes</a>.</sub></p>

## Quickstart

Install Git, Node.js 24, pnpm 11.25.0 and Python 3.12 with `venv` and `pip` on macOS or Linux.
On bare Debian, install `xz-utils` for Node's `.tar.xz` archive. If Python 3.12 or
its environment tools are missing, use the [uv setup](docs/quickstart.md#prerequisites).

From a [fresh checkout of main](docs/quickstart.md#prerequisites), run `pnpm try:minimal` to verify a first Bot reply without
an API key. This [installation check](docs/quickstart.md#verify-a-source-checkout)
uses a local model fixture and exits. To try a real approval and file
download with the same local setup, run [`pnpm try:sdk`](docs/sdk-first-app.md#practice-a-file-approval).

For an interactive Bot, use an OpenAI-compatible endpoint with tool calling.
A [local model server](docs/getting-started.md#local-model-server) can supply the model instead of DeepSeek.

```sh
pnpm install --frozen-lockfile
pnpm build
python3.12 -m venv .venv
.venv/bin/python -m pip install -r packages/agent-core/worker/requirements.txt
cp -n .env.example .env
```

Set `DEEPSEEK_API_KEY` in `.env`, then run `pnpm bot:serve`. The Worker defaults to `deepseek-flash` on the official DeepSeek API. From a second terminal, try `pnpm bot "Help me prioritize today's tasks."`

[Create and download a checklist in Chat](docs/tutorials/chat-checklist.md) · [Choose a launcher](docs/reference/launchers.md) · [Build a Python client](docs/tutorials/python-run.md)

## Full local app

One command starts the API, Worker, and Chat UI with web search, webpage fetch, PowerPoint, and a usable sandbox. Without Docker, Hyperbot offers `local_bash` under DeepSeek Harness OS process confinement (bubblewrap/Seatbelt). With image `hyperbot-sandbox:python3.12`, Docker `sandbox_python` / `sandbox_bash` are also available. Computer Shell turns on when a desktop image is configured.

```sh
pnpm build && pnpm build:chat
cp -n .env.example .env   # set DEEPSEEK_API_KEY
pnpm full
```

Open the printed Chat URL. The default launcher prints the access key when it first creates it. On restart use the [saved access key](docs/reference/launchers.md#which-credential-goes-where). New Bots enable all server-available tools by default (including `web_search`, `fetch_webpage`, Word/Excel/PowerPoint generation, and `local_bash` under OS confinement). Write and desktop actions still ask for approval. Private chats keep their offline scratch directory across follow-ups on the same host. Other runs get separate directories. Managed directories are removed when the host closes. Set `HYPERBOT_LOCAL_WORKSPACE` only to deliberately share a dedicated, non-sensitive folder across runs. Never point it at server data or a repository containing secrets.

In **New Bot**, choose **Runtime → Local harness** to run an [installed CLI](docs/getting-started.md#local-agent-harnesses). The built-in runtime remains the default.

For built-in Bots, **New Bot** and the **Create Bot** proposal form preselect all available tools by default. When you have **Computer** access, this includes the desktop tools the server offers, such as screen control and requesting human takeover. A proposal with an explicit tool list starts with just those available tools selected, including an empty selection for `[]`. Review the selection before creating the Bot.

In **New Bot**, use **Customize instructions & tools** to change the selection. Use **None** to clear the selection (standalone `pnpm chat` also honors `HYPERBOT_CHAT_TOOL_PRESET=none`). Adjust individual grants in **Settings → Tools** later. Restarting keeps existing grants and revocations. Bots created via the HTTP API / SDK without an explicit `enabledTools` array—as well as Bots bootstrapped by `pnpm bot:serve` and `pnpm full`—also enable all available tools by default (pass `enabledTools: []` or a specific subset to restrict them). The `local_bash` tool stays offline even when Docker networking is enabled. If a proxy maps public domains to non-public IPs, `fetch_webpage` reports `non_public_resolution`. Check the host's DNS configuration or [configure a trusted proxy](docs/extensions.md#native-web-research) before retrying.

Install the [GitHub CLI](https://cli.github.com/) on the local API host and select **Connected apps → GitHub CLI → Connect**. [Enter the device code on GitHub](docs/operations.md#sign-in-with-a-device-code). The default local operator can use this connector without Composio.

For offline Python and NumPy without Docker, install [uv](https://docs.astral.sh/uv/getting-started/installation/), run `pnpm setup:local-python` and restart Hyperbot. See [Python in a private shell](docs/sandbox.md#python-in-a-private-shell).

Optional: `docker build -t hyperbot-sandbox:python3.12 packages/sandbox/image` for Docker sandbox tools. Docker tasks use [bridge networking](docs/sandbox.md#docker-sandbox-networking) by default. Set `HYPERBOT_SANDBOX_NETWORK=none` for offline tasks. Set `HYPERBOT_DESKTOP_IMAGE` for persistent Bot computers, and `HYPERBOT_COMPOSIO_API_KEY` for connected apps.

`localBashToolsPlugin` from `@hyperbot/sandbox`, web research (`@hyperbot/web-search`), and Office document generation (`@hyperbot/docx`, `@hyperbot/xlsx`, `@hyperbot/pptx`) are registered by default whenever `local-tools` is enabled and the optional packages are installed. `local_bash` requires Linux bubblewrap/Landlock or macOS Seatbelt and fails closed if private filesystem and network isolation are unavailable.

## Runtime configuration

Hyperbot reads its configuration from environment variables. The launchers `pnpm bot:serve`, `pnpm bot` and `pnpm full` load `.env` from the working directory. The standalone API, Worker and reference apps read only their process environment, so export the values first ([Getting started](docs/getting-started.md#separate-api-and-worker)). Start from [.env.example](.env.example). The tables in [Operations](docs/operations.md#configuration) list the same settings by area.

### Server, Worker and model

| Variable | Default | Enables / purpose |
| --- | --- | --- |
| `HYPERBOT_API_TOKEN` | Required by `pnpm start` and the headless launcher; at least 24 printable characters | Deployment administrator credential for the HTTP API. Must differ from `HYPERBOT_WORKER_TOKEN`. The `pnpm full` and `pnpm bot:serve` launchers generate one when it is unset. |
| `HYPERBOT_WORKER_TOKEN` | Required by the standalone Worker and `pnpm start`; generated per start by the headless launcher | Shared secret between the API and the Python Worker. |
| `HYPERBOT_HOST` | `127.0.0.1` (container image sets `0.0.0.0`) | API listen address. The Worker and agent callback channel always stay on `127.0.0.1`. |
| `HYPERBOT_PORT` | `8701` | API port. `pnpm full` uses `0` (an available port) unless set. |
| `HYPERBOT_WORKER_PORT` | `8702` (headless launcher: `0`) | Loopback port of the Worker. |
| `HYPERBOT_WORKER_URL` | `http://127.0.0.1:8702` | Worker address used by the API. Must be a loopback HTTP URL. |
| `HYPERBOT_DB` | `data/hyperbot.sqlite` | SQLite database path. Wins over `HYPERBOT_DATA_DIR`. |
| `HYPERBOT_DATA_DIR` | Unset (container image sets `/data`) | One data root: the database, `artifacts/` and the default `github.key` live in it. |
| `HYPERBOT_LOG_LEVEL` | `info` | API log level. |
| `HYPERBOT_MAX_ACTIVE_RUNS` | `2` (allowed 1–16; `pnpm bot:serve` uses `1`) | Maximum number of runs executed at the same time. |
| `HYPERBOT_WORKER_CONTROL_TIMEOUT_SECONDS` | `0` (per-operation defaults); 1–3600 | How long the Worker waits for control operations. Set `240` on both the API and the Worker for long research jobs under load. |
| `HYPERBOT_PYTHON` | Bundled `.venv`, then `.venv/bin/python`, then `python3.12` | Python 3.12 executable that runs the Worker (used by the headless and local launchers). |
| `HYPERBOT_PROFILE` | `personal` (`pnpm full`: `examples/full-local.profile.json`) | Startup profile: `personal`, `application`, `minimal`, or a JSON profile with `base`, `extensions` and `disableFeatures`. |
| `DEEPSEEK_API_KEY` | Required for the official DeepSeek API | Model credential for the Worker; also enables the default `web_search` tool. |
| `HYPERBOT_MODEL_URL` | `https://api.deepseek.com` | Model API base URL. A non-DeepSeek endpoint also requires `HYPERBOT_MODEL` and `HYPERBOT_MODEL_KEY`. |
| `HYPERBOT_MODEL` | `deepseek-flash` on the official DeepSeek API | Model ID. |
| `HYPERBOT_MODEL_KEY` | Unset | Credential for an explicit model endpoint. |
| `HYPERBOT_MODEL_ACCEPTS_IMAGES` | `1`; `0` for official `deepseek-v4-pro` or other-endpoint `deepseek-v4-flash` | `0` treats the model as text-only, `1` as vision-capable. |
| `HYPERBOT_ALLOW_INSECURE_MODEL_HTTP` | Off | `1` or `true` allows a plain-HTTP `HYPERBOT_MODEL_URL` on a non-loopback host, for a gateway on a trusted private network. |
| `HYPERBOT_SCOPED_GROUP_MEMORY` | Off | `1` enables the [scoped group memory](docs/api.md#scoped-group-memory) policy. |

### Tools, sandbox and local harnesses

| Variable | Default | Enables / purpose |
| --- | --- | --- |
| `HYPERBOT_LOCAL_WORKSPACE_SCOPE` | `conversation` for managed private chats | [Continue a private project](docs/sandbox.md#continue-a-private-project) across messages on one host. Set to `run` for a fresh managed directory per run. |
| `HYPERBOT_LOCAL_WORKSPACE` | Unset | Shared workspace root for `local_bash` (registered by default when `local-tools` is enabled; requires Linux bubblewrap/Landlock or macOS Seatbelt). Use only a dedicated, non-sensitive folder. |
| `HYPERBOT_SANDBOX_NETWORK` | `bridge` | Docker sandbox networking; `none` keeps `sandbox_python` / `sandbox_bash` offline. Docker sandbox tools load when the image `hyperbot-sandbox:python3.12` is present. |
| `HYPERBOT_DOCKER_COMMAND` | `docker` | Docker client used for sandbox tools, desktops and desktop backups. |
| `HYPERBOT_LOCAL_HARNESSES` | Unset (off); `pnpm full` local operator uses `*` | Comma-separated local CLI IDs (`codex`, `claude`, `cursor`, `gemini`, `opencode`, `pi`, `copilot`) that Bots may run as [local harnesses](docs/getting-started.md#local-agent-harnesses). `*` allows all installed ones; an empty value disables them. |
| `HYPERBOT_WEB_PROXY`, `HYPERBOT_WEB_PROXY_HOSTS` | Unset | Trusted HTTP CONNECT proxy on the Worker for `fetch_webpage` on listed exact HTTPS hosts, for fake-IP TUN setups. |
| `AUDIO_API_KEY`, `AUDIO_TRANSCRIPTION_MODEL`, `AUDIO_BASE_URL` | Unset (audio reading off) | Transcription provider for MP3 and WAV attachments read by the Worker. |

### Bot computers

| Variable | Default | Enables / purpose |
| --- | --- | --- |
| `HYPERBOT_DESKTOP_IMAGE` | Unset (no desktop backend) | Docker image for persistent per-Bot computers; also includes desktop profiles in `pnpm backup`. |
| `HYPERBOT_DESKTOP_SOCKET`, `HYPERBOT_DESKTOP_TOKEN` | Unset | Run desktops in a separate [`pnpm desktop` host](docs/computers.md#dedicated-desktop-host). The socket is an absolute Unix socket path; the token needs 24–256 printable characters, distinct from the API and Worker secrets. |
| `HYPERBOT_DESKTOP_LIMIT` | `2` | Maximum active computers. |
| `HYPERBOT_DESKTOP_IDLE_MS` | `600000` | Idle time before a computer sleeps. |
| `HYPERBOT_DESKTOP_MEMORY`, `HYPERBOT_DESKTOP_SHM_SIZE`, `HYPERBOT_DESKTOP_CPUS`, `HYPERBOT_DESKTOP_PIDS_LIMIT` | `3072m`, `512m`, `3`, `512` | Resource limits of each desktop container. |
| `HYPERBOT_DESKTOP_TRUST_DIR` | Unset | Private directory for per-Bot desktop root certificates. |
| `HYPERBOT_DESKTOP_PROXY`, `HYPERBOT_DESKTOP_PROXY_HOSTS` | Unset | Trusted proxy for desktop browser and `curl` HTTPS on listed exact DNS names. |

### Connected apps

| Variable | Default | Enables / purpose |
| --- | --- | --- |
| `HYPERBOT_COMPOSIO_API_KEY` | Unset | Composio project key; enables the Composio connector and app discovery. |
| `HYPERBOT_COMPOSIO_TOOLKITS` | Unset (discover the project's apps) | JSON toolkit policy that restricts apps and tools and can configure triggers. |
| `HYPERBOT_COMPOSIO_WEBHOOK_SECRET` | Unset | Verifies Composio trigger events sent to `/v1/hooks/composio`. |
| `HYPERBOT_PUBLIC_URL` | `http://127.0.0.1:<HYPERBOT_PORT or 8701>` | Public URL that hosted app authorization returns to. |
| `HYPERBOT_COMPOSIO_USER_DIR` | Unset | Private directory of per-user Composio project keys for [hosted Chat](docs/operations.md#hosted-chat-sessions). |
| `HYPERBOT_GITHUB_KEY_FILE` | Unset; with `HYPERBOT_LOCAL_OPERATOR_FILE`, `github.key` beside the database | Private encryption key path for GitHub CLI device login. An empty value disables the local default. |
| `HYPERBOT_GITHUB_OAUTH_CLIENT_ID` | Unset (uses `gh`) | GitHub OAuth App client ID for device login. |
| `HYPERBOT_GITHUB_ACCOUNTS_FILE` | Unset | JSON file of [native GitHub accounts](docs/operations.md#read-only-selected-repositories) with read-only access to selected repositories. |
| `HYPERBOT_VAULT_KEY` | Unset | Base64 32-byte key read by `vaultPlugin` when no key argument is passed, for the optional local vault. |
| `HYPERBOT_LOCAL_OPERATOR_FILE` | Unset (set by `pnpm full` for its local operator) | Marks a standalone local-operator API: enables the default `github.key` and lets that operator use local harnesses. |

### Chat, Task Workbench and launchers

| Variable | Default | Enables / purpose |
| --- | --- | --- |
| `HYPERBOT_API_URL` | `http://127.0.0.1:8701` | API address used by Chat, the Task Workbench, `pnpm bot` and `doctor`. |
| `HYPERBOT_CHAT_CREDENTIAL`, `HYPERBOT_CHAT_ACCESS_KEY` | Required unless `HYPERBOT_CHAT_ACCOUNTS_FILE` is set; `pnpm full` generates and saves them | Chat's API credential and browser sign-in key (at least 24 characters). |
| `HYPERBOT_CHAT_ACCOUNTS_FILE` | Unset | JSON file of credential and access-key pairs for [multiple Chat users](docs/getting-started.md#multiple-users). |
| `HYPERBOT_CHAT_PORT` | `8710` | Chat port on `127.0.0.1`. |
| `HYPERBOT_CHAT_ORIGIN` | Unset | Application origin sent to the API when the app registration has an origin allowlist. |
| `HYPERBOT_CHAT_TOOL_PRESET` | Unset (tools preselected) | `none` leaves the tool choices unchecked for standalone `pnpm chat`. The full launcher supplies its own preset. |
| `HYPERBOT_TASK_CREDENTIAL`, `HYPERBOT_TASK_ACCESS_KEY`, `HYPERBOT_TASK_ACCOUNTS_FILE`, `HYPERBOT_TASK_PORT`, `HYPERBOT_TASK_ORIGIN` | Port `8720`; otherwise as for Chat | Same settings for the Task Workbench. |
| `HYPERBOT_PERSONAL_DIR` | `data/personal` | Data directory of `pnpm bot:serve`. |
| `HYPERBOT_FULL_DIR` | `HYPERBOT_PERSONAL_DIR`, then `data/full-local` | Data directory of `pnpm full`. |
| `HYPERBOT_BOT_ID` | Unset | Selects the Bot when the launchers or `pnpm bot` find more than one. |

### Commands

| Command | Purpose |
| --- | --- |
| `pnpm start` | Standalone API (`--migrate-only` migrates the database and exits). |
| `pnpm headless` / `hyperbot-headless [serve\|doctor]` | Supervises the Worker and API together; `doctor` prints diagnostics. |
| `pnpm bot:serve`, `pnpm bot "..."` (`--resume <run-id>`) | Personal Bot server and terminal client. |
| `pnpm full` | API, Worker and Chat with the full-local profile. |
| `pnpm chat`, `pnpm task` | Chat UI and Task Workbench. |
| `pnpm desktop` | Separate desktop host. |
| `pnpm backup create\|verify\|restore <dir>` | Offline backup, verification and restore. |

## Architecture

```mermaid
flowchart LR
  Clients["Chat · Task Workbench · CLI · SDK apps"] <-->|"HTTP + resumable SSE"| API["Hyperbot API"]
  API --> Runtime["Plugin runtime + execution queue"]
  Runtime <--> DB[("SQLite state, memory, approvals")]
  Runtime --> Worker["Python Worker · openJiuwen Agent Core"]
  Worker --> Model["OpenAI-compatible model"]
  Runtime --> Tools["Tools · sandbox · Computers · MCP · Composio"]
```

A TypeScript host manages identity, conversations, files and delivery. The Python Worker runs openJiuwen Agent Core. Profiles choose which plugins are active. [Architecture and embedding](docs/architecture.md)

## Plugins

`@hyperbot/runtime` manages plugin lifecycle. `@hyperbot/platform` assembles a profile and embeds the runtime in TypeScript apps. [Architecture and embedding](docs/architecture.md)

| Package | Responsibility |
| --- | --- |
| `@hyperbot/agent-core` | Persistent Agent Core runs, adaptive replies, model selection, context compaction, Bot memory, and local PDF, Word, and Excel reading |
| `@hyperbot/execution` | Durable task queue and recovery, local tools, attachment access, and handoff tools |
| `@hyperbot/memory` · `@hyperbot/memory-sqlite` | [Bot memory](docs/memory-evaluation.md), version history, scoped retrieval and Chinese-aware full-text search |
| `@hyperbot/persistence` | SQLite conversations, approvals, and checkpoints, plus Bot memory, artifact storage, and group routing policies |
| `@hyperbot/events` | Run and conversation notifications after durable state changes |
| `@hyperbot/sandbox` | Docker sandbox tools when `hyperbot-sandbox:python3.12` is installed, plus host `local_bash` under DSH OS confinement (no Docker required) |
| `@hyperbot/computer` | Per-Bot desktop, screen viewing, browser and desktop input, and file transfer |
| `@hyperbot/composio` | App catalog, account authorization, app tools, and triggers |
| `@hyperbot/automation` | Scheduled runs, inbound webhooks, and opt-in schedule creation from chat |
| `@hyperbot/http` | API and resumable SSE for clients, including the optional `@hyperbot/chat` and `@hyperbot/local-app` interfaces |

<details>
<summary><strong>Optional extensions</strong> · PPTX, MCP, skills, hooks, steering, and usage caps</summary>

| Package | Plugin | Responsibility |
| --- | --- | --- |
| `@hyperbot/computer-shell` | `computerShellPlugin` | Discover an authorized command shell on the Bot's persistent Computer. [Setup](docs/computers.md#optional-computer-shell) |
| `@hyperbot/pdf` | `pdfPlugin` | PDF skill and approved text document downloads. |
| `@hyperbot/docx` | `docxPlugin` | Word skill, editable documents and approved downloads. [Setup](docs/extensions.md#word-document-generation) |
| `@hyperbot/xlsx` | `xlsxPlugin` | Excel skill, editable workbooks and approved downloads. [Setup](docs/extensions.md#excel-workbook-generation) |
| `@hyperbot/pptx` | `pptxPlugin` | Agent Core presentation Skill, editable PowerPoint generation, optional render validation, and Chat downloads. [Setup](docs/extensions.md#powerpoint-file-generation) |
| `@hyperbot/mcp` | `mcpPlugin` | Tools and resources from configured MCP servers |
| `@hyperbot/subagents` | `subagentsPlugin` | Private research and review tasks with resumable waits. [SDK](docs/sdk-guide.md#private-specialists) |
| `@hyperbot/session-search` | `sessionSearchPlugin` | Search earlier private conversations and read a matching turn |
| `@hyperbot/memory-semantic` | `semanticMemoryPlugin` | Optional vector recall alongside Agent Core BM25 |
| `@hyperbot/skills` | `nativeSkillsPlugin` | Grant-scoped Skill metadata, native discovery and on-demand reads |
| `@hyperbot/skills-filesystem` | `filesystemSkillsPlugin` | Refresh approved Skill directories without restarting |
| `@hyperbot/hooks` | `nativeRunHooksPlugin` | Scoped model guidance and tool restrictions |
| `@hyperbot/steering` | `nativeSteeringPlugin` | Custom grants for adding instructions during an active run |
| `@hyperbot/usage` | `modelCapsPlugin` | Server and Bot limits on model calls and tokens |

</details>

<details>
<summary><strong>Profiles and plugin configuration</strong></summary>

- `personal` is the default single-user profile with private chat. Configure a desktop backend or a Composio key to enable those integrations.
- `minimal` keeps private Agent Core runs, Bot memory, files, and local tools. It omits the bundled optional tool plugins (`local_bash`, web research, and Word/Excel/PowerPoint generation) to keep small-context and minimal setups lightweight.
- `application` adds group members, multiple Bots per conversation, and Bot handoff. It uses the same desktop and Composio configuration as `personal`.

List trusted extension modules in a JSON profile and point `HYPERBOT_PROFILE` to that file. [Write a tool](docs/extensions.md#example-tool) · [Replace a provider](docs/extensions.md#replace-a-plugin)

</details>

## Documentation

[Documentation home](docs/README.md) · [SDK guide](docs/sdk-guide.md) · [Method reference](docs/sdk-reference.md) · [Plugin development](docs/extensions.md) · [Operations](docs/operations.md) · [GAIA evaluation](docs/benchmarks/gaia-2023/README.md) · [Memory evaluation](docs/memory-evaluation.md) · [Nightly Bench dashboard](https://thinkflowlab.github.io/hyperbot/#bench)

## License

[Apache-2.0](LICENSE)
