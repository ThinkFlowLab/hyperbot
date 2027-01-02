"""Validate tests/support/test-catalog.json against the repository and CI workflows."""

import ast
from fnmatch import fnmatch
import json
from pathlib import Path
import sys

from fast_units import WORKER_SUITES

ROOT = Path(__file__).resolve().parents[2]
CATALOG_PATH = Path("tests/support/test-catalog.json")
VALID_TYPES = {"UT", "ST", "E2E-server", "E2E-client", "DFX"}
PYTHON_RUNNER = "tests/support/run-python-tests.py"
PYTHON_RUNNER_COMMAND = "python tests/support/run-python-tests.py"
NODE_BASE_SELECTOR = "tests/support/run-node-tests.mjs --list base"
BASE_NODE_DIRS = ("tests/unit", "tests/st", "tests/e2e/server")
PERFORMANCE_NODE_DIRS = ("tests/performance", "tests/dfx/performance", "tests/dfx")


def resolve_node_suite(root: Path, filename: str, dirs: tuple[str, ...] = BASE_NODE_DIRS) -> str:
    """Resolve a Node test file name across the tests/{unit,st,e2e,dfx} taxonomy directories."""
    for directory in dirs:
        candidate = root / directory / filename
        if candidate.is_file():
            return f"{directory}/{filename}"
    return f"tests/st/{filename}"


def load_python_runner_exclusions(runner: Path) -> set[str]:
    """Return the suite file names declared in the runner's EXCLUDED_SUITES dict."""
    tree = ast.parse(runner.read_text(encoding="utf-8"))
    for node in tree.body:
        targets = node.targets if isinstance(node, ast.Assign) else [node.target] if isinstance(node, ast.AnnAssign) else []
        if any(isinstance(tg, ast.Name) and tg.id == "EXCLUDED_SUITES" for tg in targets) and node.value is not None:
            declared = ast.literal_eval(node.value)
            if not isinstance(declared, dict) or not all(isinstance(k, str) and isinstance(v, str) and v for k, v in declared.items()):
                raise ValueError(f"{PYTHON_RUNNER} EXCLUDED_SUITES must map suite file names to non-empty reasons")
            return set(declared)
    raise ValueError(f"EXCLUDED_SUITES not found in {PYTHON_RUNNER}")


GAIA_SUITE_LANES = {
    "headless": "L2-base",
    "chat": "L3-reference",
    "sandbox": "L3-sandbox",
    "desktop": "L3-desktops",
    "nightly": "L4-advanced-e2e",
}


FLAT_NODE_TEST_PATTERNS = ("tests/*.test.mjs", "tests/*.test.js", "tests/*.test.ts")


def find_flat_node_tests(root: Path) -> list[str]:
    """Return Node test files sitting directly in tests/ instead of a taxonomy directory."""
    found: set[str] = set()
    for pattern in FLAT_NODE_TEST_PATTERNS:
        for p in root.glob(pattern):
            if p.is_file():
                found.add(p.relative_to(root).as_posix())
    return sorted(found)


def discover_test_files(root: Path) -> set[str]:
    found: set[str] = set()
    for pattern in (
        "tests/unit/*.test.mjs",
        "tests/st/*.test.mjs",
        "tests/e2e/server/*.test.mjs",
        "tests/release/*.test.mjs",
        "tests/performance/*.test.mjs",
        "tests/dfx/*.test.mjs",
        "tests/dfx/**/*.test.mjs",
        "tests/support/*.test.py",
        "apps/chat/test/*.test.mjs",
        "apps/chat/test/*.e2e.mjs",
        "apps/chat/test/*.browser.mjs",
        "examples/*/test/*.test.mjs",
    ):
        for p in root.glob(pattern):
            if p.is_file():
                found.add(p.relative_to(root).as_posix())
    for p in root.glob("tests/live/*.mjs"):
        if p.is_file() and "node:test" in p.read_text(encoding="utf-8"):
            found.add(p.relative_to(root).as_posix())
    return found


def load_redline_suites(root: Path) -> set[str]:
    tree = ast.parse((root / "tests/support/redlines.py").read_text(encoding="utf-8"))
    for node in tree.body:
        if isinstance(node, ast.Assign):
            for target in node.targets:
                if isinstance(target, ast.Name) and target.id == "CASES":
                    cases = ast.literal_eval(node.value)
                    return {resolve_node_suite(root, f"{suite}.test.mjs") for suite in cases}
    raise ValueError("CASES dictionary not found in tests/support/redlines.py")


