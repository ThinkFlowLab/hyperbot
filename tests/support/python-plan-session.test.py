"""Check opt-in plan sessions with fixture HTTP identities."""

import asyncio
import json
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import AsyncMock

from hyperbot.plan_session import PlanSession
from openjiuwen.harness.schema.task import TaskPlan, TodoItem


class SessionTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.api = AsyncMock()
        self.api.current_user.return_value = {"id": "owner"}
        self.api.get_bot.side_effect = lambda bot: {"id": bot}
        folder = TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.path = Path(folder.name) / "app.db"
        self.session = PlanSession(self.api, "bot", self.path, "report")
        self.plan = TaskPlan(goal="Report", tasks=[TodoItem(id="a", content="Check")])

    async def test_reopen_and_isolation(self):
        await self.session.start(self.plan, concurrency=1)
        self.plan.goal = "Changed"
        restored = PlanSession(self.api, "bot", self.path, "report")
        self.assertEqual((await restored.get()).goal, "Report")
        with self.assertRaisesRegex(ValueError, "already exists"):
            await restored.start(self.plan)
        for bot, plan in [("other", "report"), ("bot", "other")]:
            with self.assertRaises(LookupError):
                await PlanSession(self.api, bot, self.path, plan).get()
        self.api.current_user.return_value = {"id": "reader"}
        with self.assertRaises(LookupError):
            await self.session.get()
        self.api.get_bot.side_effect = lambda bot: {"id": bot, "shared": True}
        with self.assertRaises(PermissionError):
            await restored.get()

    async def test_reject_prefilled_execution_state(self):
        for kwargs in [dict(meta_data={"run": "forged"}), dict(result_summary="done"),
                       dict(selected_model_id="model"), dict(status="completed")]:
            self.plan.tasks = [TodoItem(content="Check", **kwargs)]
            with self.assertRaises(ValueError):
                await self.session.start(self.plan)
        self.assertFalse(self.path.exists())

    async def test_concurrent_dispatch_and_lost_response(self):
        self.plan.tasks.extend([TodoItem(id="b", content="Draft"), TodoItem(id="c", content="Review"),
                                TodoItem(id="join", content="Join", depends_on=["a", "b"])])
        await self.session.start(self.plan, concurrency=2)
        both = asyncio.Event()
        submissions = []

        async def submit(bot, text, key):
            step = json.loads(text)["step"]
            submissions.append((step, key, text))
            if len(submissions) == 2:
                both.set()
            await asyncio.wait_for(both.wait(), 2)
            if step == "a" and len(submissions) == 2:
                raise TimeoutError("Lost acknowledgement")
            return dict(id=step, botId=bot, state="queued")

        self.api.create_run.side_effect = submit
        with self.assertRaisesRegex(TimeoutError, "Lost acknowledgement"):
            await self.session.dispatch()
        self.assertEqual({item[0] for item in submissions}, {"a", "b"})
        self.assertEqual(len({item[1] for item in submissions}), 2)
        restored = PlanSession(self.api, "bot", self.path, "report")
        self.api.get_run.return_value = dict(id="b", botId="bot", state="waiting_user")
        runs = await restored.dispatch()
        self.assertEqual(list(runs), ["a", "b"])
        self.assertEqual(runs["b"]["state"], "waiting_user")
        self.assertEqual(len(submissions), 3)
        self.assertEqual(submissions[2], next(item for item in submissions if item[0] == "a"))
        self.api.get_run.assert_awaited_once_with("b")
        snapshot = await self.session.get()
        self.assertEqual(snapshot.get_task("a").meta_data["run"], "a")
        self.assertIsNone(snapshot.get_task("c").meta_data)
        self.assertIsNone(snapshot.get_task("join").meta_data)

    async def test_no_cross_bot_run_binding(self):
        await self.session.start(self.plan)
        self.api.create_run.return_value = dict(id="run", botId="other", state="succeeded")
        with self.assertRaises(ValueError):
            await self.session.dispatch()
        self.assertNotIn("run", (await self.session.get()).get_task("a").meta_data)


if __name__ == "__main__":
    unittest.main()
