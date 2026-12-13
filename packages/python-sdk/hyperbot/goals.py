"""Opt-in, application-owned persistence for native Agent Core goals."""

import asyncio
from contextlib import asynccontextmanager, closing
from hashlib import sha256
import json
import math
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
        self.db.execute("DELETE FROM goal_loops WHERE session=?", (self.session_id,))

    def check_loop(self, decision):
        row = self.db.execute("SELECT history FROM goal_loops WHERE session=?", (self.session_id,)).fetchone()
        if not row:
            return decision
        history = []
        if decision.status == GoalAssessmentStatus.CONTINUE:
            digest = sha256(json.dumps(decision.to_dict(), sort_keys=True).encode()).hexdigest()
            history = json.loads(row[0])[-5:] + [digest]
            for width in (1, 2):
                if history[-3 * width:] == history[-width:] * 3:
                    decision = GoalAssessment(
                        GoalAssessmentStatus.BLOCKED,
                        f"Repeated {width}-step assessment cycle three times. Last evidence: {decision.evidence}",
                        decision.remaining_work, decision.next_instruction)
                    break
        self.db.execute("UPDATE goal_loops SET history=? WHERE session=?",
                        (json.dumps(history), self.session_id))
        return decision

    async def commit(self):
        # The enclosing transaction commits the record and its application state together.
        pass


class _PrivateBotSession:

    def __init__(self, client: Client, bot_id: str, database: Path):
        self.client = client
        self.bot_id = bot_id
        self.database = Path(database)

    @asynccontextmanager
    async def _database(self):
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
            yield db, session_id