def expected_lanes_for_repo(root: Path, discovered: set[str], redline_files: set[str]) -> tuple[dict[str, set[str]], list[str]]:
    errors: list[str] = []
    wf_cache: dict[str, str] = {}

    def read_wf(rel: str) -> str:
        if rel not in wf_cache:
            path = root / rel
            if not path.is_file():
                errors.append(f"Missing workflow/action file: {rel}")
                wf_cache[rel] = ""
            else:
                wf_cache[rel] = path.read_text(encoding="utf-8")
        return wf_cache[rel]

    ci = read_wf(".github/workflows/ci.yml")
    desktops = read_wf(".github/workflows/desktops.yml")
    reference = read_wf(".github/workflows/reference-e2e.yml")
    deepseek = read_wf(".github/workflows/deepseek.yml")
    composio_act = read_wf(".github/actions/composio-read-acceptance/action.yml")
    live_group = read_wf(".github/workflows/live-group.yml")
    adv_act = read_wf(".github/actions/advanced-e2e/action.yml")
    gaia_nightly = read_wf(".github/workflows/gaia-nightly.yml")
    exec_nightly = read_wf(".github/workflows/execution-nightly.yml")
    dashboard = read_wf(".github/workflows/dashboard.yml")
    release = read_wf(".github/workflows/release.yml")

    gaia_sys_path = root / resolve_node_suite(root, "gaia-capability-system.test.mjs")
    gaia_sys = gaia_sys_path.read_text(encoding="utf-8") if gaia_sys_path.is_file() else ""

    # Read explicit skips from the unified Python runner's EXCLUDED_SUITES declaration
    py_skip: set[str] = set()
    runner = root / PYTHON_RUNNER
    if not runner.is_file():
        errors.append(f"Missing Python test runner: {PYTHON_RUNNER}")
    else:
        try:
            py_skip = load_python_runner_exclusions(runner)
        except ValueError as exc:
            errors.append(str(exc))
    if PYTHON_RUNNER_COMMAND not in ci:
        errors.append(f"ci.yml does not run {PYTHON_RUNNER_COMMAND!r}")
    if "for suite in tests/support/*.test.py" in ci:
        errors.append("ci.yml still contains the legacy Python suite shell loop")

    base_selector = NODE_BASE_SELECTOR
    lane_rules: dict[str, list[tuple[str, str, set[str]]]] = {
        "L0-static": [(ci, "tests/support/release-docs.test.py", set())],
        "L1-unit": [(ci, "python tests/support/fast_units.py", WORKER_SUITES)],
        "L1-redlines": [(ci, "tests/support/redlines.py", set())],
        "L2-base": [
            (ci, base_selector, set()),
            (ci, "tests/release/package-bundle.test.mjs", set()),
            (ci, "tests/release/minimal-install.test.mjs", set()),
            (gaia_sys, "tests/support/worker-readers.test.py", set()),
        ],
        "L3-desktops": [
            (desktops, "tests/live/desktops.test.mjs", set()),
            (desktops, "tests/live/advanced-desktops.test.mjs", set()),
        ],
        "L4-desktops-live": [
            (desktops, "apps/chat/test/bot-basics-live.browser.mjs", set()),
            (desktops, "apps/chat/test/gaia-100.browser.mjs", set()),
        ],
        "L3-reference": [
            (reference, "apps/chat/test/*.test.mjs", set()),
            (reference, "apps/chat/test/advanced-product-sources.e2e.mjs", set()),
            (reference, "apps/chat/test/advanced-sdk.e2e.mjs", set()),
            (reference, "apps/chat/test/advanced-product-office.e2e.mjs", set()),
            (reference, "examples/task-app/test/*.test.mjs", set()),
        ],
        "L3-sandbox": [
            (ci, "pnpm test:performance", set()),
            (ci, "sandbox.test.mjs", set()),
            (ci, "execution-benchmark.test.mjs", set()),
            (ci, "gaia-capability-system.test.mjs", set()),
            (ci, PYTHON_RUNNER, py_skip),
            (ci, "persistent-agent.test.mjs", set()),
            (ci, "python-goals.test.mjs", set()),
            (ci, "tests/live/history-prefix.test.mjs", set()),
            (ci, "tests/live/prefix-pressure.test.mjs", set()),
        ],
        "L4-deepseek": [
            (deepseek, "tests/live/deepseek.test.mjs", set()),
            (deepseek, "tests/release/minimal-install.test.mjs", set()),
            (deepseek, "tests/live/history-prefix.test.mjs", set()),
            (deepseek, "tests/live/prefix-pressure.test.mjs", set()),
            (deepseek, "tests/live/memory-benchmark.mjs", set()),
            (deepseek, "tests/live/long-memory.mjs", set()),
            (deepseek, "tests/live/project-revisions.mjs", set()),
        ],
        "L4-composio": [(composio_act, "tests/live/composio.test.mjs", set())],
        "L4-live-group": [(live_group, "tests/live/desktops.test.mjs", set())],
        "L4-advanced-e2e": [
            (adv_act, "apps/chat/test/advanced-sdk.e2e.mjs", set()),
            (adv_act, "apps/chat/test/advanced-runtime.e2e.mjs", set()),
            (adv_act, "apps/chat/test/advanced-native.e2e.mjs", set()),
            (adv_act, "apps/chat/test/advanced-product-*.e2e.mjs", set()),
            (adv_act, "handoff.test.mjs", set()),
            (adv_act, "bot-profiles.test.mjs", set()),
            (adv_act, "server-extension.test.mjs", set()),
        ],
        "L5-gaia-nightly": [(gaia_nightly, "apps/chat/test/gaia-official.browser.mjs", set())],
        "L5-execution-nightly": [
            (exec_nightly, "tests/live/repository-controls.mjs", set()),
            (exec_nightly, "tests/live/repository-benchmark.mjs", set()),
            (exec_nightly, "tests/live/execution-controls.mjs", set()),
            (exec_nightly, "tests/live/execution-benchmark.mjs", set()),
            (exec_nightly, "tests/live/official.mjs", set()),
            (exec_nightly, "tests/live/long-horizon-benchmark.mjs", set()),
            (exec_nightly, "tests/live/group-chat-benchmark.mjs", set()),
        ],
        "dashboard": [(dashboard, "tests/support/gaia-bench.test.py", set())],
        "release-candidate": [
            (release, "tests/release/headless.test.mjs", set()),
            (release, "tests/support/release-docs.test.py", set()),
        ],
    }

    expected: dict[str, set[str]] = {p: set() for p in discovered}
    for lane, rules in lane_rules.items():
        for text, selector, excludes in rules:
            if selector not in text:
                errors.append(f"Lane {lane} selector {selector!r} not found in workflow/action")
                continue
            if lane == "L1-redlines":
                for p in redline_files:
                    if p in expected:
                        expected[p].add(lane)
                continue
            if selector == NODE_BASE_SELECTOR:
                for p in discovered:
                    if Path(p).parent.as_posix() in BASE_NODE_DIRS and fnmatch(Path(p).name, "*.test.mjs"):
                        expected[p].add(lane)
                continue
            if selector == "pnpm test:performance":
                for p in discovered:
                    if Path(p).parent.as_posix() in PERFORMANCE_NODE_DIRS and fnmatch(Path(p).name, "*.test.mjs"):
                        expected[p].add(lane)
                continue
            if "/" not in selector and selector.endswith(".test.mjs"):
                resolved = resolve_node_suite(root, selector)
                if resolved in expected:
                    expected[resolved].add(lane)
                continue
            if lane == "L1-unit":
                glob_pat = "tests/unit/*.test.mjs"
            else:
                glob_pat = "tests/support/*.test.py" if selector == PYTHON_RUNNER else selector
            for p in discovered:
                if Path(p).parent.as_posix() == Path(glob_pat).parent.as_posix() and fnmatch(Path(p).name, Path(glob_pat).name) and Path(p).name not in excludes:
                    expected[p].add(lane)
    return expected, errors


