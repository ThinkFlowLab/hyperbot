"""Check opt-in plan sessions with fixture HTTP identities."""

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


if __name__ == "__main__":
    unittest.main()
