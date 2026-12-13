"""Check opt-in plan sessions with fixture HTTP identities."""

import asyncio
import json
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import AsyncMock

from hyperbot.plan_session import PlanSession
from hyperbot.plans import select_tasks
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

    async def test_review_verified_workflow_before_saving(self):
        self.plan.tasks.append(TodoItem(id="b", content="Publish", description="Check first", depends_on=["a"]))
        await self.session.start(self.plan)
        with self.assertRaisesRegex(ValueError, "verified"):
            await self.session.propose_workflow("next", "New request")

        async def submit(bot, text, key):
            return dict(id="saved-" + json.loads(text)["step"], botId=bot, state="succeeded")

        self.api.create_run.side_effect = submit
        self.api.get_run.side_effect = lambda key: dict(id=key, botId="bot", state="succeeded")
        await self.session.run_until_wait(AsyncMock(return_value="Confidential result"))
        source = PlanSession(self.api, "bot", self.path, "report")
        draft, digest = await source.propose_workflow("next", "New request")
        self.assertEqual(draft.goal, "New request")
        self.assertEqual(draft.tasks, self.plan.tasks)
        self.assertNotIn("saved-", draft.model_dump_json())
        self.assertNotIn("Confidential", draft.model_dump_json())
        self.assertEqual([item.id for item in select_tasks(draft).ready], ["a"])

        for plan_id, goal, approval in [("next", "New request", ""), ("changed", "New request", digest),
                                        ("next", "Changed", digest)]:
            with self.assertRaisesRegex(ValueError, "approval"):
                await source.save_workflow(plan_id, goal, approved_digest=approval)
        with self.assertRaises(LookupError):
            await PlanSession(self.api, "bot", self.path, "next").get()
        valid = self.api.get_run.side_effect
        for patch in [{"id": "changed"}, {"state": "failed"}, {"botId": "other"}]:
            self.api.get_run.side_effect = lambda key: {**valid(key), **patch}
            with self.assertRaisesRegex(ValueError, "source run"):
                await source.save_workflow("next", "New request", approved_digest=digest)
        self.api.get_run.side_effect = valid
        self.api.get_bot.side_effect = lambda bot: {"id": bot, "shared": True}
        with self.assertRaises(PermissionError):
            await source.save_workflow("next", "New request", approved_digest=digest)
        self.api.get_bot.side_effect = lambda bot: {"id": bot}
        draft.tasks[0].content = "Unreviewed"
        saved = await source.save_workflow("next", "New request", approved_digest=digest)
        self.assertEqual((await saved.get()).tasks, self.plan.tasks)
        with self.assertRaisesRegex(ValueError, "already exists"):
            await source.save_workflow("next", "New request", approved_digest=digest)
        self.assertEqual(self.api.create_run.await_count, 2)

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

    async def test_release_only_verified_direct_inputs(self):
        self.plan.tasks.extend([TodoItem(id="b", content="Other"),
                                TodoItem(id="join", content="Review", depends_on=["a"])])
        await self.session.start(self.plan)
        inputs = {}

        async def submit(bot, text, key):
            data = json.loads(text)
            step = data["step"]
            inputs[step] = data["verified_inputs"]
            return dict(id=step, botId=bot, state="succeeded", output="Unchecked")

        self.api.create_run.side_effect = submit
        with self.assertRaisesRegex(ValueError, "Missing verified"):
            await self.session.advance(AsyncMock(return_value=" "))
        self.assertNotIn("join", inputs)
        self.api.get_run.side_effect = lambda key: dict(id=key, botId="bot", state="succeeded")

        async def verify(plan, key, run):
            self.assertEqual(plan.goal, "Report")
            self.assertEqual(run["id"], key)
            return f"Verified {key}"

        final = await self.session.run_until_wait(verify)
        self.assertEqual(final.get_progress_summary(), "3/3 completed")
        self.assertEqual(inputs["join"], {"a": "Verified a"})
        self.assertEqual(self.api.create_run.await_count, 3)

    async def test_wait_and_cancelled_prerequisite(self):
        self.plan.tasks.append(TodoItem(id="b", content="Next", depends_on=["a"]))
        await self.session.start(self.plan)
        self.api.create_run.return_value = dict(id="r", botId="bot", state="waiting_user")
        verify = AsyncMock()
        pending = await self.session.run_until_wait(verify)
        self.assertEqual(pending.get_task("a").meta_data["run"], "r")
        self.api.get_run.return_value = dict(id="r", botId="bot", state="failed")
        blocked = await self.session.run_until_wait(verify)
        self.assertEqual(select_tasks(blocked).blocked, {"b": ("a",)})
        self.assertIn("failed", blocked.get_task("a").result_summary)
        self.api.create_run.assert_awaited_once()
        verify.assert_not_awaited()

    async def test_late_verification_cannot_replace_a_committed_result(self):
        await self.session.start(self.plan)
        run = dict(id="r", botId="bot", state="succeeded")
        self.api.create_run.return_value = self.api.get_run.return_value = run

        async def late(*args):
            await self.session.advance(AsyncMock(return_value="First"))
            return "Late"

        with self.assertRaisesRegex(RuntimeError, "step changed"):
            await self.session.advance(late)
        self.assertEqual((await self.session.get()).get_task("a").result_summary, "First")

    async def test_revise_from_verified_evidence_and_resume(self):
        self.plan.tasks.append(TodoItem(id="publish", content="Publish", depends_on=["a"]))
        await self.session.start(self.plan, concurrency=1)
        self.api.create_run.side_effect = [
            dict(id=key, botId="bot", state="succeeded") for key in ("first", "second", "third")]
        await self.session.advance(AsyncMock(return_value="Source is outdated"))
        reviewed = await self.session.get()
        self.assertEqual(reviewed.get_task("a").result_summary, "Source is outdated")
        revised = await self.session.revise(reviewed, [
            TodoItem(id="refresh", content="Refresh source", depends_on=["a"]),
            TodoItem(id="review", content="Ask editor", depends_on=["a"])])
        self.assertEqual(revised.get_task("a"), reviewed.get_task("a"))
        self.assertIsNone(revised.get_task("publish"))
        with self.assertRaisesRegex(RuntimeError, "changed"):
            await self.session.revise(reviewed, [TodoItem(content="Stale")])

        restored = PlanSession(self.api, "bot", self.path, "report")
        self.assertEqual(await restored.get(), revised)
        self.assertEqual(list(await restored.advance(AsyncMock(return_value="Updated"))), ["refresh"])
        done = await restored.run_until_wait(AsyncMock(return_value="Reviewed"))
        self.assertEqual(done.get_progress_summary(), "3/3 completed")
        inputs = [json.loads(call.args[1]) for call in self.api.create_run.await_args_list]
        self.assertEqual([item["step"] for item in inputs], ["a", "refresh", "review"])
        self.assertEqual(inputs[1]["verified_inputs"], {"a": "Source is outdated"})
        with self.assertRaisesRegex(ValueError, "No pending"):
            await restored.revise(done, [TodoItem(content="Extra")])

    async def test_revision_preserves_running_steps_and_rejects_invalid_changes(self):
        self.plan.tasks.append(TodoItem(id="b", content="Next", depends_on=["a"]))
        await self.session.start(self.plan)
        self.api.create_run.return_value = dict(id="r", botId="bot", state="waiting_user")
        await self.session.dispatch()
        reviewed = await self.session.get()
        for invalid in [[], [TodoItem(id="a", content="Overwrite")],
                        [TodoItem(content="Fake", meta_data={"run": "bad"})],
                        [TodoItem(content="Fake", status="completed")],
                        [TodoItem(content="Missing", depends_on=["unknown"])],
                        [TodoItem(id="c", content="Cycle", depends_on=["c"])]]:
            with self.assertRaises(ValueError):
                await self.session.revise(reviewed, invalid)
            self.assertEqual(await self.session.get(), reviewed)
        step = TodoItem(id="c", content="New", depends_on=["a"])
        changed = await self.session.revise(reviewed, [step])
        self.assertEqual(changed.get_task("a"), reviewed.get_task("a"))
        self.api.get_run.return_value = dict(id="r", botId="bot", state="failed")
        blocked = await self.session.run_until_wait(AsyncMock())
        with self.assertRaisesRegex(ValueError, "cancelled"):
            await self.session.revise(blocked, [step])
        retry = await self.session.revise(blocked, [TodoItem(id="retry", content="Alternative")])
        self.assertEqual(retry.get_task("a"), blocked.get_task("a"))
        self.api.create_run.assert_awaited_once()


if __name__ == "__main__":
    unittest.main()
