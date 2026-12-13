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


class ProposalTests(unittest.IsolatedAsyncioTestCase):
    async def test_untrusted_fields_and_bindings(self):
        from unittest.mock import AsyncMock
        import json
        from hyperbot.plans import plan_request, read_proposal

        api = AsyncMock()
        item = dict(id="review", content="Check the result", depends_on=[])
        run = dict(id="run", botId="bot", state="succeeded", input=plan_request("Check"),
                   output=json.dumps([item]))
        api.get_run.return_value = run
        plan = await read_proposal(api, "bot", "run", "Check")
        self.assertEqual(plan.goal, "Check")
        self.assertEqual(plan.tasks[0].status, TodoStatus.PENDING)
        for key, value in dict(id="other", botId="other", input="changed", state="waiting_user").items():
            api.get_run.return_value = {**run, key: value}
            with self.assertRaises(ValueError):
                await read_proposal(api, "bot", "run", "Check")
        outputs = [[], [item, item], [item] * 33, [dict(item, depends_on=["review"])],
                   [dict(item, depends_on=["missing"])], [dict(item, content=3)]]
        for field in ("status", "result_summary", "tools", "meta_data", "selected_model_id"):
            outputs.append([{**item, field: "injected"}])
        for raw in [*map(json.dumps, outputs), '[{"id":"a","id":"b","content":"do","depends_on":[]}]']:
            api.get_run.return_value = dict(run, output=raw)
            with self.assertRaises(ValueError):
                await read_proposal(api, "bot", "run", "Check")
        api.create_run.assert_not_awaited()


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
