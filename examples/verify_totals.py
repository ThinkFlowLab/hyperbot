"""Verify a structured answer before a private GoalSession reports completion."""

import asyncio
import json
import os
import sys
from pathlib import Path

from hyperbot import Client
from hyperbot.goals import GoalSession
from openjiuwen.harness.goal import GoalAssessment, GoalAssessmentStatus as Status, GoalStatus

ROWS = {"A": [12, 5], "B": [7, 18]}
REQUEST = (f"Sum each row in {json.dumps(ROWS)}. Return a JSON object with one integer per row "
           "using its ID as key and one integer grand total named total. No other fields.")


def unique(pairs):
    result = dict(pairs)
    if len(result) != len(pairs):
        raise ValueError("Duplicate field")
    return result


def correction(text):
    try:
        report = json.loads(text, object_pairs_hook=unique)
    except (ValueError, TypeError, RecursionError):
        return "Return one JSON object with unique keys."
    if (not isinstance(report, dict) or report.keys() != ROWS.keys() | {"total"}
            or any(type(value) is not int for value in report.values())):
        return "Include each row and total exactly once with integer values."
    for key, amounts in ROWS.items():
        if report[key] != sum(amounts):
            return f"Recalculate row {key} from the original entries."
    if report["total"] != sum(report[key] for key in ROWS):
        return "Recalculate the grand total from the row sums."
    return None


async def main(url, bot_id, database):
    async with Client(url, os.environ["HYPERBOT_API_TOKEN"]) as api:
        session = GoalSession(api, bot_id, Path(database))
        if not await session.get():
            await session.start(REQUEST, max_attempts=4, token_budget=4096)
        attempts = []

        async def verify(goal, run):
            saved = await api.get_run(run["id"])
            if (goal.objective != REQUEST or saved["botId"] != bot_id
                    or saved["id"] != run["id"] or saved["state"] != "succeeded"):
                raise ValueError("Unexpected goal or result")
            attempts.append(saved["id"])
            feedback = correction(saved["output"])
            if feedback:
                return GoalAssessment(Status.CONTINUE, saved["id"], "Correct the report", feedback)
            return GoalAssessment(Status.COMPLETE, saved["id"])

        goal = await session.get()
        if not goal or goal.objective != REQUEST:
            raise ValueError("Use a separate database for this example")
        goal = await session.run_until_wait(verify, interval=0.2)
        if not goal:
            raise RuntimeError("The goal changed")
        done = goal.status == GoalStatus.COMPLETED
        print(json.dumps(dict(done=done, status=goal.status.value, checked=attempts, tokens=goal.token_usage.total_tokens,
                              evidence=goal.last_assessment.evidence if done else None)))


if __name__ == "__main__":
    asyncio.run(main(*sys.argv[1:]))
