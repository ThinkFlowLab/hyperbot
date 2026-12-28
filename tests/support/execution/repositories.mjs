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

export async function repositoryCases(runner, directory) {
  const load = name => readFile(join(directory, name));
  const records = JSON.parse(await load("repositories.json"));
  if (new Set(records.map(r => r.key)).size !== 8 || records.length !== 8) throw new Error("Missing repository case");
  return Promise.all(records.map(async ({ key, issue, difficulty }) => {
    const [suite, count, regression] = suites[key];
    const project = key.split("-")[0];
    const bytes = await load(key + ".zip");
    const tests = await load(key + ".tests");
    const django = project === "django";
    const command = django ? "python tests/runtests.py --parallel 1 -v 1 " + suite
      : "python -m pytest -q -p no:cacheprovider --disable-warnings --tb=no " + suite;
    async function judgePatch(patch, signal, control = false) {
      if (!patch.length && !control) return "invalid_patch";
      const code = [
        "set -eu", "unzip -qo inputs/src.zip", "git apply inputs/tests.diff",
        "if test -s inputs/fix.patch; then",
        "  git apply --exclude='*/tests/*' --exclude='*/conftest.py' --include='" + project + "/*.py' --recount inputs/fix.patch || exit 42",
        "fi", "export PYTHONPATH=/work HOME=/tmp OPENBLAS_NUM_THREADS=1",
        (control && project === "sympy" ? command + " -k test_arcsin" : command) + " > results.log 2>&1 || { grep -F '" + regression + "' results.log >/dev/null && exit 43; exit 44; }",
        "tail -n 8 results.log",
      ].join("\n");
      const data = (name, buffer) => ({ name, data: buffer.toString("base64") });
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
      "Investigate the following " + project + " issue in the attached source snapshot. Use Bash to inspect the code and "
      + "reproduce or trace the failure. Report the root cause, exact source paths, planned change and how to verify it. "
      + "Return a concise diagnosis as soon as the failure is localized. Leave implementation for the next turn. Do not deliver files yet. The ZIP includes existing tests. After extracting it use PYTHONPATH=/work.\n\n" + issue };
    const repair = { files, name: "fix.patch", tool: "save_text_artifact", judgePatch, prompt:
      "Implement the repair you diagnosed using this same clean snapshot. Keep existing behavior outside the issue. "
      + "Deliver fix.patch with the text file tool, a unified git diff with a/ and b/ prefixes and context. Only change "
      + project + " Python sources, never tests. Use the sandbox to generate and check your diff, then submit it for approval. "
      + "Each call starts fresh. Combine extraction, edits and checks in one script and leave time for file delivery." };
    return { id: key, category: difficulty, turns: [inspect, repair] };
  }));
}
