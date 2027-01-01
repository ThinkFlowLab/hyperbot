"""Check that balancing CI keeps the two independent suites mandatory and offline."""

from pathlib import Path
import runpy
import subprocess
import sys
from threading import Barrier
import unittest
from tempfile import TemporaryDirectory
from xml.etree import ElementTree as ET

import verify_private_shell
from unittest.mock import patch

import yaml


class WorkflowTests(unittest.TestCase):
    def test_manual_nightly_memory_is_opt_in_and_keeps_schedule(self):
        def workflow(name):
            return yaml.safe_load(Path(f".github/workflows/{name}.yml").read_text())
        integration, model = workflow("integration"), workflow("deepseek")
        for spec, event in [(integration, "workflow_dispatch"), (model, "workflow_call"), (model, "workflow_dispatch")]:
            option = spec[True][event]["inputs"]["nightly_memory"]
            self.assertEqual(option["type"], "boolean")
            self.assertIs(option["default"], False)
        self.assertIn("github.event_name == 'schedule' || inputs.nightly_memory == true",
                      integration["jobs"]["model"]["with"]["nightly_memory"])
        job = model["jobs"]["live-model"]
        self.assertIn("refs/heads/main", job["if"])
        steps = job["steps"]
        cache = next(s for s in steps if "history-prefix.test.mjs" in s.get("run", ""))
        self.assertIn("steps.build.outcome == 'success'", cache["if"])
        self.assertNotIn("schedule", cache["if"])
        self.assertEqual(sum("inputs.nightly_memory" in s.get("if", "") for s in steps), 5)
        for step in steps:
            if "inputs.nightly_memory" in step.get("if", ""):
                self.assertIn("(github.event_name == 'schedule' || inputs.nightly_memory) && !cancelled()", step["if"])

    def test_only_connector_receives_the_pinned_read_account(self):
        jobs = yaml.safe_load(Path(".github/workflows/integration.yml").read_text())["jobs"]
        key = "HYPERBOT_COMPOSIO_LIVE_ACCOUNT_ID"
        self.assertEqual([job for job, spec in jobs.items() if key in spec.get("secrets", {})], ["connector"])
        self.assertEqual(jobs["connector"]["secrets"][key], "${{ secrets." + key + " }}")
        self.assertIs(jobs["connector"]["with"]["resolve_pinned_github"], True)
        smoke = yaml.safe_load(Path(".github/workflows/composio.yml").read_text())
        self.assertIs(smoke[True]["workflow_call"]["inputs"]["resolve_pinned_github"]["default"], False)
        check = next(s for s in smoke["jobs"]["live-connector"]["steps"] if s.get("id") == "availability")
        self.assertIn("inputs.resolve_pinned_github", check["env"]["HYPERBOT_COMPOSIO_RESOLVE_PINNED"])
        self.assertIn("secrets." + key, check["env"][key])

    def test_queue_candidates_run_the_pull_request_checks(self):
        ci = yaml.safe_load(Path(".github/workflows/ci.yml").read_text())
        events = ci[True]  # PyYAML reads the unquoted "on" key as True.
        self.assertIn("pull_request", events)
        self.assertIn("merge_group", events)
        self.assertEqual(events["merge_group"]["types"], ["checks_requested"])
        self.assertEqual(ci["jobs"]["required-checks"]["name"], "Hyperbot required checks")

        reference = yaml.safe_load(Path(".github/workflows/reference-e2e.yml").read_text())
        for job in [ci["jobs"]["sandbox"], reference["jobs"]["reference"]]:
            for step in job["steps"]:
                condition = step.get("if", "")
                if "github.event_name == 'pull_request'" in condition:
                    self.assertIn("github.event_name == 'merge_group'", condition, step["name"])

    def test_fast_unit_and_python_evidence(self):
        jobs = yaml.safe_load(Path(".github/workflows/ci.yml").read_text())["jobs"]
        steps = jobs["redlines"]["steps"]
        units, = [step for step in steps if step.get("run") == "python tests/support/fast_units.py"]
        self.assertNotIn("if", units)
        self.assertNotIn("continue-on-error", units)
        boundary, = [step for step in jobs["sandbox"]["steps"]
                     if "python tests/support/run-python-tests.py" in step.get("run", "")]
        self.assertIn("--junit test-results/python.xml --ids test-results/python-ids.json", boundary["run"])
        for job, artifact, paths in [
            ("redlines", "fast-unit-results", ["test-results/fast-units.xml"]),
            ("sandbox", "python-boundary-results", ["test-results/python.xml", "test-results/python-ids.json"]),
        ]:
            upload, = [s for s in jobs[job]["steps"] if s.get("with", {}).get("name") == artifact]
            self.assertEqual(upload["with"]["path"].splitlines(), paths)
            self.assertEqual(upload["with"]["if-no-files-found"], "error")
            self.assertNotIn("continue-on-error", upload)

    def test_private_shell_requires_ten_named_passes(self):
        required = verify_private_shell.REQUIRED
        self.assertEqual(len(required), 10)
        with TemporaryDirectory() as tmp:
            report = Path(tmp) / "results.xml"
            suite = ET.Element("testsuite")
            for name, source in required.items():
                ET.SubElement(suite, "testcase", name=name, file="/work/" + source)
            ET.ElementTree(suite).write(report)
            verify_private_shell.verify(report)
            for problem in ("missing", "duplicate", "wrong-file", "skipped", "failure", "error"):
                cases = ET.parse(report).getroot()
                if problem == "missing":
                    cases.remove(cases[0])
                elif problem == "duplicate":
                    cases.append(cases[0])
                elif problem == "wrong-file":
                    cases[0].set("file", "other.test.mjs")
                else:
                    ET.SubElement(cases[0], problem)
                broken = Path(tmp) / "broken.xml"
                ET.ElementTree(cases).write(broken)
                with self.assertRaisesRegex(ValueError, "Expected one pass"):
                    verify_private_shell.verify(broken)

    def test_only_success_unblocks_the_next_level(self):
        jobs = yaml.safe_load(Path(".github/workflows/ci.yml").read_text())["jobs"]
        gate = jobs.pop("required-checks")
        self.assertCountEqual(gate["needs"], jobs)
        self.assertIn("always()", gate["if"])
        self.assertEqual(jobs["static"]["name"], "L0 · Static checks")
        self.assertEqual(jobs["redlines"]["name"], "L1 · Red-line cases and fast units")
        self.assertEqual(jobs["base"]["name"], "L2 · Headless base")
        self.assertEqual(jobs["redlines"]["needs"], "static")
        self.assertIn("python tests/support/redlines.py", [s.get("run") for s in jobs["redlines"]["steps"]])
        expected_full_if = "${{ success() && (github.event_name != 'pull_request' || contains(github.event.pull_request.labels.*.name, 'full-ci')) }}"
        for name, job in jobs.items():
            if name in ("static", "redlines"):
                self.assertNotIn("if", job)
            else:
                self.assertEqual(job["needs"], "redlines")
                self.assertEqual(job["if"], expected_full_if, name)
            self.assertNotIn("secrets", job)
            self.assertFalse(job.get("continue-on-error"))
        step, = gate["steps"]
        result_keys = ("STATIC", "REDLINES", "BASE", "DESKTOPS", "REFERENCE", "SANDBOX")
        # Full mode (merge_group, push, workflow_call, or PR with full-ci label): every L0-L3 job must succeed.
        for status in ("success", "failure", "skipped", "cancelled"):
            for key in result_keys:
                env = dict.fromkeys(result_keys, "success")
                env.update({"EVENT_NAME": "merge_group", "FULL_CI": "true", key: status, "GITHUB_STEP_SUMMARY": "/dev/null"})
                result = subprocess.run(["bash", "-ec", step["run"]], env=env)
                self.assertEqual(result.returncode == 0, status == "success", ("full", key, status))
        # Fast PR mode (pull_request without full-ci label): L0-L1 must succeed; L2-L3 may be skipped but never failed/cancelled.
        for status in ("success", "failure", "skipped", "cancelled"):
            for key in result_keys:
                env = {"EVENT_NAME": "pull_request", "FULL_CI": "false", "STATIC": "success", "REDLINES": "success",
                       "BASE": "skipped", "DESKTOPS": "skipped", "REFERENCE": "skipped", "SANDBOX": "skipped",
                       "GITHUB_STEP_SUMMARY": "/dev/null"}
                env[key] = status
                result = subprocess.run(["bash", "-ec", step["run"]], env=env)
                expected_ok = status == "success" if key in ("STATIC", "REDLINES") else status in ("success", "skipped")
                self.assertEqual(result.returncode == 0, expected_ok, ("fast-pr", key, status))


    def test_ci_preparation_retains_its_inputs_and_gates_each_job(self):
        for workflow, job in [("ci", "base"), ("ci", "sandbox"), ("desktops", "desktops"),
                              ("reference-e2e", "reference")]:
            steps = yaml.safe_load(Path(f".github/workflows/{workflow}.yml").read_text())["jobs"][job]["steps"]
            commands = [step.get("run", "") for step in steps]
            expected = "python tests/support/prepare-ci.py" + (" --office" if job == "desktops" else "")
            self.assertEqual(commands.count(expected), 1, job)
            index = commands.index(expected)
            self.assertLess(commands.index("pnpm install --frozen-lockfile"), index)
            self.assertNotIn("pnpm build", commands)
            self.assertNotIn("if", steps[index])
            self.assertFalse(steps[index].get("continue-on-error"))
            if job == "sandbox":
                self.assertEqual(steps[index]["id"], "build")

    def test_preparation_joins_both_commands_and_propagates_either_failure(self):
        prepare = runpy.run_path("tests/support/prepare-ci.py")["prepare"]
        for office in (False, True):
            pip = [sys.executable, "-m", "pip", "install", "-r", "packages/agent-core/worker/requirements.txt"]
            if office:
                pip.extend(["-r", "tests/support/nightly-office-requirements.txt"])
            for failing in (None, pip, ["pnpm", "build"]):
                ready = Barrier(2)
                finished = []

                def run(command):
                    ready.wait(timeout=5)
                    finished.append(command)
                    return subprocess.CompletedProcess(command, int(command == failing))

                with patch("subprocess.run", side_effect=run), patch("builtins.print"):
                    self.assertEqual(prepare(office), failing is None)
                self.assertCountEqual(finished, [pip, ["pnpm", "build"]])

    def test_performance_runs_once_before_docker_and_keeps_its_artifact(self):
        jobs = yaml.safe_load(Path(".github/workflows/ci.yml").read_text())["jobs"]
        steps = jobs["sandbox"]["steps"]
        perf, = [step for job in jobs.values() for step in job.get("steps", [])
                 if step.get("run") == "pnpm test:performance"]
        upload, = [step for step in steps if step.get("with", {}).get("name") == "headless-performance-baseline"]
        image, = [step for step in steps if step.get("id") == "image"]
        build, = [step for step in steps if step.get("id") == "build"]
        self.assertLess(steps.index(build), steps.index(perf))
        self.assertLess(steps.index(perf), steps.index(image))
        self.assertNotIn("if", perf)
        self.assertNotIn("continue-on-error", perf)
        self.assertEqual(perf["env"]["HYPERBOT_TEST_PYTHON"], "python")
        self.assertEqual(upload["with"]["path"], "test-results/performance/headless.json")
        self.assertEqual(upload["with"]["if-no-files-found"], "error")
        self.assertEqual(upload["if"], image["if"])
        self.assertGreater(steps.index(upload), steps.index(perf))
        self.assertEqual(image["if"], "${{ !cancelled() && steps.build.outcome == 'success' }}")
        docker = [step for step in steps if step.get("env", {}).get("HYPERBOT_TEST_REAL_SANDBOX") == "1"]
        self.assertEqual(len(docker), 2)
        for step in docker:
            self.assertEqual(step["if"], "${{ !cancelled() && steps.image.outcome == 'success' }}")
            self.assertNotIn("continue-on-error", step)

    def test_python_and_history_checks_run_once_outside_headless_coverage(self):
        jobs = yaml.safe_load(Path(".github/workflows/ci.yml").read_text())["jobs"]

        def owner(command):
            matches = [(key, step) for key, job in jobs.items() for step in job.get("steps", [])
                       if command in step.get("run", "")]
            self.assertEqual(len(matches), 1, command)
            key, step = matches[0]
            self.assertFalse(step.get("continue-on-error"))
            self.assertFalse(jobs[key].get("continue-on-error"))
            return key, step

        base, _ = owner("--experimental-test-coverage")
        checks, boundary = owner("tests/support/*.test.py")
        history, layout = owner("tests/live/history-prefix.test.mjs")
        self.assertNotEqual(base, checks)
        self.assertEqual(history, checks)
        gate = jobs["required-checks"]
        for job, other in [(base, checks), (checks, base)]:
            self.assertNotIn(other, jobs[job].get("needs", []))
            self.assertIn(job, gate["needs"])
            self.assertTrue(any(f"needs.{job}.result" in value
                                for step in gate["steps"] for value in step.get("env", {}).values()))
        for step in (boundary, layout):
            self.assertEqual(step.get("if"), "${{ !cancelled() && steps.build.outcome == 'success' }}")
        self.assertIn("pip install ./packages/python-sdk", boundary["run"])
        self.assertEqual(layout["env"]["HYPERBOT_LIVE_HISTORY_PREFIX"], "0")


if __name__ == "__main__":
    unittest.main()
