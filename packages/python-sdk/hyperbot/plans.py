"""Select work from native Agent Core plans with required dependencies."""

from graphlib import CycleError, TopologicalSorter
import json
from typing import NamedTuple

from openjiuwen.harness.schema.task import TaskPlan, TodoItem, TodoStatus


class TaskSelection(NamedTuple):
    ready: tuple[TodoItem, ...]
    blocked: dict[str, tuple[str, ...]]


def select_tasks(plan: TaskPlan) -> TaskSelection:
    """Return independent work and cancelled prerequisites without modifying the plan."""
    tasks = {}
    for task in plan.tasks:
        if not task.id.strip() or task.id in tasks:
            raise ValueError(f"Empty or duplicate task ID: {task.id!r}")
        tasks[task.id] = task
    graph = TopologicalSorter()
    for task in tasks.values():
        for dependency in task.depends_on:
            if dependency not in tasks:
                raise ValueError(f"Unknown prerequisite {dependency!r} for {task.id!r}")
            if (task.status in (TodoStatus.COMPLETED, TodoStatus.IN_PROGRESS)
                    and tasks[dependency].status != TodoStatus.COMPLETED):
                raise ValueError(f"Unfinished prerequisite {dependency!r} for {task.id!r}")
        graph.add(task.id, *task.depends_on)
    try:
        order = tuple(graph.static_order())
    except CycleError as error:
        raise ValueError(f"Cyclic prerequisites: {error.args[1]}") from error

    # Native selection treats cancellations as satisfied. Trace their causes
    # so callers can replan without losing unrelated, independently ready work.
    blocked = {}
    for key in order:
        task = tasks[key]
        if task.status != TodoStatus.PENDING:
            continue
        causes = {}
        for dependency in task.depends_on:
            if tasks[dependency].status == TodoStatus.CANCELLED:
                causes[dependency] = None
            for cause in blocked.get(dependency, ()):
                causes[cause] = None
        if causes:
            blocked[key] = tuple(causes)

    probe = plan.model_copy(deep=True)
    ready = []
    while item := probe.get_next_task():
        if item.id not in blocked:
            ready.append(item.model_copy(deep=True))
        probe.mark_in_progress(item.id)
    return TaskSelection(tuple(ready), blocked)


def plan_request(objective: str) -> str:
    """Build the planning input for an application-selected Bot."""
    if not objective.strip():
        raise ValueError("Expected a nonempty objective")
    return (
        "Propose a plan only. Do not take actions or invoke tools. "
        "Separate independent work and include a final check of the deliverable. "
        "Return only a JSON array of 1 to 32 steps. Each step must contain exactly "
        "id (unique string), content (instruction string), and depends_on (array of prerequisite IDs). "
        "Use an empty array for independent steps. Objective follows as a JSON string.\n"
        + json.dumps(objective, ensure_ascii=False)
    )


def _unique_fields(pairs):
    fields = dict(pairs)
    if len(fields) != len(pairs):
        raise ValueError("Duplicate planning field")
    return fields


async def read_proposal(client, bot_id: str, run_id: str, objective: str) -> TaskPlan:
    """Validate a saved planning reply without accepting or executing it."""
    run = await client.get_run(run_id)
    if (run.get("botId") != bot_id or run.get("id") != run_id or run.get("state") != "succeeded"
            or run.get("input") != plan_request(objective)):
        raise ValueError("Expected a matching successful planning run")
    output = run.get("output")
    if not isinstance(output, str) or len(output) > 65536:
        raise ValueError("Invalid planning reply")
    steps = json.loads(output, object_pairs_hook=_unique_fields)
    if not isinstance(steps, list) or not 1 <= len(steps) <= 32:
        raise ValueError("Expected 1 to 32 steps")
    plan = TaskPlan(goal=objective)
    for step in steps:
        if not isinstance(step, dict) or set(step) != {"id", "content", "depends_on"}:
            raise ValueError("Unexpected planning fields")
        item = TodoItem.model_validate(step, strict=True)
        if not item.content.strip() or len(item.content) > 4000 or len(item.id) > 128:
            raise ValueError("Invalid planning instruction or ID")
        plan.add_task(item)
    select_tasks(plan)
    return plan
