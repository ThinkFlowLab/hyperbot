// Run a trusted tutorial client against the current local personal launcher.
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { access, readFile, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { lockFile } from "../packages/persistence/dist/data-directory.js";
import { HyperbotClient } from "../packages/sdk/dist/index.js";
import { personalDirectory, readPersonalSession } from "./personal-local.mjs";

const [script, ...args] = process.argv.slice(2);
if (!script?.endsWith(".mjs")) throw new Error("Usage: node examples/personal-sdk.mjs path/to/client.mjs [args...]");
const file = resolve(script);
await access(file);
if (existsSync(".env")) process.loadEnvFile();
const session = readPersonalSession();
if (!session) throw new Error("Start pnpm bot:serve and use the same HYPERBOT_PERSONAL_DIR.");
const admin = new HyperbotClient(session.baseUrl, session.token);
const path = join(personalDirectory(), "sdk-tutorial.json");
const label = "Personal SDK tutorial";
const operator = "SDK tutorial operator";

async function registration() {
  try {
    return JSON.parse(await readFile(path, "utf8"));
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    const user = await admin.createUser(operator);
    const app = await admin.createApplication(label, ["bots"]);
    const ids = { userId: user.id, appId: app.id };
    await writeFile(path, JSON.stringify(ids), { flag: "wx", mode: 0o600 });
    return ids;
  }
}

const unlock = lockFile(path + ".lock", "Another SDK tutorial client is active.");
try {
  const { userId, appId } = await registration();
  const app = (await admin.listApplications()).find(item => item.id === appId);
  const member = (await admin.listWorkspaceMembers()).find(item => item.id === userId);
  if (!member || member.kind !== "user" || member.name !== operator || member.removedAt || member.role !== "member" ||
      !app?.enabled || app.name !== label || app.scopes.length !== 1 || app.scopes[0] !== "bots") {
    throw new Error("Check the original SDK tutorial registration and personal data directory.");
  }
  // Recover a grant left by a forced exit before starting another client.
  for (const grant of await admin.listAppCredentials(appId)) {
    if (grant.userId === userId && grant.label === label && !grant.revokedAt) {
      await admin.revokeAppCredential(appId, grant.id);
    }
  }
  const { token, credential } = await admin.createAppCredential(appId, userId, label);
  try {
    const child = spawnSync(process.execPath, [file, ...args], {
      stdio: "inherit", cwd: dirname(file),
      env: { HYPERBOT_API_URL: session.baseUrl, HYPERBOT_APP_TOKEN: token },
    });
    if (child.error) throw child.error;
    process.exitCode = child.status ?? 1;
  } finally {
    await admin.revokeAppCredential(appId, credential.id);
  }
} finally {
  unlock();
}
