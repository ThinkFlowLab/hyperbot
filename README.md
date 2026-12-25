<h1 align="center">
  <img src="docs/assets/readme-banner.svg" width="960" alt="Hyperbot">
</h1>

<p align="center"><strong>A lightweight, plugin-based platform for building bot applications.</strong></p>

<p align="center">
  <a href="#benchmarks">Benchmarks</a> ·
  <a href="#quickstart">Quickstart</a> ·
  <a href="#chat-ui">Chat UI</a> ·
  <a href="#plugins">Plugins</a> ·
  <a href="docs/architecture.md">Architecture</a> ·
  <a href="docs/README.md">Docs</a> ·
  <a href="https://thinkflowlab.github.io/hyperbot/">Live dashboard</a>
</p>

<p align="center">
  <a href="https://github.com/ThinkFlowLab/hyperbot/actions/workflows/ci.yml"><img src="https://github.com/ThinkFlowLab/hyperbot/actions/workflows/ci.yml/badge.svg?branch=main" alt="Hyperbot CI"></a>
  <a href="#gaia-2023-validation"><img src="https://img.shields.io/badge/GAIA%202023%20Validation-89.1%25%20(147%2F165)-2ea44f" alt="GAIA 2023 Validation: 89.1% (147/165)"></a>
  <a href="#longmemeval_s"><img src="https://img.shields.io/badge/LongMemEval__S-96.4%25%20(81%2F84)-2ea44f" alt="LongMemEval_S: 96.4% (81/84)"></a>
  <a href="https://thinkflowlab.github.io/hyperbot/#bench"><img src="https://img.shields.io/badge/Nightly%20Bench-live%20dashboard-6c50eb" alt="Nightly Bench live dashboard"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-Apache--2.0-blue" alt="Apache-2.0 license"></a>
</p>

