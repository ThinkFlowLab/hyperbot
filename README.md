<h1 align="center">
  <img src="docs/assets/readme-banner.svg" width="960" alt="Hyperbot">
</h1>

<p align="center"><strong>A lightweight, plugin-based platform for building bot applications.</strong></p>

<p align="center">
  <a href="#benchmarks">Benchmarks</a> ·
  <a href="#quickstart">Quickstart</a> ·
  <a href="#plugins">Plugins</a> ·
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

[Run your first Bot](docs/quickstart.md) · [Build your first SDK app](docs/sdk-first-app.md) · [Install v0.0.4](docs/releases/v0.0.4.md) · [Watch the Chat demo](docs/assets/demo.mp4?raw=true)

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

With Node.js 24, pnpm 11.25.0 and Python 3.12 on macOS or Linux, run
`pnpm try:minimal` from a fresh checkout to verify a first Bot reply without
an API key. This [installation check](docs/quickstart.md#verify-a-source-checkout)
uses a local model fixture and exits. To try a real approval and file
download with the same local setup, run [`pnpm try:sdk`](docs/sdk-first-app.md#practice-a-file-approval).

For an interactive Bot, use an OpenAI-compatible endpoint with tool calling.

```sh
pnpm install --frozen-lockfile
pnpm build
python3.12 -m venv .venv
.venv/bin/python -m pip install -r packages/agent-core/worker/requirements.txt
cp -n .env.example .env
```

Set `DEEPSEEK_API_KEY` in `.env`, then run `pnpm bot:serve`. The Worker defaults to `deepseek-flash` on the official DeepSeek API. From a second terminal, try `pnpm bot "Help me prioritize today's tasks."` [Run the browser apps](docs/getting-started.md)

## Full local app

One command starts the API, Worker, and Chat UI with web search, webpage fetch, PowerPoint, and a usable sandbox. Without Docker, Hyperbot offers `local_bash` under DeepSeek Harness OS process confinement (bubblewrap/Seatbelt). With image `hyperbot-sandbox:python3.12`, Docker `sandbox_python` / `sandbox_bash` are also available. Computer Shell turns on when a desktop image is configured.

```sh
pnpm build && pnpm build:chat
cp -n .env.example .env   # set DEEPSEEK_API_KEY
pnpm full
```

Open the printed Chat URL and sign in with the printed access key. The launcher Bot already has `web_search` and the other bundled tools enabled. The full-local profile offers `local_bash` automatically (no extra Bot grant). Write and desktop actions still ask for approval. Each run gets an offline scratch directory, removed when the host closes. Set `HYPERBOT_LOCAL_WORKSPACE` only to deliberately share a dedicated, non-sensitive folder across runs. Never point it at server data or a repository containing secrets.

In **New Bot**, choose **Runtime → Local harness** to run an [installed CLI](docs/getting-started.md#local-agent-harnesses). The built-in runtime remains the default.

In **New Bot**, the bundled full-local Chat preselects `web_search`, `fetch_webpage`, `ask_user` and `save_text_artifact` when available. Clear any unwanted tools before creating the Bot, or change them in **Settings → Tools** later. Restarting keeps existing grants and revocations. Other Chat profiles leave the choices unchecked. The personal launcher grants its new Assistant question, file and scheduling tools when available. The full-local `local_bash` tool stays offline even when Docker networking is enabled. If a proxy maps public domains to non-public IPs, `fetch_webpage` reports `non_public_resolution`. Check the host's DNS configuration or [configure a trusted proxy](docs/extensions.md#native-web-research) before retrying.

Install the [GitHub CLI](https://cli.github.com/) on the local API host and select **Connected apps → GitHub CLI → Connect**. [Enter the device code on GitHub](docs/operations.md#sign-in-with-a-device-code). The default local operator can use this connector without Composio.

Optional: `docker build -t hyperbot-sandbox:python3.12 packages/sandbox/image` for Docker sandbox tools. Docker tasks use [bridge networking](docs/sandbox.md#docker-sandbox-networking) by default. Set `HYPERBOT_SANDBOX_NETWORK=none` for offline tasks. Set `HYPERBOT_DESKTOP_IMAGE` for persistent Bot computers, and `HYPERBOT_COMPOSIO_API_KEY` for connected apps.

Other profiles can register `localBashToolsPlugin` from `@hyperbot/sandbox`. The plugin requires Linux bubblewrap or macOS Seatbelt and fails closed if private filesystem and network isolation are unavailable.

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
- `minimal` keeps private Agent Core runs, Bot memory, files, and local tools.
- `application` adds group members, multiple Bots per conversation, and Bot handoff. It uses the same desktop and Composio configuration as `personal`.

List trusted extension modules in a JSON profile and point `HYPERBOT_PROFILE` to that file. [Write a tool](docs/extensions.md#example-tool) · [Replace a provider](docs/extensions.md#replace-a-plugin)

</details>

## Documentation

[Documentation home](docs/README.md) · [SDK guide](docs/sdk-guide.md) · [Method reference](docs/sdk-reference.md) · [Plugin development](docs/extensions.md) · [Operations](docs/operations.md) · [GAIA evaluation](docs/benchmarks/gaia-2023/README.md) · [Memory evaluation](docs/memory-evaluation.md) · [Nightly Bench dashboard](https://thinkflowlab.github.io/hyperbot/#bench)

## License

[Apache-2.0](LICENSE)
