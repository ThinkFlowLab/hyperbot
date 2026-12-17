import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { copyFile, readFile, unlink } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { modelReply, serveFixture, startFakeModel } from "./openai.mjs";
import { launchStack, testDirectory } from "./process.mjs";

export async function verifyReviewedFile(t, consumer, HyperbotClient) {
  const folder = await testDirectory(t, "reviewed-file-");
  const text = "# Handover\nReady for review.";
  const fixture = await startFakeModel(t, (body, response) => {
    const finished = body.messages.some(m => m.role === "tool");
    const message = finished ? { role: "assistant", content: "Finished." }
      : { role: "assistant", content: null, tool_calls: [{ id: "save", type: "function",
        function: { name: "save_text_artifact", arguments: JSON.stringify({ name: "handover.md", format: "markdown", text }) },
      }] };
    modelReply(response, body, message, { id: randomUUID(), model: "review" });
  });
  const { client, server } = await launchStack(t, {
    model: { name: "review", url: fixture.url }, database: join(folder, "state.sqlite"), profile: "personal",
  });
  const user = await client.createUser("Reviewer");
  const app = await client.createApplication("Download", ["bots"]);
  const token = await client.issueAppCredential(app.id, user.id);
  const script = "reviewed-file.mjs";
  await copyFile(new URL("../../examples/" + script, import.meta.url), join(consumer, script));
  const owner = new HyperbotClient(server.address, token);
  const run = async (args, credential = token, url = server.address) => (await promisify(execFile)(process.execPath, [script, ...args], {
    cwd: consumer, timeout: 15_000, env: { HYPERBOT_API_URL: url, HYPERBOT_APP_TOKEN: credential },
  })).stdout;
  const file = join(consumer, "handover.md");
  await assert.rejects(run([], ""), /Set HYPERBOT_API_URL and HYPERBOT_APP_TOKEN/);
  let accepted, key;
  const disconnect = await serveFixture(t, async (req, res) => {
    const upstream = await fetch(server.address + req.url, {
      method: "POST", body: Buffer.concat(await Array.fromAsync(req)),
      headers: { authorization: req.headers.authorization, "content-type": "application/json",
        "idempotency-key": req.headers["idempotency-key"] },
    });
    const body = await upstream.text();
    if (req.url === "/v1/runs" && upstream.ok) {
      accepted = JSON.parse(body).id;
      return res.destroy();
    }
    res.writeHead(upstream.status, { "content-type": "application/json" }).end(body);
  });
  await assert.rejects(run([], token, disconnect), error => {
    key = /Resume with node reviewed-file.mjs (\S+)/.exec(error.stdout)?.[1];
    return Boolean(key && accepted);
  });
  const first = await run([key]);
  assert.equal(/Run (\S+)/.exec(first)[1], accepted);
  const [, action] = /Approve with node reviewed-file.mjs \S+ approve (\S+)/.exec(first);
  assert.equal(await run([key]), first);
  assert.equal(await run([key, "approve", randomUUID()]), first);
  assert.equal(fixture.requests.length, 1);
  await assert.rejects(readFile(file), { code: "ENOENT" });
  assert.match(await run([key, "approve", action]), /Verified download/);
  assert.equal(await readFile(file, "utf8"), text);
  await assert.rejects(run([key]), /EEXIST/);
  await unlink(file);
  await assert.rejects(run([key, "deny", action]), /No matching pending action/);
  assert.match(await run([key]), /Verified download/);
  assert.equal(fixture.requests.length, 2);
  assert.equal((await owner.listArtifacts(accepted)).length, 1);
  await unlink(file);
  const second = await run([]);
  const [, other, deny] = /Decline with node reviewed-file.mjs (\S+) deny (\S+)/.exec(second);
  assert.match(await run([other, "deny", deny]), /Declined/);
  assert.deepEqual(await owner.listArtifacts(/Run (\S+)/.exec(second)[1]), []);
  await assert.rejects(readFile(file), { code: "ENOENT" });
}
