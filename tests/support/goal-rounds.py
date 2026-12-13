"""Client process for the cold goal recovery system test."""

import asyncio
import json
import os
import sys

from hyperbot import Client
from hyperbot.goals import GoalSession
from openjiuwen.harness.goal import GoalAssessment, GoalAssessmentStatus as Status, GoalStatus


async def main():
    url, bot, path, mode = sys.argv[1:]
    async with Client(url, os.environ["TEST_TOKEN"]) as api:
        session = GoalSession(api, bot, path)

        async def verify(goal, run):
            assert goal.objective == "Calculate 17 + 25"
            durable = await api.get_run(run["id"])
            expected = ["Draft 42", "Verified 42", "Final total 42"][goal.attempt_count - 1]
            assert durable["output"] == expected
            if goal.attempt_count == 1:
                return GoalAssessment(Status.CONTINUE, run["id"], "Review the total", "Check the draft")
            if goal.attempt_count == 2:
                return GoalAssessment(Status.CONTINUE, run["id"], "Publish", "Publish the verified total")
            return GoalAssessment(Status.COMPLETE, run["id"])

        if mode == "start":
            await session.start("Calculate 17 + 25", max_attempts=3, token_budget=50)
            while True:
                run = await session.advance(verify)
                if run["state"] == "succeeded":
                    break
                await asyncio.sleep(0.2)
            goal = await session.get()
        else:
            restored = await session.get()
            assert restored.last_assessment.remaining_work == "Review the total"
            first = await api.get_run(restored.last_assessment.evidence)
            assert first["output"] == "Draft 42"
            goal = await session.run_until_wait(verify, interval=0.2)
        print(json.dumps(dict(id=goal.goal_id, attempts=goal.attempt_count, tokens=goal.token_usage.total_tokens,
                              remaining=goal.last_assessment.remaining_work, evidence=goal.last_assessment.evidence,
                              done=goal.status == GoalStatus.COMPLETED)))


asyncio.run(main())
