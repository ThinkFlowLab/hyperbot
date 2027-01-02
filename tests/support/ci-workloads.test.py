"""Check that balancing CI keeps the two independent suites mandatory and offline."""

import os
from pathlib import Path
import runpy
import subprocess
import sys
from tempfile import TemporaryDirectory
from threading import Barrier
import unittest
from unittest.mock import patch
from xml.etree import ElementTree as ET

import yaml

import chat_shards
import l2_shards
import verify_l2_skips
import verify_private_shell


class WorkflowTests(unittest.TestCase):
    def test_research_budget_study_is_separate_from_nightly(self):
        spec = yaml.safe_load(Path(".github/workflows/research-budget.yml").read_text())
        self.assertEqual(spec[True], "workflow_dispatch")
        job = spec["jobs"]["compare"]
        self.assertEqual(job["if"], "github.ref == 'refs/heads/main'")
        self.assertEqual(job["strategy"]["matrix"]["arm"], ["control", "expanded"])
        self.assertEqual(job["env"]["RESEARCH_BUDGET_ARM"], "${{ matrix.arm }}")
        self.assertEqual(job["env"]["COUNT"], job["env"]["POOL"])
        self.assertEqual(job["env"]["TRACK"], "assistantbench")
        upload = job["steps"][-1]["with"]
        self.assertEqual(upload["name"], "research-${{ matrix.arm }}-${{ github.run_attempt }}")
        self.assertEqual(upload["path"], "${{ env.REPORT }}")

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

    def test_l2_skips_require_one_matching_l3_pass(self):
        with TemporaryDirectory() as tmp:
            base, sandbox, sdk = (Path(tmp) / name for name in ("base", "sandbox", "sdk"))
            case = '<testcase file="tests/st/a.test.mjs" name="approval">{}</testcase>'
            passed = case.format("")
            skipped = case.format("<skipped/>")
            base.write_text(f"<testsuites>{skipped}</testsuites>")
            sdk.write_text(f"<testsuites>{passed}</testsuites>")
            sandbox.write_text("<testsuites/>")
            verify_l2_skips.verify(base, [sandbox, sdk])
            for invalid in ("", passed * 2, skipped, case.format("<failure/>"),
                            passed.replace("a.test", "b.test"), passed.replace("approval", "delivery")):
                sdk.write_text(f"<testsuites>{invalid}</testsuites>")
                with self.assertRaisesRegex(ValueError, "unique L3 pass"):
                    verify_l2_skips.verify(base, [sandbox, sdk])

    def test_every_l2_file_is_selected_once_and_release_checks_run_once(self):
        jobs = yaml.safe_load(Path(".github/workflows/ci.yml").read_text())["jobs"]
        matrix = jobs["base"]["strategy"]
        self.assertFalse(matrix["fail-fast"])
        self.assertEqual(tuple(matrix["matrix"]["shard"]), l2_shards.SHARDS)
        steps = jobs["base"]["steps"]
        for suite in ("minimal-install.test.mjs", "package-bundle.test.mjs"):
            step, = [s for s in steps if suite in s.get("run", "")]
            self.assertEqual(step["if"], "matrix.shard == 1")
        setup, = [s for s in steps if "pnpm setup:local-python" in s.get("run", "")]
        deploy, = [s for s in steps if "--no-optional deploy" in s.get("run", "")]
        # Running a pnpm script after the minimal deploy can prune the workspace.
        self.assertLess(steps.index(setup), steps.index(deploy))
        self.assertTrue(any("verify_private_shell.py" in s.get("run", "") for s in jobs["base-report"]["steps"]))
        files = subprocess.check_output(["node", "tests/support/run-node-tests.mjs", "--list", "base"],
                                        text=True).splitlines()
        assigned = l2_shards.partition(files)
        self.assertCountEqual([path for shard in assigned.values() for path in shard], files)
        self.assertTrue(all(assigned.values()))
        for invalid in ([], files[:2], files + files[:1]):
            with self.assertRaises(ValueError):
                l2_shards.partition(invalid)

    def test_v8_merges_complementary_paths_before_assigning_lcov_branch_ids(self):
        helper = Path("tests/support/l2-coverage.mjs").resolve()
        with TemporaryDirectory() as tmp:
            root = Path(tmp)
            module = root / "packages/example/dist/choose.js"
            module.parent.mkdir(parents=True)
            module.write_text("exports.choose = (flag) => flag ? 1 : 0;")
            flags = ["--test", "--experimental-test-coverage", "--test-coverage-include=packages/**/dist/**/*.js",
                     "--test-reporter=lcov"]

            def run(*args, **kwargs):
                return subprocess.check_output(["node", *args], cwd=root, text=True, **kwargs)

            files = []
            for index, value in enumerate(("true", "false")):
                script = root / f"case-{index}.cjs"
                script.write_text(f"require('./packages/example/dist/choose.js').choose({value});")
                files.append(script)
                raw = root / f"raw-{index}"
                run("--test", script, env={**os.environ, "NODE_V8_COVERAGE": str(raw)})
                run(helper, "collect", raw)
                part = root / "parts" / f"l2-part-{index + 1}"
                part.mkdir(parents=True)
                (root / "ranges").rename(part / "ranges")
            merged = run(*flags, helper)
            self.assertIn("SF:packages/example/dist/choose.js", merged)
            self.assertEqual(merged, run(*flags, *files))

    def test_shard_report_rejects_missing_duplicate_or_misplaced_evidence(self):
        files = [f"tests/st/example-{i}.test.mjs" for i in range(7)]
        with TemporaryDirectory() as tmp:
            out = Path(tmp)
            parts = out / "parts"
            for i, paths in l2_shards.partition(files).items():
                directory = parts / f"l2-part-{i}"
                directory.mkdir(parents=True)
                (directory / "selected.txt").write_text("\n".join(paths))
                (directory / "output.txt").write_text(f"part {i}\n")
                suite = ET.Element("testsuites")
                for path in paths:
                    ET.SubElement(suite, "testcase", name="case", file=str(Path.cwd() / path))
                ET.ElementTree(suite).write(directory / "cases.part")
            for name in ("package", "minimal"):
                (parts / "l2-part-1" / f"{name}.part").write_text("<testsuites/>")
            l2_shards.combine(files, parts, out)
            self.assertEqual(len(list(ET.parse(out / "base-results.xml").iter("testcase"))), len(files))
            self.assertEqual((out / "unit-sdk-coverage.txt").read_text(), "part 1\npart 2\npart 3\n")
            path = parts / "l2-part-1" / "cases.part"
            original = path.read_bytes()
            for problem in ("missing", "duplicate", "wrong"):
                suite = ET.fromstring(original)
                if problem == "missing":
                    suite.remove(suite[0])
                elif problem == "duplicate":
                    suite.append(suite[0])
                else:
                    suite[0].set("file", str(Path.cwd() / files[1]))
                ET.ElementTree(suite).write(path)
                with self.assertRaises(ValueError):
                    l2_shards.combine(files, parts, out)
            path.write_bytes(original)
            (parts / "l2-part-1/selected.txt").write_text("wrong")
            with self.assertRaisesRegex(ValueError, "wrong files"):
                l2_shards.combine(files, parts, out)
            (parts / "l2-part-2").rename(out / "missing")
            with self.assertRaisesRegex(ValueError, "Missing"):
                l2_shards.combine(files, parts, out)

    def test_only_success_unblocks_the_next_level(self):
        jobs = yaml.safe_load(Path(".github/workflows/ci.yml").read_text())["jobs"]
        gate = jobs.pop("required-checks")
        self.assertCountEqual(gate["needs"], jobs)
        self.assertIn("always()", gate["if"])
        self.assertEqual(jobs["static"]["name"], "L0 · Static checks")
        self.assertEqual(jobs["redlines"]["name"], "L1 · Red-line cases and fast units")
        self.assertEqual(jobs["base-report"]["name"], "L2 · Headless base")
        self.assertEqual(jobs["base-report"]["needs"], "base")
        self.assertEqual(jobs["base-report"]["if"], "${{ !cancelled() && needs.base.result != 'skipped' }}")
        self.assertEqual(jobs["redlines"]["needs"], "static")
        self.assertIn("python tests/support/redlines.py", [s.get("run") for s in jobs["redlines"]["steps"]])
        expected_full_if = "${{ success() && (github.event_name != 'pull_request' || contains(github.event.pull_request.labels.*.name, 'full-ci')) }}"
        for name, job in jobs.items():
            if name in ("static", "redlines"):
                self.assertNotIn("if", job)
            elif name != "base-report":
                self.assertEqual(job["needs"], "redlines")
                self.assertEqual(job["if"], expected_full_if, name)
            self.assertNotIn("secrets", job)
            self.assertFalse(job.get("continue-on-error"))
        step, *evidence = gate["steps"]
        self.assertIn("verify_l2_skips.py", evidence[-1]["run"])
        report = jobs["base-report"]
        upload, = [s for s in report["steps"] if s.get("id") == "report"]
        self.assertTrue(upload["with"]["overwrite"])
        self.assertEqual(report["outputs"]["report-id"], "${{ steps.report.outputs.artifact-id }}")
        download, = [s["with"] for s in evidence if s.get("with", {}).get("path") == "evidence/base-test-results"]
        self.assertEqual(download["artifact-ids"], "${{ needs.base-report.outputs.report-id }}")
        self.assertTrue(download["merge-multiple"])
        for check in evidence:
            self.assertEqual(check["if"], "needs.base-report.result == 'success'")
            self.assertFalse(check.get("continue-on-error"))
        env = dict.fromkeys(("STATIC", "REDLINES", "BASE", "REPORT", "DESKTOPS", "REFERENCE", "SANDBOX"), "success")
        env.update(FULL_CI="true", GITHUB_STEP_SUMMARY="/dev/null", REPORT_ID="")
        self.assertNotEqual(subprocess.run(["bash", "-ec", step["run"]], env=env).returncode, 0)
        result_keys = ("STATIC", "REDLINES", "BASE", "REPORT", "DESKTOPS", "REFERENCE", "SANDBOX")
        # Full mode (merge_group, push, workflow_call, or PR with full-ci label): every L0-L3 job must succeed.
        for status in ("success", "failure", "skipped", "cancelled"):
            for key in result_keys:
                env = dict.fromkeys(result_keys, "success")
                env.update({"EVENT_NAME": "merge_group", "FULL_CI": "true", "REPORT_ID": "42", key: status, "GITHUB_STEP_SUMMARY": "/dev/null"})
                result = subprocess.run(["bash", "-ec", step["run"]], env=env)
                self.assertEqual(result.returncode == 0, status == "success", ("full", key, status))
        # Fast PR mode (pull_request without full-ci label): L0-L1 must succeed; L2-L3 may be skipped but never failed/cancelled.
        for status in ("success", "failure", "skipped", "cancelled"):
            for key in result_keys:
                env = {"EVENT_NAME": "pull_request", "FULL_CI": "false", "REPORT_ID": "42", "STATIC": "success", "REDLINES": "success",
                       "BASE": "skipped", "REPORT": "skipped", "DESKTOPS": "skipped", "REFERENCE": "skipped", "SANDBOX": "skipped",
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
            expected = "python tests/support/prepare-ci.py" + (" --office --desktop-image" if job == "desktops" else "")
            self.assertEqual(commands.count(expected), 1, job)
            index = commands.index(expected)
            self.assertLess(commands.index("pnpm install --frozen-lockfile"), index)
            self.assertNotIn("pnpm build", commands)
            self.assertNotIn("if", steps[index])
            self.assertFalse(steps[index].get("continue-on-error"))
            if job == "sandbox":
                self.assertEqual(steps[index]["id"], "build")

    def test_preparation_joins_every_command_and_propagates_each_failure(self):
        prepare = runpy.run_path("tests/support/prepare-ci.py")["prepare"]
        for office, desktop_image in ((False, False), (True, False), (True, True)):
            pip = [sys.executable, "-m", "pip", "install", "-r", "packages/agent-core/worker/requirements.txt"]
            if office:
                pip.extend(["-r", "tests/support/nightly-office-requirements.txt"])
            expected = [pip, ["pnpm", "build"]]
            if desktop_image:
                expected.append(["docker", "build", "-t", "hyperbot-desktop:test", "apps/computer-image"])
            for failing in (None, *expected):
                ready = Barrier(len(expected))
                finished = []

                def run(command):
                    ready.wait(timeout=5)
                    finished.append(command)
                    return subprocess.CompletedProcess(command, int(command == failing))

                with patch("subprocess.run", side_effect=run), patch("builtins.print"):
                    self.assertEqual(prepare(office, desktop_image), failing is None)
                self.assertCountEqual(finished, expected)

    def test_desktop_suites_run_on_independent_docker_hosts(self):
        jobs = yaml.safe_load(Path(".github/workflows/desktops.yml").read_text())["jobs"]
        job = jobs["desktops"]
        self.assertEqual(job["strategy"]["matrix"]["suite"], ["system", "advanced"])
        self.assertFalse(job["strategy"]["fail-fast"])
        for file, suite, count in [("tests/live/desktops.test.mjs", "system", 2),
                                   ("tests/live/advanced-desktops.test.mjs", "advanced", 1)]:
            matches = [step for step in job["steps"] if file in step.get("run", "")]
            self.assertEqual(len(matches), count)
            for step in matches:
                self.assertIn(f"matrix.suite == '{suite}'", step["if"])
                self.assertFalse(step.get("continue-on-error"))
        availability, = [s for s in job["steps"] if s.get("id") == "availability"]
        self.assertIn("matrix.suite == 'system'", availability["if"])
        self.assertIn("inputs.run_gaia100", availability["if"])
        report = jobs["report"]
        self.assertEqual(report["needs"], "desktops")
        self.assertEqual({s["with"]["name"] for s in report["steps"]
                          if s.get("uses", "").startswith("actions/download-artifact@")},
                         {"desktop-st-results", "desktop-e2e-results", "advanced-desktop-e2e-results",
                          "desktop-run-files"})
        self.assertIn("needs.desktops.result", report["steps"][-1]["env"]["SUITES"])

    def test_chat_files_and_task_evidence_survive_sharding(self):
        jobs = yaml.safe_load(Path(".github/workflows/reference-e2e.yml").read_text())["jobs"]
        strategy = jobs["reference"]["strategy"]
        self.assertFalse(strategy["fail-fast"])
        self.assertEqual(tuple(strategy["matrix"]["shard"]), chat_shards.SHARDS)
        self.assertEqual(jobs["report"]["needs"], "reference")
        self.assertIn("needs.reference.result", jobs["report"]["steps"][-1]["env"]["SHARDS"])
        files = [path.as_posix() for path in Path("apps/chat/test").glob("*.test.mjs")]
        groups = chat_shards.partition(files)
        self.assertCountEqual(groups[1] + groups[2], files)
        self.assertIn("apps/chat/test/chat.test.mjs", groups[1])
        self.assertIn("apps/chat/test/gaia.test.mjs", groups[2])
        with TemporaryDirectory() as tmp:
            out = Path(tmp)
            parts = out / "parts"
            for i, selected in groups.items():
                part = parts / f"chat-part-{i}"
                part.mkdir(parents=True)
                suite = ET.Element("testsuites")
                for path in selected:
                    ET.SubElement(suite, "testcase", name="case", file=str(Path.cwd() / path))
                ET.ElementTree(suite).write(part / "chat.part")
                (part / "duration.part").write_text(str(10 * i))
            (parts / "chat-part-2/task.part").write_text("<testsuites/>")
            (parts / "chat-part-2/task-time.part").write_text("{}")
            chat_shards.combine(files, parts, out)
            self.assertEqual((out / "chat-e2e-timing.json").read_text().strip(), '{"duration_ms": 20}')
            self.assertEqual(len(list(ET.parse(out / "chat-results.xml").iter("testcase"))), len(files))
            self.assertTrue((out / "task-results.xml").is_file())
            report = parts / "chat-part-1/chat.part"
            original = report.read_bytes()
            for issue in ("skip", "missing", "duplicate", "wrong"):
                suite = ET.fromstring(original)
                if issue == "skip":
                    ET.SubElement(suite[0], "skipped")
                elif issue == "missing":
                    suite.remove(suite[0])
                elif issue == "duplicate":
                    suite.append(suite[0])
                else:
                    suite[0].set("file", str(Path.cwd() / groups[2][0]))
                ET.ElementTree(suite).write(report)
                with self.assertRaises(ValueError):
                    chat_shards.combine(files, parts, out)
            (parts / "chat-part-1").rename(out / "missing")
            with self.assertRaisesRegex(ValueError, "Missing"):
                chat_shards.combine(files, parts, out)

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

        base, _ = owner("NODE_V8_COVERAGE=")
        report, _ = owner("--experimental-test-coverage")
        self.assertEqual(report, "base-report")
        self.assertEqual(jobs[report]["needs"], base)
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
