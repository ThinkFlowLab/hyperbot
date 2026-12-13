"""Simulate an acknowledgement loss after the real server accepts a goal run."""

import asyncio
import json
import os
import sys

import httpx
from hyperbot import Client
from hyperbot.goals import GoalSession
from openjiuwen.harness.goal import GoalAssessment, GoalAssessmentStatus, GoalStatus


async def main():
    url, bot, path, mode = sys.argv[1:]
    token = os.environ["TEST_TOKEN"]
    async with Client(url, token) as api:
        session = GoalSession(api, bot, path)

        async def verify(goal, run):
            assert mode == "verify"
            async with httpx.AsyncClient(base_url=url, headers={"Authorization": f"Bearer {token}"},
                                         trust_env=False) as reader:
                files = await reader.get(f"/v1/runs/{run['id']}/artifacts")
                artifact, = files.raise_for_status().json()
                preview = await reader.get(f"/v1/artifacts/{artifact['id']}/preview")
                assert preview.raise_for_status().json()["text"].strip() == goal.objective
                return GoalAssessment(GoalAssessmentStatus.COMPLETE, artifact["id"])

        if mode == "start":
            await session.start("# Report\nReady.", max_attempts=1)
            submit = api.create_run

            async def lose_response(*args):
                await submit(*args)
                raise httpx.ReadTimeout("Lost acknowledgement")

            api.create_run = lose_response
            try:
                await session.dispatch()
            except httpx.ReadTimeout:
                api.create_run = submit

        goal = await session.run_until_wait(verify, interval=0.2)
        assert goal.attempt_count == 1
        if mode == "verify":
            assert goal.status == GoalStatus.COMPLETED
            print(json.dumps(goal.last_assessment.evidence))
        else:
            run = await session.dispatch()
            assert run["state"] == "waiting_user"
            print(json.dumps(run["id"]))


asyncio.run(main())
