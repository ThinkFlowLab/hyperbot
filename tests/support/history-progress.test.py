"""Offline checks for incremental private history checkpoints."""

import json
from pathlib import Path
import random
import sys
import unittest
from unittest.mock import AsyncMock

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "packages" / "agent-core" / "worker"))

from openjiuwen.core.foundation.llm import AssistantMessage, UserMessage

from context_compaction import batch_fits, instruction, take_batch
from history_progress import resume, save


class CheckpointTests(unittest.IsolatedAsyncioTestCase):
    async def test_only_aligned_summary_inherits_observed_thinking(self):
        from types import SimpleNamespace
        from unittest.mock import patch
        from openjiuwen.core.foundation.llm import Model, SystemMessage
        from context_compaction import compact_history
        from history_prefix import observe_layout
        from worker_protocol import CompactContextRequest, ExecutionRequest

        layout = ExecutionRequest(protocol=1, runId="sample", history=[], memories=[], input="Continue",
                                  bot=dict(id="sample", name="Test", instructions="Help"))
        request = CompactContextRequest(protocol=1, runId="digest", layout=layout, budget=1000,
                                        usageHost=dict(url="http://127.0.0.1:1234/internal/v1/agent-state", token="0"*64),
                                        messages=[dict(role="user", text="Hello"), dict(role="assistant", text="Hi")])
        from worker_protocol import AuxiliaryModels
        request.usageHost.auxiliaryModels = AuxiliaryModels(compactionFallback="deepseek-v4-flash")
        calls = []
        observed = []

        async def invoke(model, *args, **kwargs):
            observed.append(getattr(model.model_config, "thinking", None))
            return SimpleNamespace(usage_metadata=None)

        async def summarize(_, batch, model, limit, directive):
            calls.append((model.model_config.model_name, model.admission_options))
            await model.invoke(messages=batch)
            return "OK"

        with patch.object(Model, "invoke", invoke), patch("model_budget.HostPorts.call", AsyncMock(return_value=True)), \
                patch("context_compaction.summarize_batch", summarize):
            for mode in ["enabled", "disabled", None]:
                observe_layout(layout, "Help", [SystemMessage(content="Help")], [], mode)
                await compact_history(request, "deepseek-flash", "https://example.org", "fixture", capacity=16384)
            request.layout = None
            await compact_history(request, "deepseek-flash", "https://example.org", "fixture", capacity=16384)
        self.assertEqual(calls, [("deepseek-flash", {})] * 3 +
                         [("deepseek-v4-flash", {"auxiliary": "compaction_fallback"})])
        self.assertEqual(observed, [{"type": "enabled"}, {"type": "disabled"}, None, {"type": "disabled"}])

    async def test_split_unicode_resume_and_invalidation(self):
        port = AsyncMock()
        text = "Unit-上海🌐e\u0301" * 800
        messages = [UserMessage(content="Record"), AssistantMessage(content=text), UserMessage(content="Next")]
        offset = 1511
        tail = [AssistantMessage(content=text[offset:]), messages[-1]]
        await save(port, messages, tail, "First block", "route-a")
        row = port.call.call_args.kwargs["data"]
        self.assertNotIn(text[:60], row["data"])
        port.call.return_value = row
        pending, digest = await resume(port, messages, "route-a")
        self.assertEqual(digest, "First block")
        self.assertEqual(pending[0].content, text[offset:])
        self.assertEqual(messages[1].content, text)
        for source, route in [(messages, "route-b"), (messages[::-1], "route-a"),
                              ([messages[0], AssistantMessage(content=text + "!"), messages[-1]], "route-a")]:
            self.assertEqual(await resume(port, source, route), (source, ""))

    async def test_bad_cursor_and_malformed_state_restart_from_the_source(self):
        port = AsyncMock()
        messages = [UserMessage(content="Original content")]
        for data in ["", "null", "[]", "{}", "{bad json", *(
            json.dumps(dict(index=i, offset=j, digest="old", summary="Invalid"))
            for i, j in [(-1, 0), (1, 0), (0, -1), (0, 1000), (False, 0), (0, 0)]
        )]:
            port.call.return_value = {"data": data}
            self.assertEqual(await resume(port, messages, "a"), (messages, ""))

    def test_batch_splits_preserve_order_and_content(self):
        rng = random.Random(551)
        directive = instruction(1024, 512)
        for width in [1024, 2048, 4096, 8192]:
            for _ in range(10):
                original = [(UserMessage if i % 2 == 0 else AssistantMessage)(
                    content=rng.choice(["数字🧭", "A", "לילה", "Ça", "e\u0301"]) * rng.randint(1, 1600))
                    for i in range(8)]
                remaining, prior, parts = original, "", []
                while remaining:
                    batch, remaining = take_batch(remaining, prior, width, directive)
                    self.assertTrue(batch_fits(batch, width, directive))
                    fresh = batch[1:] if prior else batch
                    self.assertTrue(fresh and fresh[0].content)
                    parts.extend(message.content for message in fresh)
                    prior = "Verified earlier decisions."
                self.assertEqual("".join(parts), "".join(m.content for m in original))


if __name__ == "__main__":
    unittest.main()
