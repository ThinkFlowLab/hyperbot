import { evidenceOutcomes } from "./gaia-run-evidence.mjs";
import { randomUUID } from "node:crypto";
import { spawnWorker } from "./process.mjs";
import { WorkerRuntime } from "../../packages/agent-core/dist/index.js";
import { pathToFileURL } from "node:url";
import { dshDeepSeekSearchPlugin, webSearchService } from "../../packages/web-search/dist/index.js";
import { activatePlugins } from "../../packages/runtime/dist/index.js";
import { searchTool } from "../../packages/web-search/dist/search-tool.js";

// Same provider and native renderer as Nightly. A 200 with plain model text,
// a missing key or an empty tool result is insufficient evidence of retrieval.
export async function requireSearch(provider) {
  const { content } = await searchTool(provider, 1, true).execute(["Python documentation site:docs.python.org"],
    AbortSignal.timeout(65_000)).catch(() => ({ content: "" }));
  let receipt;
  try { receipt = JSON.parse(content); } catch { /* Native DSH renders sources as text. */ }
  const evidence = evidenceOutcomes({ state: "succeeded" }, [{ name: "web_search", status: "complete", content }]);
  if (evidence.searchOutcomes.distinct === 1) return;
  const status = Number.isInteger(receipt?.httpStatus) ? "HTTP " + receipt.httpStatus : "no verified source";
  throw new Error("Search preflight failed (" + status + "). Web benchmark scores withheld.");
}

export async function requireLiveSearch(key) {
  const host = await activatePlugins([dshDeepSeekSearchPlugin({ apiKey: () => key })]);
  try { await requireSearch(host.require(webSearchService)); } finally { await host.close(); }
}

// Search snippets alone cannot establish that the Worker can extract pages.
// Use fixed URLs independent of model output, with one fallback for a site outage.
export async function requirePageRead(reader) {
  for (const [url, expected] of [
    ["https://docs.python.org/3/", /Python.{0,40}documentation/is],
    ["https://en.wikipedia.org/wiki/Python_(programming_language)", /Python.{0,140}programming language/is],
  ]) {
    try {
      const reply = await reader.readWebpage(url, AbortSignal.timeout(25_000));
      if (reply.status === "ok" && typeof reply.text === "string" && expected.test(reply.text)) return;
    } catch { /* Do not expose raw network diagnostics. */ }
  }
  throw new Error("Page extraction preflight failed. Check Worker egress and exact proxy hosts. Web benchmark scores withheld.");
}

export function verifyWorkerPages(worker, token) {
  return requirePageRead(new WorkerRuntime(new URL(worker.address), token));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await requireLiveSearch(process.env.DEEPSEEK_API_KEY);
  const token = randomUUID(), cleanup = [];
  try {
    const worker = await spawnWorker({ after(fn) { cleanup.push(fn); } }, token,
      { name: "preflight", url: "https://example.org" }, { DEEPSEEK_API_KEY: undefined, LLMBOTS_API_KEY: undefined },
      undefined, { includeDiagnostics: false, startupTimeoutMs: 120_000 });
    await verifyWorkerPages(worker, token);
  } finally { for (const stop of cleanup) await stop(); }
}
