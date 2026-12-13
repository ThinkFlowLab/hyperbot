"""Select work from native Agent Core plans with required dependencies."""

from graphlib import CycleError, TopologicalSorter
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
