"""Offline SDK boundary checks. No account, model weights or network required."""
import json
import os
from pathlib import Path
import sys
import tempfile
import types
import unittest
from unittest.mock import patch

from capture import GroundedTeam, MeteredModel, MemoryUnit, Segment
from durable import Library


class SdkTest(unittest.TestCase):
    def test_only_sdk_validated_evidence_selects_a_source(self):
        sources = [MemoryUnit(id=f"m{i}", segments=[Segment(content=text)], system_metadata={"source_role": "user"})
                   for i, text in enumerate(["团队约定周五开会。", "小组每月汇报。"])]
        row = dict(kind="experience", destination="group", source_id="m0", evidence="周五开会",
                   content="团队例会改为星期五。")
        bad = dict(row, source_id="m1", evidence="周六")
        wrong = dict(row, source_id="m1", evidence="每月", destination="project")
        with patch.object(MeteredModel, "chat", return_value=json.dumps([row, bad, wrong])):
            self.assertEqual(GroundedTeam(llm=MeteredModel({"grant": True}), max_attempts=1).select(sources),
                             [{"i": 0, "tags": []}])

    def test_denial_stops_model(self):
        model = MeteredModel({"grant": {"url": "http://127.0.0.1", "token": "fixture"}})
        with patch("capture.post", return_value={"value": False}) as post:
            with self.assertRaises(PermissionError):
                model.chat([])
            self.assertEqual(post.call_count, 1)

    @unittest.skipUnless((Path(os.getenv("HYPERBOT_JIUWEN_BGE_PATH", "")) / "model_int8.onnx").is_file(),
                         "Set HYPERBOT_JIUWEN_BGE_PATH for local ONNX verification")
    def test_local_onnx_vectors_for_documents_and_queries(self):
        from bge import encoder
        import numpy as np
        path = os.environ["HYPERBOT_JIUWEN_BGE_PATH"]
        model = encoder(path)
        vectors = np.array(model.embed(["My pet is a kitten.", "The cat is my pet.", "A train station."]))
        self.assertEqual(vectors.shape, (3, 1024))
        np.testing.assert_allclose(np.linalg.norm(vectors, axis=1), 1, atol=1e-5)
        self.assertGreater(vectors[0] @ vectors[1], vectors[0] @ vectors[2])
        encoded = model.encoded
        self.assertEqual(model.embed(["A train station."])[0], vectors[2].tolist())
        self.assertEqual(model.encoded, encoded)
        with tempfile.TemporaryDirectory() as root:
            lib = Library(root, path)
            try:
                before = model.requests
                lib.sync([dict(id="note", botId="a", visibility="private", version=1,
                               text="My cat is named Muffin.", tags=[], group=None)])
                self.assertGreater(model.requests, before)
                before = model.requests
                self.assertEqual(lib.search(dict(botId="a", query="cat"))[0]["id"], "note")
                self.assertGreater(model.requests, before)
                self.assertFalse(lib.search(dict(botId="b", query="cat")))
            finally:
                lib.close()

    def test_bge_wiring_with_fixture_encoder(self):
        calls = []

        class Encoder:
            def __init__(self, *args, **kwargs):
                pass

            def encode(self, texts, **kwargs):
                calls.append(len(texts))
                return {"dense_vecs": [types.SimpleNamespace(tolist=lambda: [.05] * 1024) for _ in texts]}

        fake = types.SimpleNamespace(BGEM3FlagModel=Encoder)
        with tempfile.TemporaryDirectory() as root, patch.dict(sys.modules, {"FlagEmbedding": fake}):
            lib = Library(root, root)
            try:
                lib.sync([dict(id="note", botId="a", visibility="private", version=1,
                               text="蓝鲸项目邮件", tags=[], group=None)])
                self.assertTrue(calls)
                calls.clear()
                self.assertEqual(lib.search(dict(botId="a", query="蓝鲸项目"))[0]["id"], "note")
                self.assertTrue(calls)
            finally:
                lib.close()


if __name__ == "__main__":
    unittest.main()
