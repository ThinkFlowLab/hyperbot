# JiuwenMemory plugins for Hyperbot

The [full profile](./full.json) loads openJiuwen agent-memory (JiuwenMemory
0.2.2) for personal and group memory. It replaces the extraction and recall
providers and maintains a persistent SDK store. The existing Hyperbot SQLite
journal still owns the original text, revisions, permissions, capture receipts,
expiration and portable backups. The plugin needs that journal to switch
providers without migrating user data. It cannot run as the sole database or
alongside a replacement storage adapter.

## Start with native group memory

Use `HYPERBOT_PROFILE=application` with the regular Hyperbot Worker. The
default `personal` preset disables group chat. Native capture uses the
configured chat model in a metered, tool-free request. It returns evidence
positions and optional topical tags. The host supplies evidence, including bounded
proposal and confirmation pairs. Native search uses SQLite FTS5 with no embedding weights, extra
process, SDK or separate model account. Enable capture explicitly for a
publishing Bot as shown in [Capture and share a decision](#capture-and-share-a-decision).

Room-granted notes are readable by other current member Bots in that room
when memory is enabled. Check existing grants before upgrading a shared
installation. An unscoped shared note stays with its original Bot. The
current user and receiving Bot must still be members at delivery time. A
new decision captured from the human group owner belongs to the room and
survives removal or disabling of its recorder. The original Bot ID remains
as provenance. Old grants, manually shared notes and statements by other
members still require an active publisher. Peer notes have no copy in the
reader's store or its other conversations.

To reuse just Jiuwen's TeamLlmExtractor and its group review adapter, use
`HYPERBOT_PROFILE=examples/jiuwen-memory/team.json` with the example SDK
environment and LLMBots credential. This profile starts a Python helper for
extraction and review. It keeps native personal capture and SQLite retrieval
without a persistent SDK process or a second index.

## Choose a provider for each scope

Build the workspace and configure a normal Agent Core Worker following the
[quickstart](../../docs/quickstart.md). Then install the SDK in a separate
environment from the repository root.

```sh
python3.12 -m venv .venv-jiuwen
.venv-jiuwen/bin/python -m pip install -r examples/jiuwen-memory/group-requirements.txt
export HYPERBOT_PROFILE=examples/jiuwen-memory/full.json
export HYPERBOT_PERSONAL_MEMORY=jiuwen
export HYPERBOT_GROUP_MEMORY=jiuwen
```

Supply `LLMBOTS_API_KEY` to the API server through your secret manager. Start
or restart the API process. The two provider switches are server-wide, each
defaults to `jiuwen` in this profile, and each also accepts `native`. With
both set to `native`, the extension registers no providers and needs no SDK
or key. The regular `application` profile also restores the native services.
Switch only after active capture jobs finish. Jobs retain their original
implementation binding across restarts. An unscoped shared note follows its
author's personal provider. A note created with a group ID follows the group
provider. Native group recall also looks up room-granted peer notes.

## Optional BGE-M3

BGE is off by default. Local retrieval uses Jieba and hashing vectors.
The full profile supports BGE-M3 for both personal and group notes. The
standalone and hybrid profiles can use the same encoder for individual recall.
These profiles retain the SDK's keyword retrieval and overlap reranking.
Only dense vectors change. The group-only demo uses its own settings.

For CPU inference, install the optional dependencies and download the
[INT8 ONNX export](https://huggingface.co/Xenova/bge-m3/tree/4de13258303883538bd53b696b452bf8099f0858).
Keep the weights outside the repository. This example verifies both files.

```sh
.venv-jiuwen/bin/python -m pip install -r examples/jiuwen-memory/onnx-requirements.txt
export HYPERBOT_JIUWEN_BGE_PATH="$HOME/models/bge-m3-int8"
mkdir -p "$HYPERBOT_JIUWEN_BGE_PATH"
(
  set -e
  cd "$HYPERBOT_JIUWEN_BGE_PATH"
  base=https://huggingface.co/Xenova/bge-m3/resolve/4de13258303883538bd53b696b452bf8099f0858
  curl -fL "$base/onnx/model_int8.onnx" -o model_int8.onnx
  curl -fL "$base/tokenizer.json" -o tokenizer.json
  echo 'a206e10e995aa2a833924bcd725ba5dd6c3425cd34bac3cf2b5677cd2a1c51d6  model_int8.onnx' | sha256sum -c -
  echo '6710678b12670bc442b99edc952c4d996ae309a7020c1fa0096dd245c2faf790  tokenizer.json' | sha256sum -c -
)
```

With this export the Python process uses a local ONNX Runtime session,
L2-normalized 1,024-dimensional CLS vectors and a bounded in-memory cache.
Indexing a large archive on CPU can take over an hour. Each BGE sync has a
15-minute deadline. Host read deadlines still apply while syncing.

For the SDK's PyTorch implementation install `FlagEmbedding` in the same
environment and point `HYPERBOT_JIUWEN_BGE_PATH` at a local BGE-M3 directory
without `model_int8.onnx`. Use a new directory when replacing weights.
Restart after changing the path to rebuild the SDK index. Unset the variable
and restart to return to hashing. Use `HYPERBOT_JIUWEN_PYTHON` to override
the Python executable.

## Capture and share a decision

Use a Bot owned by the sender. Both Bots must belong to this room and have
memory enabled. The writer needs explicit capture consent for group turns.

```js
await client.setMemoryCapture(planner.id, true);
await client.postGroupMessage(room.id, {
  input: "蓝鲸协作群正式约定，所有小组统一使用松塔三号作为发布清单代号。",
  mentionedBotIds: [planner.id],
}, crypto.randomUUID());
```

Capture happens in the background after a successful reply. Check
`client.listMemories(planner.id)` for the shared note with this group ID.
A different member Bot can now recall the decision. Private conversations
and other rooms cannot retrieve it. Personal preferences use the usual
capture policy.

The group owner can call `client.listGroupDecisions(room.id)` to inspect
adopted decisions, including after the recording Bot leaves. To revoke one,
call `client.deleteGroupDecision(room.id, note.id, note.version)`. Turning
off capture prevents future writes. It does not erase adopted decisions.

For multi-turn capture, a current human member can make a short public
proposal such as “我提议，白鹭项目的审批人统一由宋工负责。” The owner
explicitly addresses an opted-in Bot with “大家一致同意，正式按刚才的方案执行。”
The host looks back at most eight messages and fifteen minutes, ignores
Bot replies, and stops at intervening topics or unsafe inputs. It also
supports a direct question about a team topic followed by the owner's
explicit choice. It passes a normalized statement to the chosen extractor,
with source message IDs retained in the journal. This does not summarize
arbitrary discussions or infer decisions from votes.

- The plugin runs AgentLlmExtractor for personal preferences and TeamLlmExtractor
  for group decisions. Each paid call sends eligible user statements or the
  proposed change and up to eight same-scope notes to LLMBots DeepSeek Flash.
  Extraction uses its own fixed endpoint and the host's model usage grant.
  It does not forward hosted custom model connections. Review uses a plugin
  prompt through the metered SDK model interface. The host checks literal
  evidence, prevents automatic edits of pinned or manual records, and commits
  updates against a specific version. For room decisions, another opted-in
  Bot owned by the group owner can record a later correction in the same room.
- Group capture considers the first explicitly mentioned Bot on an owner's
  human-authored root turn. It excludes quotes, attachments, steering, commands,
  suspected secrets and opt-out phrases. It handles explicit standing agreements
  in English or Chinese and the bounded confirmation patterns above. Group grants become readable by current member
  Bots. Review existing grants before enabling the plugin.
- Each room maps to an SDK collective dimension, with internal publisher
  and reader aliases. Hyperbot checks real membership, authorship, version
  and visibility before delivering a result. Peer recall preserves the first
  eligible hit. It accepts a second from a different recorder only when
  that record covers every lexical query term.
- The SDK stores Markdown, a SQLite shadow index and an ID manifest under
  `<database>.jiuwen/`. Protect that directory like the database. The plugin
  checks for updates twice a second and before retrieval, scans active notes
  on change and synchronizes changed records with SDK add/delete. A revision
  replaces the old indexed unit. Removed or expired notes are excluded on
  reads. SDK forgetting is logical and does not guarantee physical erasure.
  If the extension is off, its local copy is idle until the next activation.
  A partial sync rebuilds on restart. A failed sidecar requires a restart.
  This design targets small deployments. A large sync can exceed the host
  lookup deadline. A missed lookup leaves only pins and any native results.

## Verify the full profile

```sh
node --test examples/jiuwen-memory/full.test.mjs
.venv-jiuwen/bin/python examples/jiuwen-memory/sdk_test.py
LLMBOTS_API_KEY=fixture JIUWEN_DURABLE=1 GROUP_REPORT=groups.json node --test examples/jiuwen-memory/group-benchmark.mjs
```

The Python checks cover SDK routing with a fixture and run an additional
real encoder check when the ONNX path is set. The group benchmark
uses the real local SDK, with synthetic records and no model calls.


## Earlier retrieval-only experiments

This example loads [openJiuwen agent-memory](https://github.com/openJiuwen-ai/agent-memory)
through Hyperbot's `bot-memory-recall` service. You can change recall at server
startup while keeping the same database. All Bots on that server share the
selected strategy. Each Bot retains its own memory permissions and opt-out.

### Share confirmed decisions between Bots in one group

The group profile keeps Agent Core BM25 for each Bot's own notes. It adds
JiuwenMemory's collective group search for decisions saved explicitly to the
current room. The earlier personal-only profiles disable group chat.

Build Hyperbot and install the normal Worker dependencies using the
[quickstart](../../docs/quickstart.md). From the repository root, run

```sh
python3.12 -m venv .venv-jiuwen
.venv-jiuwen/bin/python -m pip install -r examples/jiuwen-memory/group-requirements.txt
node --test examples/jiuwen-memory/group.test.mjs
GROUP_REPORT=groups.json node --test examples/jiuwen-memory/group-benchmark.mjs
```

Set `HYPERBOT_PROFILE=examples/jiuwen-memory/group.json` on the API process.
This profile uses the application preset with group chat enabled. For your own
group-enabled profile, add `group.mjs` as the sole memory recall provider.
Create two Bots and a room. Add both Bots to that room. A client with the
appropriate ownership and group permissions can then run

```js
await client.addMemory(planner.id, "Blue Whale reviews take place every Wednesday at 4 PM.", {
  groupId: room.id,
});
await client.postGroupMessage(room.id, {
  input: "When are Blue Whale reviews?", mentionedBotIds: [reviewer.id],
}, crypto.randomUUID());
```

The reviewer can recall that note in this room. No copy is added to the
reviewer's personal store. A group-specific note can reach **all current
member Bots** with memory enabled when this profile is active. Review existing
group grants before enabling the profile. A note shared without a group stays
with its original Bot. Private notes, other rooms, disabled Bots, automations
and host executions are excluded from collective search.

Hyperbot checks the user and Bot memberships and selects at most 32 peer
notes from the current candidates, in member order. The optional
`MemoryRetriever.rankGroup` port receives these candidates and returns
positions. The plugin maps member Bots to local agent aliases, creates a
Jiuwen group dimension, registers the roster and indexes confirmed notes
with a deterministic extractor. An isolated temporary Markdown and SQLite
index is rebuilt per lookup and removed on normal completion. An abrupt
process exit may leave temporary files. This design favors simple revocation
over large-group performance. The top matching peer note supplements the
Bot's ordinary recall. Hyperbot checks source ID, version, audience, opt-out
and membership before injection, on tool results and when resuming.

The 30-probe group benchmark uses two rooms with the same Bot pair. Only
the planner holds notes. Both providers can recall peer decisions. Each room uses different
values for ten project decisions and has five unrelated questions.

### Optional live collective extraction probe

`LLMBOTS_API_KEY` enables a separate **paid** test against the LLMBots
DeepSeek Flash endpoint. Run `.venv-jiuwen/bin/python examples/jiuwen-memory/group-benchmark.py`.
It passes four synthetic messages to the SDK's own Team LLM extractor, then
checks recall across Bots, membership changes and restart. It never opens a
Hyperbot database. Automatic mining of real group messages is outside the
group profile. Its only inputs are already approved group notes.

### Optional encoder for individual recall

The standalone and hybrid profiles default to hashing. For BGE-M3 install
`onnx-requirements.txt` in the same environment and set
`HYPERBOT_JIUWEN_BGE_PATH` to a directory with `tokenizer.json` and
`model_int8.onnx`. Alternatively install FlagEmbedding for a local model
directory. An invalid model can prevent startup. Unset the variable and
restart to restore hashing. The collective group profile ignores this setting.

### Compare individual Bot recall

Follow the [Hyperbot quickstart](../../docs/quickstart.md) to build the workspace
and configure the ordinary Agent Core Worker. Run these commands from the
repository root to install the optional index in its own Python environment.

```sh
python3.12 -m venv .venv-jiuwen
.venv-jiuwen/bin/python -m pip install -r examples/jiuwen-memory/requirements.txt
node --test examples/jiuwen-memory/plugin.test.mjs
```

Set `HYPERBOT_JIUWEN_PYTHON` to an absolute Python executable path for a different
virtual environment. Select **one** profile for the API process and restart it.

| HYPERBOT_PROFILE | Strategy recorded in runContext |
| --- | --- |
| `personal` | `agent-core-bm25` |
| `examples/jiuwen-memory/standalone.json` | `jiuwen-memory` |
| `examples/jiuwen-memory/profile.json` | `jiuwen-memory-hybrid` |

For an existing profile, add either `standalone.mjs` or `plugin.mjs` to its
extensions list using a path relative to that profile. Keep the existing base
and feature settings. Both extensions provide the same service.

### What changes

- The plug-in uses the embedded JiuwenMemory Python SDK over private stdio.
  The SDK's local development identity is confined to an ephemeral index
  containing one pre-authorized snapshot. It exposes no network listener.
  Jieba segmentation, keyword search, hashing vectors and token-overlap
  reranking run on CPU without model weights, an embedding service or API keys.
  Hashing vectors represent token overlap and can miss synonyms.
- SQLite remains authoritative for storage, permissions, expiry, version history,
  deletion and backup. Agent Core still handles optional preference extraction
  and conflict review. A model can be required for those two actions.
- The index gets up to 100 recent or pinned notes plus five older lexical hits
  with the same Bot, group and visibility restrictions as automatic recall.
  The server resolves positions to note IDs and versions and checks them again.
  Both automatic recall and the Bot search tool use this provider. The hybrid
  profile combines its ranking with Agent Core BM25 using Hyperbot's rank fusion.
  The standalone profile preserves pins and uses only the SDK for other hits.
- Requests to one index run serially. A scope or content change rebuilds the
  in-memory snapshot on the next nonempty lookup. A previous snapshot can
  remain in process memory until replacement or shutdown. An unavailable
  Python environment prevents profile activation. At runtime, the host skips
  the SDK results on errors or after 1.5 seconds. Hybrid retains BM25, while
  standalone retains pins. Restart the host after a child process failure.
