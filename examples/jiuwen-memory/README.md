# JiuwenMemory plugins for Hyperbot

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
