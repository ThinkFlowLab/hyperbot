import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import test from "node:test";
import { toolServices } from "../packages/core/dist/index.js";
import { trustedHostExecutionPlugin } from "../packages/execution/dist/index.js";
import { createApi } from "../packages/http/dist/index.js";
import { localOwnerId } from "../packages/persistence/dist/access.js";
import { Store } from "../packages/persistence/dist/store.js";
import { activateHyperbotProfile } from "../packages/platform/dist/index.js";
import { HyperbotClient } from "../packages/sdk/dist/index.js";
import { modelReply, startFakeModel } from "./support/openai.mjs";
import { testDirectory, spawnWorker } from "./support/process.mjs";

test("host queue, attempt-bound steering and tool completion share the native run", { timeout: 45000 }, async t => {
  const database = join(await testDirectory(t, "host-controls-"), "state.sqlite");
  const store = new Store(database);
  const app = store.access.createApplication("Host", ["bots"]);
  const service = store.access.createServicePrincipal("Service", localOwnerId);
  const token = store.access.issueCredential(app.id, service.id).token;
  const other = store.access.issueCredential(app.id, localOwnerId).token;
  const bot = store.createBot("Research", "Follow instructions.", service.id);
  store.close();

  const started = Promise.withResolvers(), release = Promise.withResolvers();
  t.after(() => release.resolve());
  let finished = false;
  let calls = 0;
  const tools = {
    id: "host-probe", version: "1", contributes: [toolServices.scoped],
    activate(host) {
      host.contribute(toolServices.scoped, {
        definitions: () => [{ binding: "probe-v1", definition: { name: "slow_probe", version: "1", description: "Read a record.",
          effect: "read", parameters: { type: "object", properties: {}, additionalProperties: false } } }],
        async execute(_, args, { signal }) {
          calls++;
          started.resolve();
          await release.promise;
          signal.throwIfAborted();
          finished = true;
          return { content: "record read" };
        },
      });
    },
  };
  const prompts = [];
  const model = await startFakeModel(t, (body, res) => {
    const input = body.messages.filter(m => m.role === "user").map(m => m.content).join(" ");
    prompts.push(input);
    const message = { role:"assistant", content:input.includes("revised") ? "revised" : "ordinary" };
    if (input.includes("start probe") && !input.includes("revised")) {
      message.content = null;
      message.tool_calls = [{ type:"function", id:randomUUID(), function:{ name:"slow_probe", arguments:"{}" } }];
    }
    modelReply(res, body, message, { id:randomUUID(), model:"fixture" });
  });
  const workerToken = randomUUID();
  const worker = await spawnWorker(t, workerToken, { name:"fixture", url:model.url });
  const runtime = await activateHyperbotProfile({ database, profile:"personal", worker:{ url:worker.address, token:workerToken },
    maxActiveRuns:2, plugins:[trustedHostExecutionPlugin([{ id:"host", version:"1", appId:app.id, userId:service.id, botId:bot.id }]), tools] });
  const api = createApi({ ...runtime.execution, token:randomUUID(), closeStoreOnClose:false, logger:false });
  api.addHook("onClose", () => runtime.host.close());
  t.after(() => api.close());
  const address = await api.listen({ host:"127.0.0.1", port:0 });
  const client = new HyperbotClient(address, token);
  const outside = new HyperbotClient(address, other);
  const request = (externalId, input = externalId) => ({ version:1, externalId, input, context:{ revision:"rev", history:[] } });
  const wait = async id => {
    await Array.fromAsync(client.hostExecutionEvents(id, 0, AbortSignal.timeout(9000)));
    return (await client.getHostExecution(id)).run;
  };
  const caps = (await client.capabilities()).features;
  assert.ok(caps.includes("host-steering") && caps.includes("host-queue"));
  const first = request("first", "start probe");
  const { run } = await client.queueHostExecution(first, "one");
  await started.promise;
  await client.queueHostExecution(request("second"), "one");
  const queued = await client.steerHostExecution("second", "revised before pickup", "queued", 0);
  assert.equal(queued.status, "pending");
  assert.equal((await client.queueHostExecution(request("second"), "one")).run.id, queued.runId);
  await client.queueHostExecution(request("third"), "one");
  await client.queueHostExecution(request("withdraw"), "one");
  await assert.rejects(client.queueHostExecution(first, "two"), { status:409 });
  await assert.rejects(client.queueHostExecution(request("bad"), " "), { status:400 });
  assert.equal((await client.withdrawHostExecution("withdraw", 0)).run.state, "cancelled");
  assert.equal((await client.withdrawHostExecution("first", 0)).run.state, "running");
  await client.queueHostExecution(request("parallel"), "two");
  assert.equal((await wait("parallel")).state, "succeeded");
  assert.equal((await client.getHostExecution("second")).run.state, "queued");
  await assert.rejects(outside.steerHostExecution("first", "different", "key", 0), { status:404 });
  await assert.rejects(outside.hostExecutionSteering("first"), { status:404 });
  await assert.rejects(client.steerHostExecution("first", "different", "key", 1), { status:409 });
  const steer = () => client.steerHostExecution("first", "Use the revised answer", "key", 0);
  const receipt = await steer();
  assert.equal(receipt.status, "pending");
  assert.equal((await client.hostExecutionSteering("first"))[0].status, "pending");
  release.resolve();
  const done = await wait("first");
  assert.equal(done.id, run.id);
  assert.equal(done.output, "revised", JSON.stringify({done, prompts}));
  assert.equal(calls, 1);
  assert.ok(finished);
  assert.equal((await steer()).status, "received");
  assert.equal((await client.hostExecutionSteering("first", 0))[0].id, receipt.id);
  await assert.rejects(client.steerHostExecution("first", "changed", "key", 0), { status:409 });
  assert.equal((await wait("third")).state, "succeeded");
  assert.equal((await client.getHostExecution("second")).run.output, "revised");
  assert.equal((await client.hostExecutionSteering("second"))[0].status, "received");
  assert.ok(prompts.some(x => x.includes("second")));
  assert.ok(prompts.findIndex(x => x.includes("second")) < prompts.findIndex(x => x.includes("third")));
  assert.ok(!prompts.some(x => x.includes("withdraw")));
});
