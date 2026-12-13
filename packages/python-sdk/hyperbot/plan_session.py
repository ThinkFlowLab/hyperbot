"""Application checkpoints for accepted native Agent Core plans."""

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
