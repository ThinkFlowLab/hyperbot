import io
import json
import os
import runpy
import subprocess
import sys
import time
from types import SimpleNamespace
from unittest.mock import patch
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest

from schedule import BANKS, merge, plan


class SimulatorTest(unittest.TestCase):
    def load(self, adapter):
        with patch.dict(os.environ, OFFICIAL_ROOT="."), patch.object(sys, "stdin", io.StringIO()):
            return runpy.run_path(str(Path(__file__).with_name(adapter + ".py")))

    def test_terminal_drains_both_streams_and_preserves_exit(self):
        term = self.load("terminal")
        with TemporaryDirectory() as cwd:
            for n, redirect, code in [(9800, "", 0), (250000, "", 0), (250000, ">&2", 7)]:
                cmd = f"head -c {n} /dev/zero {redirect} && touch done && exit {code}"
                proc = subprocess.run(["bash", "-c", term["COMMAND"], "task", cmd], cwd=cwd,
                                      capture_output=True, timeout=5)
                Path(cwd, "done").unlink()
                self.assertEqual(proc.returncode, code)
                self.assertLessEqual(len(proc.stdout), 9801)
                self.assertEqual("truncated" in term["output"](proc), n > 9800)

    def test_terminal_starts_a_reaper_for_orphaned_command_children(self):
        with TemporaryDirectory() as root:
            task = "cancel-async-tasks"
            folder = Path(root) / "terminal-bench-2" / task
            folder.mkdir(parents=True)
            (folder / "instruction.md").write_text("Task")
            with patch.dict(os.environ, OFFICIAL_ROOT=root), patch("subprocess.run") as run, \
                    patch.object(sys, "stdin", io.StringIO(json.dumps({"start": task}))), \
                    patch.object(sys, "stdout", io.StringIO()):
                runpy.run_path(str(Path(__file__).with_name("terminal.py")))
            command = run.call_args_list[0].args[0]
            self.assertEqual(command[:2], ["docker", "run"])
            self.assertIn("--init", command[:command.index("hb-terminal:py312")])

    def test_terminal_deadline_stops_a_child_that_ignores_term(self):
        term = self.load("terminal")
        with TemporaryDirectory() as cwd:
            command = """bash -c 'trap "" TERM; touch started; sleep 2; touch late' & wait"""
            proc = subprocess.run(term["command_args"](command, seconds=1), cwd=cwd,
                                  start_new_session=True, capture_output=True, timeout=6)
            self.assertTrue(Path(cwd, "started").exists())
            self.assertNotEqual(proc.returncode, 0)
            time.sleep(1.5)
            self.assertFalse(Path(cwd, "late").exists())

    def test_appworld_exposes_api_time_and_answer_contract_without_rewriting_the_task(self):
        class LocalWorld:
            def __init__(self, task_id):
                self.task = SimpleNamespace(instruction="How many items arrived today?")

        with patch("os.execvp"), patch.dict(sys.modules, appworld=SimpleNamespace(AppWorld=LocalWorld)):
            wrapper = self.load("appworld")["wrapper"]
            with patch.object(sys, "stdin", io.StringIO('{"start":"test"}')), patch.object(sys, "stdout", io.StringIO()) as out:
                exec(wrapper, {})
                result = json.loads(out.getvalue())
        self.assertEqual(result["prompt"], "How many items arrived today?")
        self.assertIn("datetime.datetime.now()", result["help"])
        self.assertIn("pass its access_token explicitly", result["help"])
        self.assertIn("Do not print passwords or tokens", result["help"])
        self.assertIn("Python number", result["help"])

    def test_appworld_uses_cell_status_instead_of_printed_text(self):
        class LocalWorld:
            done = False

            def task_completed(self):
                return self.done

            def execute(self, code):
                if code != "syntax":
                    self._shell_run_cell(code)
                return "Execution failed. Traceback:"

            def _shell_run_cell(self, code):
                return None if code == "timeout" else SimpleNamespace(success=code == "print")

        with patch("os.execvp"), patch.dict(sys.modules, appworld=SimpleNamespace(AppWorld=LocalWorld)):
            wrapper = self.load("appworld")["wrapper"]
            scope = {}
            with patch.object(sys, "stdin", io.StringIO()):
                exec(wrapper, scope)
            world = scope["ReportingWorld"]()
            for code in ["syntax", "timeout", "error"]:
                self.assertEqual(world.step("print"), "Execution failed. Traceback:")
                self.assertEqual(json.loads(world.step(code))["status"], "error")
            world.done = True
            self.assertEqual(json.loads(world.step("print"))["status"], "denied")


class ScheduleTest(unittest.TestCase):
    def test_weekly_and_rotation(self):
        for full in [True, False]:
            spec = plan(full, 17)
            with TemporaryDirectory() as temp:
                root = Path(temp)
                self.assertEqual(merge(spec, root), 1)
                for job in spec["include"]:
                    ids = job["indices"]
                    self.assertLessEqual(len(ids), BANKS[job["track"]][2])
                    path = root / f"{job['track']}-{job['offset']}.json"
                    path.write_text(json.dumps(dict(version=1, track=job["track"], pool=job["pool"],
                        selected=len(ids), model="deepseek-flash", cases=[dict(index=i) for i in ids])))
                self.assertEqual(merge(spec, root), 0)
                for track, (size, count, _, fixed) in BANKS.items():
                    result = json.loads((root / f"{track}-results.json").read_text())
                    got = {row["index"] for row in result["cases"]}
                    self.assertTrue(set(range(fixed)) <= got)
                    self.assertEqual(len(got), size if full else count)
                doc = json.loads(path.read_text())
                doc["cases"][-1] = doc["cases"][0]
                path.write_text(json.dumps(doc))
                with self.assertRaises((KeyError, ValueError)):
                    merge(spec, root)

    def test_all_rotating_questions_appear(self):
        for track, (size, count, _, fixed) in BANKS.items():
            width = count - fixed
            covered = set()
            for day in range((size - fixed + width - 1) // width):
                jobs = [j for j in plan(False, day)["include"] if j["track"] == track]
                ids = [i for j in jobs for i in j["indices"]]
                self.assertEqual(len(set(ids)), count)
                self.assertEqual(ids[:fixed], list(range(fixed)))
                self.assertEqual(ids[fixed:], [fixed + i % (size - fixed)
                                               for i in range(day * width, (day + 1) * width)])
                covered.update(ids)
            self.assertEqual(covered, set(range(size)))

    def test_portable_bank_sizes_match_the_actual_adapters(self):
        import subprocess
        import sys

        for track in ("terminal", "atlas"):
            script = Path(__file__).with_name(track + ".py")
            ids = json.loads(subprocess.check_output([sys.executable, "-P", script, "list"],
                                                     env={"OFFICIAL_ROOT": "."}))
            self.assertEqual(len(ids), len(set(ids)))
            self.assertEqual(len(ids), BANKS[track][0])
        for size, nightly, _, _ in BANKS.values():
            self.assertGreaterEqual(nightly, 20)
            self.assertLessEqual(nightly, size)

    def test_expanded_panel(self):
        for full, total in [(False, 303), (True, 2267)]:
            jobs = plan(full, 0)["include"]
            self.assertEqual(sum(j["count"] for j in jobs), total)
            self.assertEqual(len({(j["track"], j["offset"]) for j in jobs}), len(jobs))


if __name__ == "__main__":
    unittest.main()
