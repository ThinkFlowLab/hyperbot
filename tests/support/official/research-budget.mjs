// Both arms replace only the web tool. Keep the profile's own provider, scope,
// page reader, model, scoring and iteration policy identical.
import { webSearchToolPlugin } from "../../../packages/web-search/dist/index.js";

export function researchBudget(arm) {
  if (arm === "control") return { searchQueries: 12, fetchedPages: 16 };
  if (arm === "expanded") return { searchQueries: 24, fetchedPages: 32 };
  throw new Error("Unknown research budget");
}

export function budgetExtension(arm) {
  return {
    apiVersion: 1, id: "research-comparison", version: "1",
    plugins: [webSearchToolPlugin({ nativeReader: true, dshOutput: true, ...researchBudget(arm) })],
  };
}
