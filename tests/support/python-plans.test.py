"""Exercise the installed client against the pinned native plan implementation."""

import unittest

from hyperbot.plans import select_tasks
from openjiuwen.harness.schema.task import TaskPlan, TodoItem, TodoStatus


def report():
    return TaskPlan(goal="Publish a verified report", tasks=[
        TodoItem(id="publish", depends_on=["combine"]),
        TodoItem(id="combine", depends_on=["draft", "review"]),
        TodoItem(id="review"),
        TodoItem(id="draft"),
    ])


class SelectionTests(unittest.TestCase):
    def test_restore_and_replan(self):
        plan = report()
        original = plan.model_dump_json()
        selection = select_tasks(plan)
        self.assertEqual([item.id for item in selection.ready], ["review", "draft"])
        self.assertTrue(all(item.status == TodoStatus.PENDING for item in selection.ready))
        selection.ready[0].content = "local change"
        self.assertEqual(plan.model_dump_json(), original)
        plan.mark_in_progress("review")
        self.assertEqual([item.id for item in select_tasks(plan).ready], ["draft"])
        plan.mark_completed("review", "Approved")
        plan.mark_completed("draft", "Written")
        restored = TaskPlan.model_validate_json(plan.model_dump_json())
        self.assertEqual(restored.get_task("review").result_summary, "Approved")
        self.assertEqual(select_tasks(restored).ready[0].id, "combine")
        restored.add_task(TodoItem(id="check"))
        restored.get_task("combine").depends_on.append("check")
        self.assertEqual([item.id for item in select_tasks(restored).ready], ["check"])

    def test_cancelled_inputs_do_not_release_downstream_work(self):
        plan = report()
        plan.mark_cancelled("review", "Review unavailable")
        selected = select_tasks(plan)
        self.assertEqual([item.id for item in selected.ready], ["draft"])
        self.assertEqual(selected.blocked, {"combine": ("review",), "publish": ("review",)})
        plan.mark_completed("draft", "Written")
        self.assertEqual(plan.get_next_task().id, "combine")
        self.assertFalse(select_tasks(plan).ready)

    def test_invalid_plans(self):
        for item in [TodoItem(id=" "), TodoItem(id="draft"), TodoItem(id="new", depends_on=["missing"]),
                     TodoItem(id="cycle", depends_on=["cycle"])]:
            with self.subTest(item.id), self.assertRaises(ValueError):
                plan = report()
                plan.add_task(item)
                select_tasks(plan)
        plan = report()
        plan.mark_completed("publish")
        with self.assertRaisesRegex(ValueError, "Unfinished prerequisite"):
            select_tasks(plan)


if __name__ == "__main__":
    unittest.main()
