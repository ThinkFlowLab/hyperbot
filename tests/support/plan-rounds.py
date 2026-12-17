"""Application verification for the local multi-process plan test."""

import asyncio
import json
import os
import sys
from pathlib import Path
from contextlib import suppress
from tempfile import TemporaryDirectory
from unittest.mock import AsyncMock

from review_skill import preview_skill, stage_skill

import httpx
from hyperbot import Client
from hyperbot.plan_session import PlanSession
from openjiuwen.harness.schema.task import TaskPlan, TodoItem


async def main():
    url, bot, path, mode = sys.argv[1:]
    async with Client(url, os.environ["TEST_TOKEN"]) as api:
        session = PlanSession(api, bot, path, "sales")
        if mode == "start":
            plan = TaskPlan(goal="Sum the two regions", tasks=[
                TodoItem(id="east", content="Report the east region"),
                TodoItem(id="west", content="Report the west region"),
                TodoItem(id="combine", content="Add the totals", depends_on=["east", "west"]),
            ])
            await session.start(plan, concurrency=2)
            submitted = {}
            create = api.create_run

            async def lose_one(bot_id, text, key):
                run = await create(bot_id, text, key)
                step = json.loads(text)["step"]
                submitted[step] = run["id"]
                if step == "east":
                    raise httpx.ReadTimeout("Lost acknowledgement")
                return run

            api.create_run = lose_one
            try:
                await session.dispatch()
            except httpx.ReadTimeout:
                pending = await session.get()
                assert "run" not in pending.get_task("east").meta_data
                assert pending.get_task("west").meta_data["run"] == submitted["west"]
                print(json.dumps(submitted))
                return
            raise AssertionError("The client should observe the timeout")

        async def verify(plan, step, run):
            assert plan.goal == "Sum the two regions"
            result = await api.get_run(run["id"])
            expected = {"east": "East 17", "west": "West 25", "combine": "42"}[step]
            assert result["output"] == expected
            return expected.split()[-1]

        final = await session.run_until_wait(verify, interval=0.2)
        assert final.get_progress_summary() == "3/3 completed"
        assert await session.dispatch() == {}
        draft, digest = await session.propose_workflow("next", "Sum the next two regions")
        assert all(item.meta_data is None and item.result_summary is None for item in draft.tasks)
        assert draft.get_task("combine").depends_on == ["east", "west"]
        accepted = await session.save_workflow("next", draft.goal, approved_digest=digest)
        assert await accepted.get() == draft
        directory = Path(path).parent
        name = "region-totals"
        staged = directory.resolve(strict=True) / "SKILL.md"
        preview, approval = await preview_skill(session, name, directory)
        oversized = draft.model_copy(deep=True)
        oversized.tasks[0].content = "x" * 7168
        fake = AsyncMock(plan_id="large")
        fake.propose_workflow.return_value = oversized, digest
        try:
            await preview_skill(fake, name, directory)
        except ValueError as error:
            assert "limit" in str(error)
        else:
            raise AssertionError("Accepted oversized Skill")
        assert approval != digest
        assert not staged.exists()
        for proposed, confirm in [(name, digest), ("other", approval), ("../bad", approval)]:
            try:
                await stage_skill(session, proposed, directory, approved_digest=confirm)
            except ValueError:
                assert not staged.exists()
            else:
                raise AssertionError("Unexpected Skill write")
        with TemporaryDirectory() as temporary:
            alias = Path(temporary) / "reviewed"
            alias.symlink_to(directory.resolve(strict=True), target_is_directory=True)
            assert await stage_skill(session, name, alias, approved_digest=approval) == staged
        assert staged.read_text(encoding="utf-8") == preview
        with suppress(FileExistsError):
            await stage_skill(session, name, directory, approved_digest=approval)
            raise AssertionError("Skill overwritten")
        print(json.dumps({item.id: item.meta_data["run"] for item in final.tasks}))


asyncio.run(main())