class GoalSession(_PrivateBotSession):
    """One goal per private Bot and authenticated owner in a deployment-specific database."""

    @asynccontextmanager
    async def _transaction(self):
        async with self._database() as (db, session_id):
            db.execute("CREATE TABLE IF NOT EXISTS goals(session TEXT PRIMARY KEY, record TEXT NOT NULL)")
            db.execute("""CREATE TABLE IF NOT EXISTS pending(
                session TEXT PRIMARY KEY, key TEXT UNIQUE NOT NULL, input TEXT NOT NULL, run TEXT)""")
            db.execute("CREATE TABLE IF NOT EXISTS goal_loops(session TEXT PRIMARY KEY, history TEXT NOT NULL)")
            store = _Store(db, session_id)
            events = EventManager()
            if store.pending():
                goal = store.load()
                events.mark_started(RoundWorkItem.goal(inputs={}, goal_id=goal.goal_id,
                                                       revision=goal.revision, session_id=session_id))

            async def cancel(**kwargs):
                if store.pending():
                    raise RuntimeError("Unresolved goal run")

            manager = GoalManager(store=store, event_manager=events, control_lock=asyncio.Lock(),
                                  has_output_stream=lambda: False, cancel_active_round=cancel,
                                  emit_event=lambda event: None, notify_work=lambda: None, language="en")
            yield manager, store

    async def start(self, objective: str, *, max_attempts: int, token_budget: int | None = None,
                    detect_loops: bool = False) -> GoalRecord:
        if type(detect_loops) is not bool:
            raise ValueError("Expected a boolean for detect_loops")
        limits = (max_attempts,) if token_budget is None else (max_attempts, token_budget)
        for limit in limits:
            if type(limit) is not int or limit < 1:
                raise ValueError("Goal limits must be positive integers")
        async with self._transaction() as (manager, store):
            goal = await manager.set(objective, max_attempts=max_attempts, token_budget=token_budget)
            if detect_loops:
                store.db.execute("INSERT INTO goal_loops(session, history) VALUES (?, '[]')", (store.session_id,))
            return goal

    async def get(self) -> GoalRecord | None:
        async with self._transaction() as (manager, _):
            return await manager.get()

    async def pause(self) -> GoalRecord | None:
        async with self._transaction() as (manager, _):
            return await manager.pause()

    async def resume(self) -> GoalRecord | None:
        async with self._transaction() as (manager, _):
            return await manager.resume()

    async def cancel(self, goal_id: str, *, run_id: str | None = None,
                     expected_attempt: int | None = None) -> GoalRecord:
        """Clear a specific goal only after any bound run confirms cancellation."""
        async with self._transaction() as (manager, store):
            current = await manager.get()
            if not current or current.goal_id != goal_id:
                raise RuntimeError("Goal changed")
            pending = store.pending()
            if not pending:
                if run_id is not None or expected_attempt is not None:
                    raise RuntimeError("Goal attempt changed")
                return await manager.clear()
            if not run_id or pending[2] != run_id or expected_attempt is None:
                raise RuntimeError("Confirm the bound run ID and attempt before cancelling")
            await manager.pause()

        result = await self.client.cancel_run(run_id, expected_attempt)
        if (result.get("id") != run_id or result.get("botId") != self.bot_id
                or result.get("attempt", 0) != expected_attempt or result.get("state") != "cancelled"):
            raise RuntimeError("Cancellation unconfirmed. Inspect the run before resuming")
        async with self._transaction() as (manager, store):
            _require_run(store, run_id)
            if (await manager.get()).goal_id != goal_id:
                raise RuntimeError("Goal changed")
            store.db.execute("DELETE FROM pending WHERE session=?", (store.session_id,))
            return await manager.clear()

    async def _claim(self, goal_id):
        async with self._transaction() as (manager, store):
            goal = await manager.get()
            if goal_id is not None and (not goal or goal.goal_id != goal_id):
                return None
            if not goal or goal.status != GoalStatus.ACTIVE:
                return None
            pending = store.pending()
            if pending:
                return pending
            identity = dict(goal_id=goal.goal_id, revision=goal.revision)
            previous = goal.last_assessment
            check = GoalAssessment(GoalAssessmentStatus.CONTINUE, "Checking remaining budget",
                                   previous.remaining_work if previous else None,
                                   previous.next_instruction if previous else None)
            decision = _evaluate(goal, check)
            if decision.status == GoalAssessmentStatus.BLOCKED:
                await manager.apply_assessment(**identity, assessment=decision)
                return None
            text = goal.objective
            if previous and previous.next_instruction:
                text += "\n\nNext step: " + previous.next_instruction
            if not await manager.begin_attempt(**identity):
                raise RuntimeError("Goal generation changed")
            store.db.execute("INSERT INTO pending(session, key, input) VALUES (?, ?, ?)",
                             (store.session_id, uuid4().hex, text))
            return store.pending()

    async def dispatch(self, *, goal_id: str | None = None) -> dict | None:
        """Submit one goal attempt or observe the same run after interruption."""
        pending = await self._claim(goal_id)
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

    async def advance(self, verify, *, goal_id: str | None = None) -> dict | None:
        """Observe one round and commit its usage and verified assessment together."""
        run = await self.dispatch(goal_id=goal_id)
        if not run or run["state"] not in ("succeeded", "failed", "interrupted", "cancelled"):
            return run
        run_id = run["id"]
        totals = (await self.client.run_usage(run_id))["totals"]
        async with self._transaction() as (manager, store):
            _require_run(store, run_id)
            goal = await manager.get()
        if goal.token_budget and (totals["unknownCalls"] or totals["unreportedCalls"]
                                  or totals["calls"] != totals["measuredCalls"]):
            # Leave the binding intact. A retry must read the same receipts.
            async with self._transaction() as (manager, store):
                _require_run(store, run_id)
                await manager.apply_assessment(goal_id=goal.goal_id, revision=goal.revision,
                    assessment=GoalAssessment(GoalAssessmentStatus.BLOCKED,
                                              f"Missing token usage for run {run_id}"))
            return run
        if run["state"] == "succeeded":
            report = await verify(goal, dict(run))
            if (not isinstance(report, GoalAssessment) or not isinstance(report.status, GoalAssessmentStatus)
                    or not report.evidence.strip()
                    or (report.status == GoalAssessmentStatus.CONTINUE
                        and (not (report.remaining_work or "").strip() or not (report.next_instruction or "").strip()))):
                raise ValueError("Expected evidence and an actionable goal assessment")
        else:
            report = GoalAssessment(GoalAssessmentStatus.BLOCKED, f"Run {run_id} {run['state']}. Inspect its events.")
        async with self._transaction() as (manager, store):
            _require_run(store, run_id)
            current = await manager.get()
            identity = dict(goal_id=current.goal_id, revision=current.revision)
            await manager.accumulate_usage(**identity, input_tokens=totals["inputTokens"],
                                           output_tokens=totals["outputTokens"],
                                           cached_input_tokens=totals.get("cachedInputTokens") or 0)
            decision = store.check_loop(_evaluate(await manager.get(), report))
            if not await manager.apply_assessment(**identity, assessment=decision):
                raise RuntimeError("Goal generation changed")
            store.db.execute("DELETE FROM pending WHERE session=?", (store.session_id,))
        return run

    async def run_until_wait(self, verify, *, interval: float = 1.0) -> GoalRecord | None:
        """Drive verified rounds until stopped or waiting for an external result."""
        if not math.isfinite(interval) or interval <= 0:
            raise ValueError("Expected a positive finite polling interval")
        initial = await self.get()
        if not initial:
            return None
        while True:
            run = await self.advance(verify, goal_id=initial.goal_id)
            if not run or run["state"] not in ("queued", "running", "succeeded"):
                current = await self.get()
                return current if current and current.goal_id == initial.goal_id else None
            if run["state"] != "succeeded":
                await asyncio.sleep(interval)


def _require_run(store, run_id):
    pending = store.pending()
    if not pending or pending[2] != run_id:
        raise RuntimeError("Goal attempt changed")


def _evaluate(goal, assessment):
    evaluator = GoalEvaluator(GoalStopConfig(strategy=GoalStopStrategy.AGENT_REPORT))
    return evaluator.assess(goal, agent_report=assessment)
