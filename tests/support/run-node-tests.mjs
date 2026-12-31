import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
export const BASE_TEST_DIRS = ["tests", "tests/unit", "tests/st", "tests/e2e/server"];
export const PERFORMANCE_TEST_DIRS = ["tests/performance", "tests/dfx/performance", "tests/dfx"];
export const RESOLVE_TEST_DIRS = ["tests", "tests/unit", "tests/st", "tests/e2e/server", "tests/dfx", "tests/dfx/performance"];

const GROUPS = {
  base: BASE_TEST_DIRS,
  performance: PERFORMANCE_TEST_DIRS,
};

function toPosix(relPath) {
  return relPath.split(path.sep).join("/");
}

export function listGroup(group, root = REPO_ROOT) {
  const dirs = GROUPS[group];
  if (!dirs) {
    throw new Error(`Unknown test group: ${group} (expected: ${Object.keys(GROUPS).join(", ")})`);
  }
  const found = [];
  for (const relDir of dirs) {
    const absDir = path.join(root, relDir);
    let entries;
    try {
      entries = fs.readdirSync(absDir, { withFileTypes: true });
    } catch (err) {
      if (err && err.code === "ENOENT") continue;
      throw err;
    }
    for (const entry of entries) {
      if (entry.isFile() && entry.name.endsWith(".test.mjs")) {
        found.push(toPosix(path.join(relDir, entry.name)));
      }
    }
  }
  found.sort();
  if (found.length === 0) {
    throw new Error(`No test files found for group "${group}" under ${dirs.join(", ")}`);
  }
  return found;
}

export function resolveSuite(name, root = REPO_ROOT) {
  const normalized = name.replace(/\\/g, "/");
  const direct = path.join(root, normalized);
  if (fs.existsSync(direct) && fs.statSync(direct).isFile()) {
    return normalized;
  }
  const base = path.posix.basename(normalized);
  const filename = base.endsWith(".mjs") ? base : `${base}.test.mjs`;
  const matches = [];
  for (const relDir of RESOLVE_TEST_DIRS) {
    const rel = path.posix.join(relDir, filename);
    const abs = path.join(root, rel);
    if (fs.existsSync(abs) && fs.statSync(abs).isFile()) {
      matches.push(rel);
    }
  }
  if (matches.length === 0) {
    throw new Error(`Test suite not found for "${name}" in ${RESOLVE_TEST_DIRS.join(", ")}`);
  }
  if (matches.length > 1) {
    throw new Error(`Ambiguous test suite "${name}" matched multiple paths: ${matches.join(", ")}`);
  }
  return matches[0];
}

function runNodeTest(files, extraArgs) {
  const result = spawnSync(process.execPath, ["--test", ...extraArgs, ...files], {
    cwd: REPO_ROOT,
    stdio: "inherit",
  });
  if (result.error) throw result.error;
  process.exit(result.status ?? 1);
}

function main(argv) {
  const [cmd, ...rest] = argv;
  if (!cmd) {
    throw new Error("Usage: run-node-tests.mjs <--list <group> | --resolve <suite...> | --file <suite> [args...] | <group> [args...]>");
  }
  if (cmd === "--list") {
    const [group] = rest;
    if (!group) throw new Error("--list requires a group name (base|performance)");
    process.stdout.write(listGroup(group).join("\n") + "\n");
    return;
  }
  if (cmd === "--resolve") {
    if (rest.length === 0) throw new Error("--resolve requires at least one suite name");
    const resolved = rest.map((name) => resolveSuite(name));
    process.stdout.write(resolved.join("\n") + "\n");
    return;
  }
  if (cmd === "--file") {
    const [name, ...extra] = rest;
    if (!name) throw new Error("--file requires a suite name");
    const extraArgs = extra[0] === "--" ? extra.slice(1) : extra;
    runNodeTest([resolveSuite(name)], extraArgs);
    return;
  }
  const extraArgs = rest[0] === "--" ? rest.slice(1) : rest;
  runNodeTest(listGroup(cmd), extraArgs);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    main(process.argv.slice(2));
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  }
}
