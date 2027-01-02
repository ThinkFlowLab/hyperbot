import { readFile } from "node:fs/promises";
import { join } from "node:path";

const continuous = "sympy/stats/tests/test_continuous_rv.py";
// These four tests use SymPy's 2017 XFAIL decorator, which modern pytest reports as a failure.
const expectedFailures = ["test_conditional_1d", "test_triangular", "test_uniformsum", "test_unevaluated"]
  .map(name => " --deselect=" + continuous + "::" + name).join("");
const suites = {
  "sphinx-7590": ["tests/test_domain_cpp.py", 25, "test_expressions"],
  "sympy-13878": [continuous + expectedFailures, 59, "test_arcsin"],
  "xarray-6992": ["xarray/tests/test_dataset.py xarray/tests/test_dataarray.py xarray/tests/test_groupby.py "
    + "-k 'reset_index or set_index or groupby_drops_nans or reorder_levels or swap_dims or unstack'", 32, "test_reset_index"],
  "django-13344": ["deprecation.test_middleware_mixin cache.tests.CacheMiddlewareTest", 13, "test_coroutine"],
  "django-13449": ["expressions_window", 50, "test_lag_decimalfield"],
  "django-14631": ["forms_tests.tests.test_forms", 120, "test_datetime_clean_disabled_callable_initial"],
  "django-15629": ["migrations.test_operations", 123, "test_alter_field_pk_fk_db_collation"],
  "django-16560": ["constraints", 78, "test_custom_violation_code_message"],
};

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
  if (new Set(records.map(r => r.key)).size !== 8 || records.length !== 8) throw new Error("Missing repository case");
  return Promise.all(records.map(async ({ key, issue, difficulty }) => {
    if (!Object.hasOwn(suites, key)) throw new Error("Unknown repository case");
    const [suite, count, regression] = suites[key];
    const project = key.split("-")[0];
    const bytes = await load(key + ".zip");
    const tests = await load(key + ".tests");
    const django = project === "django";
    const command = django ? "python tests/runtests.py --parallel 1 -v 1 " + suite
      : "python -m pytest -q -p no:cacheprovider --disable-warnings --tb=no " + suite;
    const flags = "--exclude='*/tests/*' --exclude='*/conftest.py' --include='" + project + "/*.py' --recount";
    async function judgePatch(patch, signal, control = false) {
      // The unpatched Arcsin CDF can spend the entire sandbox budget integrating.
      // Laplace exercises the same upstream CDF patch and fails by assertion.
      // Every submitted and reference patch still runs the complete suite.
      const probe = control && !patch.length && project === "sympy";
      const expected = probe ? "test_laplace" : regression;
      if (!patch.length && !control) return "invalid_patch";
      const code = [
        "set -eu", "unzip -qo inputs/src.zip", "git apply inputs/tests.diff",
        "if test -s inputs/fix.patch; then",
        "  git apply " + flags + " inputs/fix.patch || exit 42",
        "fi", "export PYTHONPATH=/work HOME=/tmp OPENBLAS_NUM_THREADS=1",
        (probe ? command + " -k " + expected : command) + " > results.log 2>&1 || { grep -F '" + expected + "' results.log >/dev/null && exit 43; exit 44; }",
        "tail -n 8 results.log",
      ].join("\n");
      const result = await runner.run({ language: "bash", code, inputs: [
        data("src.zip", bytes), data("tests.diff", tests), data("fix.patch", patch),
      ] }, signal);
      if (result.exitCode === 42) return "invalid_patch";
      if (result.exitCode === 43) return "regression_failed";
      if (result.exitCode === 44) return "suite_failed";
      if (result.exitCode !== 0) return "harness_error";
      const lines = result.stdout.split("\n");
      const passed = django ? lines.some(s => s.startsWith("Ran " + count + " tests in ")) && lines.some(s => s.startsWith("OK"))
        : lines.some(s => s.startsWith(count + " passed"));
      return passed ? "pass" : "incomplete_suite";
    }
    const files = [{ name: "source.zip", bytes }];
    const inspect = { inspect: true, files, prompt:
      "Investigate the following " + project + " issue in the attached source snapshot. " + workspace
      + " Trace or reproduce the failure using the source and nearby tests. Aim to localize in ten calls. Once localized, stop searching. "
      + "Give a concise handoff with the failing example, exact files and symbols, root cause, proposed change, "
      + "compatibility risks and focused test commands. Do not edit the implementation or deliver a file yet.\n\n" + issue };
    const repair = { files, name: "fix.patch", tool: "save_text_artifact", judgePatch,
      preflight: (patch, signal) => checkPatch(runner, bytes, flags, patch, signal),
      prompt: "Implement the repair you diagnosed. This turn starts with a new snapshot. " + workspace
        + " Change only " + project + " Python sources, never tests. Preserve unrelated behavior. Verify the failing example and nearby tests. "
        + "Apply the handoff early. Check the root cause with a focused regression and review the diff for unrelated changes. Reserve five calls for verification and delivery. When ready, use sandbox_bash with intermediate_filename set to fix.patch. "
        + "Use git add -N for any new source files. Check git diff --check HEAD, then write the patch with\n"
        + 'git diff HEAD -- ' + project + '/ > "$HB_OUTPUT_DIR/fix.patch"\n'
        + "The patch must apply to a clean copy. "
        + "Call save_text_artifact once with name fix.patch, format text and source_artifact_id set to the returned private "
        + "artifact ID. Omit text. Do not retype the patch. Wait for approval." };
    return { id: key, category: difficulty, turns: [inspect, repair] };
  }));
}
