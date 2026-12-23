import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { historyLookup } from "./history.mjs";

test("aborting an in-flight history ranking frees the next request", { timeout: 10000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), "history-helper-"));
  const file = join(dir, "index.py");
  t.after(() => rm(dir, { force: true, recursive: true }));
  await writeFile(file, `import json, sys, time
print('{"ready":true}', flush=True)
for line in sys.stdin:
    if json.loads(line)["query"] == "stall":
        time.sleep(30)
    print('{"hits":[0]}', flush=True)
`);
  const search = await historyLookup({ onDispose(fn) { t.after(fn); } }, undefined, file);
  const controller = new AbortController();
  const first = search({ query: "stall", texts: ["A"] }, controller.signal);
  await new Promise(resolve => setTimeout(resolve, 100));
  controller.abort();
  await assert.rejects(first, { name: "AbortError" });
  assert.deepEqual(await search({ query: "next", texts: ["B"] }, t.signal), [0]);
});
