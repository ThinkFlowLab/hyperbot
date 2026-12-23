"""Jiuwen collective recall over notes already confirmed for a Hyperbot group."""
from dataclasses import replace
from datetime import UTC, datetime
import json
import logging
import sys
from tempfile import TemporaryDirectory
from uuid import uuid5, NAMESPACE_URL

import jieba
import sqlite_vec  # Fail activation early when the SQLite vector extension is missing.
from jiuwen_memory.api import Context, Scope, assemble_runtime
from jiuwen_memory.api.collective import COLLECTIVE_MANAGER_ID, Dimension, Member, bind_collective_context
from jiuwen_memory.common.security.types import Role, AuthContext, Surface
from jiuwen_memory.common.security.request_context import new_request_context
from jiuwen_memory.construction.extractor import Extractor, ExtractorProducer
from jiuwen_memory.construction.base import OperatorType
from jiuwen_memory_adapter.jiuwenswarm.agent_memory_provider import _agent_default_config

logging.disable(logging.CRITICAL)


class ConfirmedNotes(Extractor):
    """The host previously selected and saved these notes with explicit group scope."""
    def health(self):
        pass

    def operator_type(self):
        return OperatorType.EXTRACTOR

    def extract(self, units, *, context=None):
        if not context or "group" not in context.collective_destinations:
            return []
        return [replace(u, system_metadata={"collective_destination": "group"}) for u in units]


@ExtractorProducer.register("hyperbot_confirmed")
def build(config):
    return ConfirmedNotes()


def security(group=None):
    # Local synthetic principals. The Hyperbot host authenticates the actual user.
    actor = Scope(org="local", user="host" if group else COLLECTIVE_MANAGER_ID)
    auth = AuthContext(actor=actor, role=Role.USER if group else Role.ADMIN,
                       credential_type="internal", auth_method="internal", authenticated_at=datetime.now(UTC))
    request = new_request_context(auth, surface=Surface.INTERNAL)
    return bind_collective_context(request, {"group": group}) if group else request


def settings(root):
    cfg = _agent_default_config()
    cfg["globals"] = {"embedder_dim": 64, "watch_document": False, "video_archive": False,
                      "write_document": True, "graph_enabled": False, "store_manager": "default"}
    cfg["llm"]["default"] = "echo"
    cfg["extractor"].update(default="keyword", document_fact="keyword", collective_turn="hyperbot_confirmed")
    cfg["shadow_index"]["default"]["params"]["tokenizer"] = "default"
    cfg["embedder"] = {"default": {"target": "hashing", "params": {"tokenizer": "default"}}}
    cfg["fulltext_store"] = {"default": {"target": "memory"}}
    cfg["markdown_store"] = {"default": {"target": "local", "params": {"root": root}}}
    return cfg


def lookup(api, data):
    # One disposable index per call. Map identifiers to local aliases before any filesystem use.
    aliases = {key: Scope(org="local", user="host", agent=f"bot{i}")
               for i, key in enumerate(dict.fromkeys([data["botId"], *data["authors"]]))}
    group = uuid5(NAMESPACE_URL, "hyperbot:group:" + data["groupId"]).hex
    api.init_collective_dimension(Dimension("local", "", "group", group),
                                  [Member(actor) for actor in aliases.values()], security=security())
    positions = {}
    for i, (author, text) in enumerate(zip(data["authors"], data["texts"], strict=True)):
        source = {"role": "user", "id": f"note{i}", "text": text}
        units = api.add("", aliases[author], security=security(group),
                        system_metadata={"sources": [source], "shareable": False})
        for unit in units:
            positions[unit.id] = i
    result = api.search(data["query"], Context(aliases[data["botId"]]), security=security(group),
                        filters={"system_metadata.collective_destination": {"eq": "group"}}, top_k=5)
    # A peer's notes supplement the receiving Bot's own context. Limit noisy near matches.
    return [positions[x.unit_id] for x in result.items if x.unit_id in positions and x.score > 0][:1]


def serve():
    jieba.initialize()
    print('{"ready":true}', flush=True)
    for line in sys.stdin:
        try:
            with TemporaryDirectory(prefix="hyperbot-collective-") as root:
                runtime = assemble_runtime(config=settings(root))
                try:
                    reply = {"hits": lookup(runtime.api, json.loads(line))}
                finally:
                    runtime.close(wait=True)
        except Exception:
            reply = {"error": True}
        print(json.dumps(reply), flush=True)


if __name__ == "__main__":
    serve()
