import { randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";

export async function writeProfile(directory, extensions = [], disableFeatures = [], base = "application") {
  if (!extensions.length && !disableFeatures.length) return base;
  const path = join(directory, `profile-${randomUUID()}.json`);
  await writeFile(path, JSON.stringify({ base, extensions, disableFeatures }));
  return path;
}

export const officialNoComputer = "examples/gaia-validation-no-computer.mjs";

export async function officialProfile(directory, extension, computer) {
  const noComputer = resolve(extension) === resolve(officialNoComputer);
  const disabled = ["app-connections", "schedules", "webhooks", "group-chat"];
  if (!computer) disabled.push("desktop-cua");
  // Keep the official tool surface independent of new application defaults.
  if (noComputer) disabled.push("bundled-tools", "bot-creation");
  return {
    profile: await writeProfile(directory, [resolve(extension)], disabled),
    disabled,
    hostEnv: noComputer ? { HYPERBOT_SANDBOX_NETWORK: "none" } : {},
  };
}
