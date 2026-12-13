"""Verify the native goal store with separate Python processes and fixture identities."""

import asyncio
import json
from pathlib import Path
import subprocess
import sys
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import AsyncMock

import httpx
from hyperbot import Client
from hyperbot.goals import GoalSession
from openjiuwen.harness.goal import GoalAssessment, GoalAssessmentStatus as Status, GoalOperationError, GoalStatus


def client(user, shared=False):
    def respond(request):
        if request.url.path == "/v1/me":
            return httpx.Response(200, json={"id": user})
        return httpx.Response(200, json={"id": request.url.path.split("/")[-1], "shared": shared})
    return Client("https://example.test", "fixture", transport=httpx.MockTransport(respond))


async def seed(path):
    async with client("owner") as api:
        session = GoalSession(api, "bot", path)
        await session.start("Verify release", max_attempts=2, token_budget=500)
        goal = await session.pause()
        print(goal.goal_id)


class PersistenceTests(unittest.IsolatedAsyncioTestCase):
    async def test_cold_reopen_and_owner_isolation(self):
        with TemporaryDirectory() as folder:
            path = Path(folder) / "goals.db"
            process = await asyncio.to_thread(subprocess.run, [sys.executable, __file__, "--seed", str(path)],
                                              capture_output=True, text=True, timeout=45, check=True)
            async with client("owner") as api:
                session = GoalSession(api, "bot", path)
                paused = await session.get()
                self.assertEqual(paused.goal_id, process.stdout.strip().splitlines()[-1])
                self.assertEqual(paused.status, GoalStatus.PAUSED)
                self.assertEqual((paused.max_attempts, paused.token_budget), (2, 500))
                with self.assertRaises(GoalOperationError):
                    await session.start("Replace", max_attempts=2)
                self.assertEqual((await session.resume()).status, GoalStatus.ACTIVE)
                self.assertIsNone(await GoalSession(api, "other", path).get())
                with self.assertRaises(ValueError):
                    await session.start("Invalid", max_attempts=True)
            async with client("other") as api:
                self.assertIsNone(await GoalSession(api, "bot", path).get())
            async with client("owner", shared=True) as api:
                with self.assertRaises(PermissionError):
                    await GoalSession(api, "bot", path).pause()

    async def test_lost_response_reuses_key_and_waiting_run(self):
        submissions = []
        run = {"id": "task", "botId": "bot", "state": "waiting_user"}

        def handle(request):
            if request.method == "POST":
                submissions.append((request.headers["idempotency-key"], json.loads(request.content)))
                if len(submissions) == 1:
                    raise httpx.ReadTimeout("Lost acknowledgement")
            elif request.url.path == "/v1/me":
                return httpx.Response(200, json={"id": "owner"})
            elif request.url.path == "/v1/bots/bot":
                return httpx.Response(200, json={"id": "bot"})
            else:
                self.assertEqual(request.url.path, "/v1/runs/task")
            return httpx.Response(200, json=run)

        with TemporaryDirectory() as folder:
            path = Path(folder) / "goals.db"
            async with Client("https://example.test", "fixture", transport=httpx.MockTransport(handle)) as api:
                session = GoalSession(api, "bot", path)
                self.assertIsNone(await session.dispatch())
                goal = await session.start("Check", max_attempts=1)
                with self.assertRaises(httpx.ReadTimeout):
                    await session.dispatch()
                restored = GoalSession(api, "bot", path)
                await restored.pause()
                self.assertIsNone(await restored.dispatch())
                self.assertEqual((await restored.resume()).revision, goal.revision)
                self.assertEqual(await restored.dispatch(), run)
                self.assertEqual(await session.dispatch(), run)
                self.assertEqual(len(submissions), 2)
                self.assertEqual(submissions[0], submissions[1])
                self.assertEqual(submissions[0][1], {"botId": "bot", "input": "Check"})
                self.assertEqual((await session.get()).attempt_count, 1)

    async def test_assessment_and_usage_commit_once(self):
        async def verify(goal, run):
            if goal.attempt_count == 1:
                return GoalAssessment(Status.CONTINUE, "Draft saved", "Review", "Check the draft")
            return GoalAssessment(Status.COMPLETE, "Reviewed draft")

        with TemporaryDirectory() as folder:
            async with client("owner") as api:
                session = GoalSession(api, "bot", Path(folder) / "goals.db")
                await session.start("Report", max_attempts=2)
                api.create_run = AsyncMock(side_effect=[dict(id=i, botId="bot", state="succeeded")
                                                        for i in ("first", "second")])
                api.run_usage = AsyncMock(return_value={"totals": {"inputTokens": 10, "outputTokens": 3,
                                                                    "cachedInputTokens": 4}})
                with self.assertRaises(ValueError):
                    await session.advance(AsyncMock(return_value=GoalAssessment(Status.COMPLETE, "")))
                self.assertEqual((await session.get()).token_usage.total_tokens, 0)
                api.get_run = AsyncMock(return_value=dict(id="first", botId="bot", state="succeeded"))
                await session.advance(verify)
                self.assertEqual((await session.get()).last_assessment.remaining_work, "Review")
                await session.advance(verify)
                self.assertIn("Check the draft", api.create_run.call_args.args[1])
                self.assertIsNone(await session.advance(verify))
                done = await session.get()
                self.assertEqual(done.status, GoalStatus.COMPLETED)
                self.assertEqual((done.token_usage.total_tokens, done.token_usage.cached_input_tokens), (26, 8))
                self.assertEqual(api.create_run.await_count, 2)

    async def test_late_verifier_cannot_double_count_or_replace_result(self):
        with TemporaryDirectory() as folder:
            async with client("owner") as api:
                session = GoalSession(api, "bot", Path(folder) / "goals.db")
                await session.start("Report", max_attempts=2)
                run = dict(id="first", botId="bot", state="succeeded")
                api.create_run = AsyncMock(return_value=run)
                api.get_run = AsyncMock(return_value=run)
                api.run_usage = AsyncMock(return_value={"totals": dict(inputTokens=5, outputTokens=3)})

                async def late(goal, run):
                    await session.advance(AsyncMock(return_value=GoalAssessment(Status.COMPLETE, "Checked")))
                    return GoalAssessment(Status.BLOCKED, "Stale")

                with self.assertRaisesRegex(RuntimeError, "attempt changed"):
                    await session.advance(late)
                done = await session.get()
                self.assertEqual(done.token_usage.total_tokens, 8)
                self.assertEqual(done.status, GoalStatus.COMPLETED)
                self.assertEqual(done.last_assessment.evidence, "Checked")

    async def test_loop_guard_reopens_with_goal_and_keeps_native_usage(self):
        for cycle in (["Check"], ["Check", "Retry"]):
            with TemporaryDirectory() as folder, self.subTest(cycle=cycle):
                async with client("owner") as api:
                    path = Path(folder) / "goals.db"
                    session = GoalSession(api, "bot", path)
                    await session.start("Report", max_attempts=10, detect_loops=True)
                    api.create_run = AsyncMock(side_effect=lambda bot, text, key:
                                               dict(id=key, botId=bot, state="succeeded"))
                    api.run_usage = AsyncMock(return_value={"totals": dict(inputTokens=2, outputTokens=1)})
                    reports = [GoalAssessment(Status.CONTINUE, "Still missing", "Receipt", step)
                               for step in cycle * 3]
                    verify = AsyncMock(side_effect=reports)
                    for _ in reports[:-1]:
                        await session.advance(verify)
                    restored = GoalSession(api, "bot", path)
                    goal = await restored.run_until_wait(verify)
                    self.assertEqual(goal.status, GoalStatus.BLOCKED)
                    self.assertIn(f"{len(cycle)}-step", goal.last_assessment.evidence)
                    self.assertIn("Still missing", goal.last_assessment.evidence)
                    self.assertEqual(goal.last_assessment.next_instruction, cycle[-1])
                    self.assertEqual(goal.token_usage.total_tokens, 3 * len(reports))
                    self.assertIsNone(await session.dispatch())
                    self.assertEqual(api.create_run.await_count, len(reports))
                    await restored.resume()
                    done = await restored.run_until_wait(AsyncMock(return_value=GoalAssessment(Status.COMPLETE, "Found")))
                    self.assertEqual(done.status, GoalStatus.COMPLETED)
                    await restored.cancel(done.goal_id)
                    await session.start("Replacement", max_attempts=5)
                    for _ in range(3):
                        await session.advance(AsyncMock(return_value=reports[0]))
                    self.assertEqual((await session.get()).status, GoalStatus.ACTIVE)

    async def test_progress_and_native_limit_precedence(self):
        with TemporaryDirectory() as folder:
            async with client("owner") as api:
                session = GoalSession(api, "bot", Path(folder) / "goals.db")
                await session.start("Report", max_attempts=5, detect_loops=True)
                api.create_run = AsyncMock(side_effect=lambda bot, text, key: dict(id=key, botId=bot, state="succeeded"))
                api.run_usage = AsyncMock(return_value={"totals": dict(inputTokens=2, outputTokens=1)})
                verify = AsyncMock(side_effect=[GoalAssessment(Status.CONTINUE, evidence, "Review", "Check")
                                                for evidence in ("One", "Two", "Three", "Three", "Three")])
                goal = await session.run_until_wait(verify)
                self.assertEqual(goal.status, GoalStatus.BLOCKED)
                self.assertIn("max_attempts", goal.last_assessment.evidence)
                self.assertEqual(api.create_run.await_count, 5)

    async def test_limits_block_continuation(self):
        for attempts, budget, missing, reason in [(1, 20, 0, "max_attempts"), (2, 10, 0, "token_budget"),
                                                   (2, 20, 1, "Missing token usage")]:
            with TemporaryDirectory() as folder, self.subTest(reason):
                async with client("owner") as api:
                    session = GoalSession(api, "bot", Path(folder) / "goals.db")
                    await session.start("Report", max_attempts=attempts, token_budget=budget)
                    run = dict(id="first", botId="bot", state="succeeded")
                    api.create_run = AsyncMock(return_value=run)
                    api.get_run = AsyncMock(return_value=run)
                    api.run_usage = AsyncMock(return_value={"totals": dict(calls=1, measuredCalls=1-missing,
                        unknownCalls=missing, unreportedCalls=0, inputTokens=9, outputTokens=1)})
                    verify = AsyncMock(return_value=GoalAssessment(Status.CONTINUE, "Draft", "Review", "Check"))
                    await session.advance(verify)
                    blocked = await session.get()
                    self.assertEqual(blocked.status, GoalStatus.BLOCKED)
                    self.assertIn(reason, blocked.last_assessment.evidence)
                    await session.resume()
                    await session.advance(verify)
                    self.assertEqual((await session.get()).status, GoalStatus.BLOCKED)
                    api.create_run.assert_awaited_once()
                    if missing:
                        verify.assert_not_awaited()

    async def test_cancel_requires_matching_goal_run_and_host_confirmation(self):
        with TemporaryDirectory() as folder:
            async with client("owner") as api:
                session = GoalSession(api, "bot", Path(folder) / "goals.db")
                goal = await session.start("Report", max_attempts=2)
                run = dict(id="first", botId="bot", state="waiting_user", attempt=2)
                api.create_run = AsyncMock(return_value=run)
                api.cancel_run = AsyncMock(side_effect=[dict(run, state="interrupted", error="tool_outcome_unknown"),
                                                        dict(run, state="cancelled")])
                verifier = AsyncMock()
                waiting = await session.run_until_wait(verifier)
                self.assertEqual(waiting.status, GoalStatus.ACTIVE)
                verifier.assert_not_awaited()
                with self.assertRaises(RuntimeError):
                    await session.cancel(goal.goal_id, run_id="other", expected_attempt=2)
                with self.assertRaises(RuntimeError):
                    await session.cancel("other", run_id="first", expected_attempt=2)
                api.cancel_run.assert_not_awaited()
                with self.assertRaisesRegex(RuntimeError, "unconfirmed"):
                    await session.cancel(goal.goal_id, run_id="first", expected_attempt=2)
                api.cancel_run.assert_awaited_once_with("first", 2)
                self.assertEqual((await session.get()).status, GoalStatus.PAUSED)
                self.assertIsNone(await session.dispatch())
                previous = await session.cancel(goal.goal_id, run_id="first", expected_attempt=2)
                self.assertEqual(previous.goal_id, goal.goal_id)
                self.assertIsNone(await session.run_until_wait(verifier))
                new = await session.start("Review", max_attempts=1)
                self.assertIsNone(await session.advance(verifier, goal_id=goal.goal_id))
                self.assertEqual((await session.get()).attempt_count, 0)
                await session.cancel(new.goal_id)
                self.assertIsNone(await session.get())
                api.create_run.assert_awaited_once()


if __name__ == "__main__":
    if len(sys.argv) == 3 and sys.argv[1] == "--seed":
        asyncio.run(seed(sys.argv[2]))
    else:
        unittest.main()