def validate_catalog(root: Path, catalog_data: dict | None = None) -> list[str]:
    errors: list[str] = []
    if catalog_data is None:
        catalog_data = json.loads((root / CATALOG_PATH).read_text(encoding="utf-8"))

    declared_lanes = catalog_data.get("lanes", {})
    for lane, meta in declared_lanes.items():
        wf = meta.get("workflow", "")
        if not wf or not (root / wf).is_file():
            errors.append(f"Lane {lane} references missing workflow: {wf!r}")

    entries = catalog_data.get("entries", [])
    by_path: dict[str, dict] = {}
    for entry in entries:
        path = entry.get("path", "")
        if not path:
            errors.append("Catalog entry missing 'path'")
            continue
        if path in by_path:
            errors.append(f"Duplicate catalog entry: {path}")
            continue
        by_path[path] = entry
        if not (root / path).is_file():
            errors.append(f"Cataloged test file does not exist: {path}")
        if entry.get("type") not in VALID_TYPES:
            errors.append(f"Invalid type for {path}: {entry.get('type')!r}")
        if not entry.get("owner"):
            errors.append(f"Missing owner for {path}")
        lanes = entry.get("lanes")
        if not isinstance(lanes, list):
            errors.append(f"Invalid lanes list for {path}")
            continue
        for lane in lanes:
            if lane not in declared_lanes:
                errors.append(f"Unknown lane {lane!r} for {path}")
        if not lanes and not entry.get("unwiredReason"):
            errors.append(f"Unwired test {path} must specify a non-empty 'unwiredReason'")
        if lanes and entry.get("unwiredReason"):
            errors.append(f"Wired test {path} must not set 'unwiredReason'")

    for path in find_flat_node_tests(root):
        errors.append(f"Flat test file not allowed: {path} (move it into tests/unit, tests/st, tests/e2e/server, or tests/dfx)")

    discovered = discover_test_files(root)
    for filename in WORKER_SUITES:
        path = f"tests/unit/{filename}"
        if path not in discovered:
            errors.append(f"Stale L1 Worker exclusion: {path}")
    missing = sorted(discovered - set(by_path))
    for path in missing:
        errors.append(f"Unregistered test file: {path}")

    redline_files = load_redline_suites(root)
    expected_lanes, wf_errors = expected_lanes_for_repo(root, discovered, redline_files)
    errors.extend(wf_errors)

    for path, entry in sorted(by_path.items()):
        if path not in expected_lanes:
            continue
        actual = set(entry.get("lanes", []))
        exp = expected_lanes[path]
        if actual != exp:
            errors.append(f"Lane mismatch for {path}: catalog={sorted(actual)}, workflow={sorted(exp)}")

    for path in sorted(redline_files):
        entry = by_path.get(path)
        if not entry:
            errors.append(f"Redline suite missing from catalog: {path}")
        elif "L1-redlines" not in entry.get("lanes", []):
            errors.append(f"Redline suite {path} must include lane 'L1-redlines'")

    gaia_path = root / "tests/support/gaia-capability-cases.json"
    if gaia_path.is_file():
        gaia = json.loads(gaia_path.read_text(encoding="utf-8"))
        for suite, cases in gaia.items():
            req_lane = GAIA_SUITE_LANES.get(suite)
            for case in cases:
                src = case.get("source", "")
                if src not in by_path:
                    errors.append(f"GAIA case {case.get('id')} source missing from catalog: {src}")
                elif req_lane and req_lane not in by_path[src].get("lanes", []):
                    errors.append(f"GAIA case {case.get('id')} source {src} missing lane {req_lane!r}")

    ra_path = root / "tests/support/release-acceptance.json"
    if ra_path.is_file():
        ra = json.loads(ra_path.read_text(encoding="utf-8"))
        all_wf_text = "\n".join(
            (root / meta["workflow"]).read_text(encoding="utf-8")
            for meta in declared_lanes.values()
            if (root / meta.get("workflow", "")).is_file()
        )
        for suite, spec in ra.items():
            for case in spec.get("cases", []):
                report = case.get("report", "")
                if report and report not in all_wf_text:
                    errors.append(f"Release acceptance {case.get('id')} ({suite}) report not produced by any catalog lane: {report}")

    return errors


def main() -> int:
    errors = validate_catalog(ROOT)
    if errors:
        for err in errors:
            print(f"ERROR: {err}", file=sys.stderr)
        print(f"Test catalog check failed with {len(errors)} error(s).", file=sys.stderr)
        return 1
    data = json.loads((ROOT / CATALOG_PATH).read_text(encoding="utf-8"))
    unwired = sum(1 for e in data["entries"] if not e["lanes"])
    print(f"Test catalog OK: {len(data['entries'])} test files verified ({unwired} explicitly unwired).")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
