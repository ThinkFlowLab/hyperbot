import { readFile } from "node:fs/promises";
import { join } from "node:path";

const workspace = 'Use sandbox_bash with workspace=task on every call. On the first call of this turn set artifact_ids '
  + 'to the attached source.zip ID in an array '
  + 'and workspace_zip to 1. This opens a clean Git checkout at the current directory. Within this turn omit unchanged inputs '
  + 'to reuse edits. Check $HB_WORKSPACE and git status before setup. Each shell is new. Start commands at the project root '
  + 'with export PYTHONPATH="$PWD". Batch related checks.';

const data = (name, buffer) => ({ name, data: buffer.toString("base64") });

// Check only the public snapshot here. No hidden tests or scorer output can reach the Bot.
async function checkPatch(runner, source, flags, patch, signal) {
  if (!patch.length) return { status: "empty" };
  const code = [
    "set -eu", "unzip -qo inputs/src.zip || exit 40",
    "git apply --check --numstat -z " + flags + " inputs/fix.patch > /tmp/paths",
    "tr -cd '\\000' < /tmp/paths | wc -c",
  ].join("\n");
  const result = await runner.run({ language: "bash", code,
    inputs: [data("src.zip", source), data("fix.patch", patch)] }, signal);
  if (result.status !== "completed" || ![0, 1, 128].includes(result.exitCode)) return { status: "harness_error" };
  const gitExit = result.exitCode;
  if (gitExit !== 0) return { status: "apply_failed", gitExit };
  if (!/^\d+$/.test(result.stdout.trim())) return { status: "harness_error" };
  const files = Number(result.stdout.trim());
  return { status: files ? "clean" : "no_source_changes", gitExit, files };
}

export async function repositoryCases(runner, directory) {
  const load = name => readFile(join(directory, name));
  const records = JSON.parse(await load("repositories.json"));
  if (new Set(records.map(r => r.key)).size !== records.length) throw Error("Duplicate Verified instance");
  const grader = await readFile(new URL("./verified-tests.py", import.meta.url));
  return Promise.all(records.map(async ({ key, issue, difficulty }) => {
    const project = "django";
    const bytes = await load(key + ".zip");
    const tests = await load(key + ".tests");
    const expected = await load(key + ".expected");
    const flags = "--exclude='*/tests/*' --exclude='*/conftest.py' --include='" + project + "/*.py' --recount";
    async function judgePatch(patch, signal, control = false) {
      if (!patch.length && !control) return "invalid_patch";
      const code = [
        "set -eu", "unzip -qo inputs/src.zip", "git apply inputs/tests.diff",
        "if test -s inputs/fix.patch; then",
        "  git apply " + flags + " inputs/fix.patch || exit 42",
        "fi", "export PYTHONPATH=/work:/work/tests HOME=/tmp OPENBLAS_NUM_THREADS=1",
        "python inputs/grader.py > results.log 2>&1",
        "echo verified",
      ].join("\n");
      const result = await runner.run({ language: "bash", code, inputs: [
        data("src.zip", bytes), data("tests.diff", tests), data("fix.patch", patch),
        data("expected.json", expected), data("grader.py", grader),
      ] }, signal);
      if (result.exitCode === 42) return "invalid_patch";
      if (result.exitCode === 43) return "regression_failed";
      if (result.exitCode === 44) return "suite_failed";
      if (result.exitCode !== 0) return "harness_error";
      return result.status === "completed" && result.stdout.trim() === "verified" ? "pass" : "incomplete_suite";
    }
    const files = [{ name: "source.zip", bytes }];
    const repair = { files, name: "fix.patch", tool: "save_text_artifact", judgePatch,
      preflight: (patch, signal) => checkPatch(runner, bytes, flags, patch, signal),
      prompt: issue + "\n\nResolve this issue in the attached checkout. " + workspace
        + " Change only " + project + " Python sources, never tests. Preserve unrelated behavior. Verify the failing example and nearby tests. "
        + "Use report_progress to share meaningful milestones as you work. Check the root cause with a focused regression and review the diff for unrelated changes. Reserve five calls for verification and delivery. When ready, use sandbox_bash with intermediate_filename set to fix.patch. "
        + "Use git add -N for any new source files. Check git diff --check HEAD, then write the patch with\n"
        + 'git diff HEAD -- ' + project + '/ > "$HB_OUTPUT_DIR/fix.patch"\n'
        + "The patch must apply to a clean copy. "
        + "Call save_text_artifact once with name fix.patch, format text and source_artifact_id set to the returned private "
        + "artifact ID. Omit text. Do not retype the patch. Wait for approval." };
    return { id: key, category: difficulty, turns: [repair] };
  }));
}
