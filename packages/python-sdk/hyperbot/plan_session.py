"""Application checkpoints for accepted native Agent Core plans."""

import asyncio
import json
from uuid import uuid4
from contextlib import asynccontextmanager
from pathlib import Path

from openjiuwen.harness.schema.task import TaskPlan, TodoStatus

from . import Client
from .goals import _PrivateBotSession
from .plans import select_tasks


class PlanSession(_PrivateBotSession):
    def __init__(self, client: Client, bot_id: str, database: Path, plan_id: str):
        super().__init__(client, bot_id, database)
        if not plan_id.strip():
            raise ValueError("A stable application plan ID is required")
        self.plan_id = plan_id

    @asynccontextmanager
    async def _plans(self):
        async with self._database() as (db, session_id):
            db.execute("""CREATE TABLE IF NOT EXISTS plans(
                session TEXT NOT NULL, id TEXT NOT NULL, record TEXT NOT NULL,
                concurrency INTEGER NOT NULL, PRIMARY KEY(session, id))""")
            yield db, (session_id, self.plan_id)

    async def start(self, plan: TaskPlan, *, concurrency: int = 2) -> None:
        """Store a fresh plan explicitly accepted by the application."""
        if type(concurrency) is not int or not 1 <= concurrency <= 16:
            raise ValueError("Expected concurrency between 1 and 16")
        record = plan.model_dump_json()
        snapshot = TaskPlan.model_validate_json(record)
        if not snapshot.goal.strip() or not snapshot.tasks or snapshot.current_task_id is not None:
            raise ValueError("Expected a goal and at least one pending task")
        for task in snapshot.tasks:
            if (not task.content.strip() or task.status != TodoStatus.PENDING or task.result_summary is not None
                    or task.meta_data is not None or task.selected_model_id is not None):
                raise ValueError("Expected pending instructions without results, metadata or model overrides")
        select_tasks(snapshot)
        async with self._plans() as (db, identity):
            created = db.execute("INSERT INTO plans VALUES (?, ?, ?, ?) ON CONFLICT(session, id) DO NOTHING",
                                 (*identity, record, concurrency))
            if not created.rowcount:
                raise ValueError("Plan already exists")

    @asynccontextmanager
    async def _snapshot(self):
        async with self._plans() as (db, identity):
            row = db.execute("SELECT record, concurrency FROM plans WHERE session=? AND id=?", identity).fetchone()
            if not row:
                raise LookupError("Unknown plan")
            plan = TaskPlan.model_validate_json(row[0])
            yield plan, row[1]
            record = plan.model_dump_json()
            if record != row[0]:
                db.execute("UPDATE plans SET record=? WHERE session=? AND id=?", (record, *identity))

    async def get(self) -> TaskPlan:
        async with self._snapshot() as (plan, _):
            return plan

    async def _claim(self):
        async with self._snapshot() as (plan, limit):
            active = [task for task in plan.tasks if task.status == TodoStatus.IN_PROGRESS]
            for task in select_tasks(plan).ready[:limit - len(active)]:
                plan.mark_in_progress(task.id)
                current = plan.get_task(task.id)
                current.meta_data = {"key": uuid4().hex}
                active.append(current)
            return plan, active

    async def _submit(self, plan, task):
        binding = task.meta_data
        if run_id := binding.get("run"):
            run = await self.client.get_run(run_id)
        else:
            text = json.dumps({
                "goal": plan.goal,
                "step": task.id,
                "instruction": task.content,
                "description": task.description,
                "verified_inputs": {key: plan.get_task(key).result_summary for key in task.depends_on},
            }, ensure_ascii=False)
            run = await self.client.create_run(self.bot_id, text, binding["key"])
        if (run.get("botId") != self.bot_id or not isinstance(run.get("id"), str)
                or not run["id"] or (run_id and run_id != run["id"])):
            raise ValueError("Unexpected plan run")
        async with self._snapshot() as (latest, _):
            step = latest.get_task(task.id)
            if (not step or step.status != TodoStatus.IN_PROGRESS or step.meta_data["key"] != binding["key"]
                    or step.meta_data.get("run", run["id"]) != run["id"]):
                raise RuntimeError("Plan step changed")
            step.meta_data["run"] = run["id"]
        return run

    async def dispatch(self) -> dict[str, dict]:
        """Observe active runs and submit ready work up to the saved limit."""
        plan, active = await self._claim()
        results = await asyncio.gather(*(self._submit(plan, task) for task in active), return_exceptions=True)
        for result in results:
            if isinstance(result, BaseException):
                raise result
        return {task.id: run for task, run in zip(active, results)}
