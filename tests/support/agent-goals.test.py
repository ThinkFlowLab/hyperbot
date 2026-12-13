"""Verify the native goal lifecycle required by the Hyperbot Worker."""

import asyncio
import unittest
from unittest.mock import AsyncMock

from openjiuwen.core.session.agent import create_agent_session
from openjiuwen.core.session.checkpointer import NoopCheckpointer
from openjiuwen.core.single_agent import AgentCard
from openjiuwen.harness.goal import (
    GoalAssessment, GoalAssessmentStatus, GoalManager, GoalStatus, SessionGoalStore,
)
from openjiuwen.harness.task_loop.event_manager import EventManager


class NativeGoalTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        card = AgentCard(id="fixture", name="Fixture", description="Goal lifecycle")
        self.session = create_agent_session(session_id="test", card=card, checkpointer=NoopCheckpointer())
        self.attach()

    def attach(self):
        self.lock = asyncio.Lock()
        self.queue = EventManager()
        self.manager = GoalManager(
            store=SessionGoalStore(self.session), event_manager=self.queue, control_lock=self.lock,
            has_output_stream=lambda: True, cancel_active_round=AsyncMock(),
            emit_event=lambda event: None, notify_work=lambda: None, language="en",
        )

    async def test_reattach_rejects_stale_attempts_and_deduplicates_work(self):
        goal = await self.manager.set("Verify the report", token_budget=2000, max_attempts=3)
        stale = dict(goal_id=goal.goal_id, revision=goal.revision)
        await self.manager.pause()
        self.assertFalse(self.queue.has_pending_work())
        self.attach()
        self.assertEqual((await self.manager.get()).status, GoalStatus.PAUSED)
        current = await self.manager.resume()
        self.assertEqual(current.goal_id, goal.goal_id)
        self.assertGreater(current.revision, goal.revision)
        async with self.lock:
            self.assertFalse(self.manager.ensure_active_goal_work_locked())
        self.assertIsNone(await self.manager.begin_attempt(**stale))
        active = dict(goal_id=current.goal_id, revision=current.revision)
        work = self.queue.next_work()
        self.assertEqual(work.context["revision"], current.revision)
        self.queue.mark_started(work)
        self.assertEqual((await self.manager.begin_attempt(**active)).attempt_count, 1)
        await self.manager.accumulate_usage(**active, input_tokens=100, output_tokens=20, cached_input_tokens=50)
        complete = GoalAssessment(status=GoalAssessmentStatus.COMPLETE, evidence="Report verified")
        self.assertIsNone(await self.manager.apply_assessment(**stale, assessment=complete))
        await self.manager.apply_assessment(**active, assessment=complete)
        self.queue.mark_finished(work)
        self.assertFalse(self.queue.has_pending_work())
        self.attach()
        done = await self.manager.get()
        self.assertEqual(done.status, GoalStatus.COMPLETED)
        self.assertEqual(done.last_assessment.evidence, complete.evidence)
        self.assertEqual(done.token_usage.total_tokens, 120)
        self.assertEqual(done.token_usage.cached_input_tokens, 50)
        self.assertEqual((done.token_budget, done.max_attempts), (2000, 3))

    async def test_paused_attempt_can_finish_without_starting_more_work(self):
        goal = await self.manager.set("Review the result")
        active = dict(goal_id=goal.goal_id, revision=goal.revision)
        work = self.queue.next_work()
        self.queue.mark_started(work)
        await self.manager.begin_attempt(**active)
        await self.manager.pause()
        assessment = GoalAssessment(status=GoalAssessmentStatus.CONTINUE, evidence="Draft ready",
                                    remaining_work="Check the totals")
        paused = await self.manager.apply_assessment(**active, assessment=assessment)
        self.queue.mark_finished(work)
        self.assertEqual(paused.status, GoalStatus.PAUSED)
        self.assertFalse(self.queue.has_pending_work())
        resumed = await self.manager.resume()
        self.assertEqual(resumed.last_assessment.remaining_work, assessment.remaining_work)
        self.assertTrue(self.queue.has_pending_work())
        self.assertGreater(resumed.revision, goal.revision)


if __name__ == "__main__":
    unittest.main()
