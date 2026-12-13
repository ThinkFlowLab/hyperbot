import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { writeProfile } from "./profiles.mjs";

export async function usageProfile(directory, caps) {
  const extension = join(directory, "caps.mjs");
  const module = new URL("../../packages/usage/dist/index.js", import.meta.url);
  await writeFile(extension, `import { modelCapsPlugin } from ${JSON.stringify(module.href)};
export default { apiVersion: 1, id: "usage-fixture", version: "1", plugins: [modelCapsPlugin(${JSON.stringify(caps)})] };`);
  return writeProfile(directory, [extension]);
}

export const oneCallReleaseTask = [
  "Compare these two complete release records using only this message.",
  "Q36 approved. Q37 declined.",
  "You have one model call. Do not use tools, memory or session searches.",
  "Answer now with the approved change in a short complete sentence.",
].join(" ");
