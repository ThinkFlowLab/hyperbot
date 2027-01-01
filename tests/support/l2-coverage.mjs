// V8 range offsets identify the same code across processes. LCOV branch
// numbers are local to each report and can shift when a shard misses a path.
import { copyFileSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join, matchesGlob, relative } from "node:path";
import { fileURLToPath } from "node:url";

function collect(directory) {
  mkdirSync("ranges");
  let count = 0;
  for (const file of readdirSync(directory)) {
    if (!file.startsWith("coverage-") || !file.endsWith(".json")) continue;
    const { result } = JSON.parse(readFileSync(join(directory, file), "utf8"));
    // Leave runtime, dependencies, fixtures and source map caches on the runner.
    const scripts = result.filter(({ url }) =>
      url.startsWith("file:") && matchesGlob(relative(".", fileURLToPath(url)), "packages/**/dist/**/*.js"));
    if (scripts.length) {
      writeFileSync(join("ranges", `${++count}.part`), JSON.stringify({ result: scripts }));
    }
  }
  if (!count) throw new Error("No package coverage in this shard");
}

function combine(directory) {
  // Node 24 merges every process report in its test coverage directory.
  // Assign fresh names since PIDs and clocks can coincide across runners.
  let id = 0;
  for (const part of readdirSync("parts")) {
    const ranges = join("parts", part, "ranges");
    const files = readdirSync(ranges).filter(name => name.endsWith(".part"));
    if (!files.length) throw new Error(`No coverage for ${part}`);
    for (const file of files) {
      copyFileSync(join(ranges, file), join(directory, `coverage-${++id}-${Date.now()}-0.json`));
    }
  }
}

if (process.argv[2] === "collect") collect(process.argv[3]);
else combine(process.env.NODE_V8_COVERAGE);
