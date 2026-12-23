"""Private JiuwenMemory index over a single authorized snapshot."""
import json
import logging
import sys
import os
from pathlib import Path
sys.path.insert(0, str(Path(__file__).resolve().parent))
from bge import configure

import jieba
from jiuwen_memory.api import Context, Credentials, Scope, assemble_runtime

logging.disable(logging.CRITICAL)

CONFIG = {
    "security": {"default": {"target": "standard", "params": {
        "authenticator": {"target": "dev"}}}},
    "globals": {"embedder_dim": 512, "graph_enabled": False, "chunk_size": 2048},
    "tokenizer": {"default": "jieba"},
}
SCOPE = Scope(org="local", user="developer")


def searchable(text):
    # Avoid scoring punctuation and common particles as evidence for unrelated notes.
    return " ".join(word for word in jieba.cut(text.casefold())
                    if word.isalnum() and word not in STOP)


STOP = set("的 了 是 有 吗 在 我 你 和 与 要 给 用 到 谁 哪 怎么 什么 如何 哪个 我的 可以 需要 帮 请 a an and the of to is my i".split())


class Index:
    def __init__(self):
        self.runtime = assemble_runtime(config=CONFIG)
        self.security = self.runtime.authenticate(Credentials())
        self.snapshot = None
        self.positions = {}

    def load(self, snapshot, texts):
        for i, text in enumerate(texts):
            content = searchable(text)
            if content:
                for unit in self.runtime.api.add(content, SCOPE, security=self.security):
                    self.positions[unit.id] = i
        self.snapshot = snapshot

    def search(self, query):
        query = searchable(query)
        if not query:
            return []
        result = self.runtime.api.search(query, Context(SCOPE), security=self.security, top_k=10)
        hits = []
        for item in result.items:
            i = self.positions.get(item.unit_id)
            if i is not None and i not in hits and item.score > 0:
                hits.append(i)
        return hits[:5]

    def close(self):
        self.runtime.close(wait=True)


def serve():
    jieba.initialize()
    path = os.environ.get("HYPERBOT_JIUWEN_BGE_PATH")
    model = configure(CONFIG, path) if path else None
    if model:
        model.health()
    index = Index()
    print('{"ready":true}', flush=True)
    try:
        for line in sys.stdin:
            request = json.loads(line)
            texts = request["texts"]
            snapshot = (request["scope"], texts)
            try:
                if index.snapshot != snapshot:
                    if index.snapshot is not None:
                        index.close()
                        index = Index()
                    if model:
                        model.embed([s for text in texts if (s := searchable(text))])
                    index.load(snapshot, texts)
                before = model.requests if model else 0
                reply = {"hits": index.search(request["query"])}
                if model:
                    reply.update(encoded=model.encoded, sdkQueryVectors=model.requests - before)
            except Exception:
                index.close()
                index = Index()
                reply = {"error": True}
            print(json.dumps(reply), flush=True)
    finally:
        index.close()


if __name__ == "__main__":
    serve()
