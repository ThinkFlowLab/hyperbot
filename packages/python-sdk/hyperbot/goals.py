"""Opt-in, application-owned persistence for native Agent Core goals."""

import asyncio
from contextlib import asynccontextmanager, closing
from hashlib import sha256
import json
from pathlib import Path
import sqlite3
from uuid import uuid4

from openjiuwen.harness.goal import (
    GoalAssessment, GoalAssessmentStatus, GoalEvaluator, GoalManager, GoalRecord,
    GoalStatus, GoalStopConfig, GoalStopStrategy,
)
from openjiuwen.harness.schema.interaction import RoundWorkItem
from openjiuwen.harness.task_loop.event_manager import EventManager

from . import Client


class _Store:
    """One GoalManager store inside an application transaction."""

    def __init__(self, db, session_id):
        self.db = db
        self.session_id = session_id

    def pending(self):
        return self.db.execute("SELECT key, input, run FROM pending WHERE session=?",
                               (self.session_id,)).fetchone()

    def load(self):
        row = self.db.execute("SELECT record FROM goals WHERE session=?", (self.session_id,)).fetchone()
        if row is None:
            return None
        record = GoalRecord.from_dict(json.loads(row[0]))
        if record.session_id != self.session_id:
            raise ValueError("Goal session mismatch")
        return record

    def save(self, record):
        if record.session_id != self.session_id:
            raise ValueError("Goal session mismatch")
        self.db.execute("""INSERT INTO goals(session,record) VALUES (?,?)
            ON CONFLICT(session) DO UPDATE SET record=excluded.record""",
                        (self.session_id, json.dumps(record.to_dict())))

    def clear(self):
        self.db.execute("DELETE FROM goals WHERE session=?", (self.session_id,))

    async def commit(self):
        # The enclosing transaction commits the record and its application state together.
        pass


class GoalSession:
    """One goal per private Bot and authenticated owner in a deployment-specific database."""

    def __init__(self, client: Client, bot_id: str, database: Path):
        self.client = client
        self.bot_id = bot_id
        self.database = Path(database)

    @asynccontextmanager
    async def _transaction(self):
        user = await self.client.current_user()
        bot = await self.client.get_bot(self.bot_id)
        if (not isinstance(user.get("id"), str) or not user["id"] or user.get("kind") == "service"
                or bot.get("id") != self.bot_id or bot.get("shared")):
            raise PermissionError("A private Bot owned by the current user is required")
        session_id = sha256(json.dumps([user["id"], self.bot_id]).encode()).hexdigest()
        if not self.database.exists():
            self.database.touch(mode=0o600, exist_ok=False)
        with closing(sqlite3.connect(self.database, timeout=0)) as db, db:
            db.execute("BEGIN IMMEDIATE")
            db.execute("CREATE TABLE IF NOT EXISTS goals(session TEXT PRIMARY KEY, record TEXT NOT NULL)")
            db.execute("""CREATE TABLE IF NOT EXISTS pending(
                session TEXT PRIMARY KEY, key TEXT UNIQUE NOT NULL, input TEXT NOT NULL, run TEXT)""")
            store = _Store(db, session_id)
            events = EventManager()
            if store.pending():
                goal = store.load()
                events.mark_started(RoundWorkItem.goal(inputs={}, goal_id=goal.goal_id,
                                                       revision=goal.revision, session_id=session_id))

            async def cancel(**kwargs):
                raise RuntimeError("Replacing an active goal is unsupported")

            manager = GoalManager(store=store, event_manager=events, control_lock=asyncio.Lock(),
                                  has_output_stream=lambda: False, cancel_active_round=cancel,
                                  emit_event=lambda event: None, notify_work=lambda: None, language="en")
            yield manager, store

    async def start(self, objective: str, *, max_attempts: int, token_budget: int | None = None) -> GoalRecord:
        limits = (max_attempts,) if token_budget is None else (max_attempts, token_budget)
        for limit in limits:
            if type(limit) is not int or limit < 1:
                raise ValueError("Goal limits must be positive integers")
        async with self._transaction() as (manager, _):
            return await manager.set(objective, max_attempts=max_attempts, token_budget=token_budget)

    async def get(self) -> GoalRecord | None:
        async with self._transaction() as (manager, _):
            return await manager.get()

    async def pause(self) -> GoalRecord | None:
        async with self._transaction() as (manager, _):
            return await manager.pause()

    async def resume(self) -> GoalRecord | None:
        async with self._transaction() as (manager, _):
            return await manager.resume()

    async def _claim(self):
        async with self._transaction() as (manager, store):
            goal = await manager.get()
            if not goal or goal.status != GoalStatus.ACTIVE:
                return None
            pending = store.pending()
            if pending:
                return pending
            identity = dict(goal_id=goal.goal_id, revision=goal.revision)
            decision = _evaluate(goal, GoalAssessment(status=GoalAssessmentStatus.CONTINUE,
                                                       evidence="Checking remaining budget"))
            if decision.status == GoalAssessmentStatus.BLOCKED:
                await manager.apply_assessment(**identity, assessment=decision)
                return None
            text = goal.objective
            previous = goal.last_assessment
            if previous and previous.next_instruction:
                text += "\n\nNext step: " + previous.next_instruction
            if not await manager.begin_attempt(**identity):
                raise RuntimeError("Goal generation changed")
            store.db.execute("INSERT INTO pending(session, key, input) VALUES (?, ?, ?)",
                             (store.session_id, uuid4().hex, text))
            return store.pending()

    async def dispatch(self) -> dict | None:
        """Submit one goal attempt or observe the same run after interruption."""
        pending = await self._claim()
        if not pending:
            return None
        key, text, run_id = pending
        run = (await self.client.get_run(run_id) if run_id else
               await self.client.create_run(self.bot_id, text, key))
        if (run.get("botId") != self.bot_id or not isinstance(run.get("id"), str)
                or not run["id"] or (run_id and run_id != run["id"])):
            raise ValueError("Unexpected goal run")
        async with self._transaction() as (manager, store):
            updated = store.db.execute("""UPDATE pending SET run=?
                WHERE session=? AND key=? AND (run IS NULL OR run=?)""",
                                       (run["id"], store.session_id, key, run["id"]))
            if updated.rowcount != 1:
                raise RuntimeError("Goal attempt changed")
        return run


def _evaluate(goal, assessment):
    evaluator = GoalEvaluator(GoalStopConfig(strategy=GoalStopStrategy.AGENT_REPORT))
    return evaluator.assess(goal, agent_report=assessment)
