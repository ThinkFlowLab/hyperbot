"""Optional local BGE-M3 dense encoder for the Jiuwen SDK."""
from collections import OrderedDict
from functools import lru_cache
from hashlib import sha256
from pathlib import Path
import threading

from jiuwen_memory.common.base import PluginType
from jiuwen_memory.common.embedder.base import Embedder, EmbedderProducer


class OnnxM3(Embedder):
    def __init__(self, path, threads=4):
        import onnxruntime as ort
        from tokenizers import Tokenizer
        self.tokenizer = Tokenizer.from_file(str(Path(path) / "tokenizer.json"))
        self.tokenizer.enable_truncation(max_length=8192)
        options = ort.SessionOptions()
        options.intra_op_num_threads = threads
        options.add_session_config_entry("session.intra_op.allow_spinning", "0")
        self.session = ort.InferenceSession(str(Path(path) / "model_int8.onnx"), options,
                                            providers=["CPUExecutionProvider"])
        self.cache = OrderedDict()
        self.lock = threading.RLock()
        self.encoded = 0
        self.requests = 0

    def dimension(self):
        return 1024

    def plugin_type(self):
        return PluginType.EMBEDDER

    def health(self):
        self.embed(["health"])

    def infer(self, ids):
        import numpy as np
        length = max(map(len, ids))
        tokens = np.full((len(ids), length), 1, dtype=np.int64)
        mask = np.zeros_like(tokens)
        for i, sequence in enumerate(ids):
            tokens[i, :len(sequence)] = sequence
            mask[i, :len(sequence)] = 1
        output = self.session.run(["last_hidden_state"], {"input_ids": tokens, "attention_mask": mask})[0]
        vectors = output[:, 0, :]
        norms = np.linalg.norm(vectors, axis=1, keepdims=True)
        if vectors.shape != (len(ids), 1024) or not np.all(np.isfinite(norms) & (norms > 0)):
            raise ValueError("Invalid BGE-M3 embedding")
        self.encoded += len(ids)
        return vectors / norms

    def embed(self, texts):
        with self.lock:
            self.requests += len(texts)
            keys = [sha256(t.encode()).digest() for t in texts]
            resolved = {k: self.cache[k] for k in keys if k in self.cache}
            missing = {k: t for k, t in zip(keys, texts, strict=True) if k not in resolved}
            pending = sorted(((k, self.tokenizer.encode(t).ids) for k, t in missing.items()),
                             key=lambda row: len(row[1]))
            while pending:
                n = min(len(pending), 8, max(1, 1024 // len(pending[-1][1])))
                block, pending = pending[-n:], pending[:-n]
                vectors = self.infer([v for _, v in block])
                for (key, _), v in zip(block, vectors, strict=True):
                    resolved[key] = v
            self.cache.update(resolved)
            while len(self.cache) > 2048:
                self.cache.popitem(last=False)
            return [resolved[k].tolist() for k in keys]


@lru_cache(maxsize=1)
def encoder(path):
    return OnnxM3(path)


@EmbedderProducer.register("hyperbot_m3")
def build(config):
    return encoder(config.get("bge_path"))


def configure(cfg, path):
    if not Path(path).is_dir():
        raise ValueError("Missing local BGE-M3 directory")
    cfg["globals"]["embedder_dim"] = 1024
    if (Path(path) / "model_int8.onnx").is_file():
        cfg["embedder"] = {"default": {"target": "hyperbot_m3", "params": {"bge_path": path}}}
        return encoder(path)
    from FlagEmbedding import BGEM3FlagModel  # Check the optional dependency on activation.
    cfg["embedder"] = {"default": {"target": "bge_m3", "params": {
        "embedder_bge_m3_model": path, "embedder_bge_m3_fp16": False}}}
    return None
