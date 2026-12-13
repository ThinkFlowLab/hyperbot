"""Verify the native goal store with separate Python processes and fixture identities."""

import asyncio
import json
from pathlib import Path
import subprocess
import sys
from tempfile import TemporaryDirectory
import unittest

import httpx
from hyperbot import Client
from hyperbot.goals import GoalSession
from openjiuwen.harness.goal import GoalOperationError, GoalStatus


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


if __name__ == "__main__":
    if len(sys.argv) == 3 and sys.argv[1] == "--seed":
        asyncio.run(seed(sys.argv[2]))
    else:
        unittest.main()