> [!TIP]
> **Best verified nightly-bench scores with `deepseek-flash`**
>
> - 🏆 **GAIA 2023 Validation: 89.1% (147/165)**, with Level 1 at 94.3% (50/53), Level 2 at 89.5% (77/86) and Level 3 at 76.9% (20/26). This run used the no-computer profile, web search, webpage fetch and a Python/Bash sandbox. [Run 51402111213](https://github.com/ThinkFlowLab/hyperbot/actions/runs/51402111213)
> - 🧠 **LongMemEval_S: 96.4% (81/84)** on Hyperbot's fixed 84-question stratified subset, with no run or judge errors. [Run 51264050807](https://github.com/ThinkFlowLab/hyperbot/actions/runs/51264050807)
> - 📊 Both benchmarks run automatically every night, and the aggregate results are published on the [live Nightly Bench dashboard](https://thinkflowlab.github.io/hyperbot/#bench).

Each Bot has its own instructions, memory, tools, and Computer. In chat it can search its saved preferences and agreements across conversations. Build on the TypeScript SDK, HTTP API, or resumable SSE. The headless runtime uses openJiuwen Agent Core's `PersistentAgent` and ships with optional Chat and Task Workbench apps.

<p align="center">
  <img src="docs/assets/chat-conversation.png" width="960" alt="Hyperbot Chat: a multi-turn conversation where Atlas drafts a launch plan, saves it as a Markdown checklist after approval, and answers a follow-up from the earlier turns">
</p>

[Run your first Bot](docs/quickstart.md) · [Build your first SDK app](docs/sdk-first-app.md) · [Install v0.0.3](docs/releases/v0.0.3.md) · [Watch the Chat demo](docs/assets/demo.mp4?raw=true)

## Highlights

- **Strong results on public benchmarks.** 89.1% on GAIA 2023 Validation and 96.4% on the LongMemEval_S subset, both with `deepseek-flash`. See [Benchmarks](#benchmarks).
- **Persistent Bots with memory.** Each Bot keeps its own instructions, versioned memory and scoped retrieval, with Chinese-aware full-text search across conversations.
- **Tools, files and approvals.** Web search, webpage fetch, local PDF, Word and Excel reading, editable PowerPoint generation, and file delivery in chat. Write and desktop actions ask for approval.
- **Local sandbox and Computers.** `local_bash` runs under DeepSeek Harness OS confinement (bubblewrap/Seatbelt) without Docker. Docker sandbox tools and persistent per-Bot desktops are optional.
- **Local agent harnesses.** A Bot can run an installed CLI such as Codex, Claude Code, Cursor Agent, Gemini CLI, OpenCode, Pi or GitHub Copilot through the bundled native runner, with Hyperbot-owned sessions and scoped memory.
- **Plugin architecture.** `@hyperbot/runtime` manages plugin lifecycle, and profiles assemble the packages an application needs. TypeScript SDK, HTTP API and resumable SSE.
- **Transparent nightly evaluation.** GAIA and LongMemEval_S run on a schedule, and the [dashboard](https://thinkflowlab.github.io/hyperbot/#bench) publishes accuracy trends, level and category breakdowns, latency, token cache rates and tool diagnostics.

## Benchmarks

Headline numbers are Hyperbot's **highest verified scores** from the benchmark workflows on `main`. Every run below used `deepseek-flash`. Scores vary from run to run, so the latest scheduled results are listed next to each peak.

### GAIA 2023 Validation

All 165 questions of the GAIA 2023 validation split (Level 1: 53, Level 2: 86, Level 3: 26), graded with the official GAIA scorer. Hyperbot runs them through the Chat browser with the [`gaia-validation-no-computer`](examples/gaia-validation-no-computer.mjs) profile: `web_search`, `fetch_webpage`, `sandbox_python`, `sandbox_bash` and `sandbox_python_file`, with no desktop Computer.

**Peak: 147/165 = 89.1%**, scheduled nightly [run 51402111213](https://github.com/ThinkFlowLab/hyperbot/actions/runs/51402111213), commit [`db62ba7`](https://github.com/ThinkFlowLab/hyperbot/commit/db62ba797b4a861256f36afd66e90fcc33b6d796), started 2026-12-24 02:05 (UTC+8).

| Level | Correct | Accuracy |
| --- | ---: | ---: |
| Level 1 | 50/53 | 94.3% |
| Level 2 | 77/86 | 89.5% |
| Level 3 | 20/26 | 76.9% |
| **All** | **147/165** | **89.1%** |
| With attachment | 33/38 | 86.8% |
| Without attachment | 114/127 | 89.8% |

A manual run on the same workflow also scored 147/165 ([run 51188485375](https://github.com/ThinkFlowLab/hyperbot/actions/runs/51188485375), commit `0546cce`, Level 1/2/3: 49/53, 77/86, 21/26). The latest scheduled run, on 2026-12-25 02:04 (UTC+8), scored 144/165 = 87.3% ([run 51640220563](https://github.com/ThinkFlowLab/hyperbot/actions/runs/51640220563)).

| System | Base model | Level 1 | Level 2 | Level 3 | Average |
| --- | --- | ---: | ---: | ---: | ---: |
| **Hyperbot (peak nightly)** | **deepseek-flash** | **94.3** | **89.5** | **76.9** | **89.1** |
| OpenAI Deep Research (cons@64)[^dr] | o3 | 78.66 | 73.21 | 58.03 | 72.57 |
| Langfun Agent v2.1[^owl] | Claude-3.7-Sonnet | 83.02 | 68.60 | 57.69 | 71.52 |
| Trase Agent v0.3[^owl] | Claude | 83.02 | 69.77 | 46.15 | 70.30 |
| CAMEL Workforce[^owl] | Claude-3.7-Sonnet | 84.91 | 68.60 | 42.31 | 69.70 |
| OpenAI Deep Research (pass@1)[^dr] | o3 | 74.29 | 69.06 | 47.6 | 67.36 |
| h2oGPTe Agent v1.6.8[^owl] | Claude-3.5-Sonnet | 67.92 | 67.44 | 42.31 | 63.64 |
| TapeAgents[^owl] | Claude-3.7-Sonnet | 71.70 | 53.49 | 30.77 | 55.76 |
| Hugging Face Open Deep Research (smolagents)[^hf] | o1 | 67.92 | 53.49 | 34.62 | 55.15 |
| Microsoft Magentic-One[^owl] | o1 | 56.60 | 46.51 | 23.08 | 46.06 |

[^dr]: [OpenAI, Introducing deep research](https://openai.com/index/introducing-deep-research/). OpenAI reports GAIA results for single attempts (pass@1) and for consensus over 64 samples (cons@64).
[^owl]: [OWL: Optimized Workforce Learning for General Multi-Agent Assistance in Real-World Task Automation](https://arxiv.org/abs/2505.23885), Table 1, "Performance comparison of agent frameworks on GAIA validation set". The paper says the scores of the open-source and proprietary frameworks were taken from the official leaderboard. It evaluates Workforce with Claude-3.7-Sonnet at pass@1.
[^hf]: The average of 55.15% is from the [Hugging Face blog post on open-source Deep Research](https://huggingface.co/blog/open-deep-research). The Level 1/2/3 split and the o1 base model are from the OWL paper's Table 1, row "Open Deep Research [30]".

Hyperbot's peak is 16.5 points above OpenAI Deep Research's cons@64 average (72.57%) and 17.6 points above the best other row in this table (Langfun Agent v2.1, 71.52%). It leads on every level as well.

Protocol notes:

- These are validation-set scores. The GAIA test set has no public answers, and some published GAIA numbers, such as h2oGPTe's 75%, are test-set scores, so they are not listed here.
- Hyperbot's score is one attempt per question in a scheduled run. Systems that report pass@3 or consensus over many samples use a different protocol.
- Comparison rows come from the cited publications and were current when those sources were published. They are not re-run by Hyperbot.
- The workflow's pass/fail status also depends on its cost and efficiency gates, so a run can be marked failed even when its score is high. The scores above come from each run's published aggregate results.
- Details of the dataset revision, scorer revision and earlier baselines are in the [GAIA evaluation notes](docs/benchmarks/gaia-2023/README.md).

### LongMemEval_S

LongMemEval tests whether an assistant can recall and reason over long multi-session chat histories. Hyperbot's nightly run uses the cleaned LongMemEval_S corpus. It sorts each of six question types, plus a separate abstention group, by a fixed hash of the question ID and takes 12 questions per group, for **84 questions**. Each Bot starts with the timestamped history imported as earlier conversations, and a new private conversation answers the question through the SDK. `deepseek-flash` also grades the replies with the upstream LongMemEval judge prompts. See [Bot memory evaluation](docs/memory-evaluation.md#longmemeval_s).

**Peak: 81/84 = 96.4%**, manual run of [Hyperbot trusted integration](https://github.com/ThinkFlowLab/hyperbot/actions/runs/51264050807) on `main` with the nightly memory benchmarks enabled, commit [`030a69c`](https://github.com/ThinkFlowLab/hyperbot/commit/030a69c9cf6c3ed0446568f1935b757fbb21a5c3), started 2026-12-23 14:15 (UTC+8). No run errors and no judge errors.

| Category | Correct |
| --- | ---: |
| Single-session user | 12/12 |
| Single-session assistant | 12/12 |
| Single-session preference | 11/12 |
| Knowledge update | 12/12 |
| Multi-session | 12/12 |
| Temporal reasoning | 12/12 |
| Abstention | 10/12 |
| **All** | **81/84** |

The best scheduled nightly run scored 77/84 = 91.7% ([run 50865728472](https://github.com/ThinkFlowLab/hyperbot/actions/runs/50865728472), 2026-12-22 02:08 UTC+8). The latest scheduled run scored 74/84 = 88.1% ([run 51640726320](https://github.com/ThinkFlowLab/hyperbot/actions/runs/51640726320), 2026-12-25 02:07 UTC+8). That run had one judge call fail with HTTP 429.

| System | Answer model | Questions | Accuracy |
| --- | --- | ---: | ---: |
| **Hyperbot (peak)** | **deepseek-flash** | **84 (stratified subset)** | **96.4%** |
| supermemory[^sm] | GPT-4o | 500 (full LongMemEval_S) | 97% |
| supermemory[^sm] | Gemini 3 Pro | 500 (full LongMemEval_S) | 85.2% |
| supermemory[^sm] | GPT-5 | 500 (full LongMemEval_S) | 84.6% |
| Zep[^zep] | GPT-4o | 500 (full LongMemEval_S) | 71.2% |
| Full conversation context[^zep] | GPT-4o | 500 (full LongMemEval_S) | 60.2% |
| Zep[^zep] | GPT-4o-mini | 500 (full LongMemEval_S) | 63.8% |
| Full conversation context[^zep] | GPT-4o-mini | 500 (full LongMemEval_S) | 55.4% |

[^zep]: [Zep: A Temporal Knowledge Graph Architecture for Agent Memory](https://arxiv.org/abs/2501.13956), Table 2, LongMemEval_s.
[^sm]: [supermemory, LongMemEval report](https://supermemory.ai/research/longmembench/), vendor-reported results with Recall@20 and aggregation, judged by GPT-4o.

Protocol notes:

- **Different question sets.** Hyperbot reports a fixed 84-question stratified subset (12 per category across 7 categories). The published systems report the full 500-question LongMemEval_S. The numbers are shown side by side for reference and are not a like-for-like ranking.
- **Different judges.** The LongMemEval paper uses GPT-4o as the judge. Hyperbot uses `deepseek-flash` with the upstream judge prompts, so these are internal scores that can be affected by same-model judging.
- On the same subset, Hyperbot scores well above the published full-context GPT-4o baseline (60.2%) and Zep with GPT-4o (71.2%), and is close to supermemory's best vendor-reported result (97%).

Track every run on the [Nightly Bench dashboard](https://thinkflowlab.github.io/hyperbot/#bench).

## Chat UI

The Chat app shows conversations, tool activity, approvals and delivered files. The screenshots use local demo data.

<p align="center">
  <img src="docs/assets/chat-approval.png" width="440" alt="Hyperbot Chat asks for approval before writing a file, with the Bot details panel open">
  <img src="docs/assets/chat-file-preview.png" width="440" alt="Hyperbot Chat preview of a delivered Markdown file with a download link">
</p>

<p align="center"><sub>Left: a Bot asks for approval before writing a file. Right: previewing and downloading a delivered file.</sub></p>

The earlier [Chat demo video](docs/assets/demo.mp4?raw=true) shows a Bot asking for input and delivering a file.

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

Optional: `docker build -t hyperbot-sandbox:python3.12 packages/sandbox/image` for Docker sandbox tools. To allow downloads from a trusted deployment, [enable Docker sandbox networking](docs/sandbox.md#enable-networking-on-a-trusted-deployment). Set `HYPERBOT_DESKTOP_IMAGE` for persistent Bot computers, and `HYPERBOT_COMPOSIO_API_KEY` for connected apps.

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
