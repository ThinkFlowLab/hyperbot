import { evidenceOutcomes } from "./gaia-run-evidence.mjs";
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

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await requireLiveSearch(process.env.DEEPSEEK_API_KEY);
}
