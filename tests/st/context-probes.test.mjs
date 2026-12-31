import assert from "node:assert/strict";
import test from "node:test";
import { WorkerRuntime } from "../../packages/agent-core/dist/index.js";
import { serveFixture } from "../support/openai.mjs";

const model = { id: "fixture", acceptsImages: false };

test("overlapping history sizing shares only the same runtime, Worker and model", { timeout: 10000 }, async t => {
  const calls = [];
  let workerId = "a".repeat(32);
  const started = Promise.withResolvers(), release = Promise.withResolvers();
  const url = await serveFixture(t, async (request, response) => {
    const id = request.headers["x-hyperbot-context-model"];
    const worker = workerId;
    if (id) {
      const discovery = request.headers["x-hyperbot-resolve-catalog"] === "1";
      calls.push([id, discovery, request.headers.authorization, worker]);
      if (id === model.id && discovery && worker === "a".repeat(32) && request.headers.authorization === "Bearer first") {
        started.resolve();
        await release.promise;
      }
      response.setHeader("x-hyperbot-context-model", id);
      response.setHeader("x-hyperbot-context-tokens", discovery ? "32000" : "8000");
    }
    response.end(JSON.stringify({ protocol: 1, workerId: worker }));
  });
  t.after(() => release.resolve());
  const runtime = new WorkerRuntime(new URL(url), "first");
  const other = new WorkerRuntime(new URL(url), "second");
  await runtime.workerId();
  const first = new AbortController();
  const signal = AbortSignal.timeout(8000);
  const stopped = runtime.contextWindow(model, first.signal, true);
  const peers = Array.from({ length: 15 }, () => runtime.contextWindow(model, signal, true));
  await started.promise;
  first.abort();
  await assert.rejects(stopped, { name: "AbortError" });
  assert.equal(await runtime.contextWindow(model, signal, false), 8000);
  assert.equal(await runtime.contextWindow({ ...model, id: "other" }, signal, true), 32000);
  assert.equal(await other.contextWindow(model, signal, true), 32000);
  workerId = "b".repeat(32);
  await runtime.workerId();
  assert.equal(await runtime.contextWindow(model, signal, true), 32000);
  release.resolve();
  assert.deepEqual(await Promise.all(peers), Array(15).fill(32000));
  assert.equal(await runtime.contextWindow(model, signal, true), 32000);
  assert.equal(calls.length, 6);
});

test("cancelled and failed sizing probes do not poison a later retry", { timeout: 10000 }, async t => {
  let calls = 0;
  const started = Promise.withResolvers();
  const url = await serveFixture(t, (request, response) => {
    calls++;
    if (calls === 1) return started.resolve();
    if (calls === 2) return response.writeHead(503).end();
    response.setHeader("x-hyperbot-context-model", model.id);
    response.setHeader("x-hyperbot-context-tokens", "16000");
    response.end(JSON.stringify({ protocol: 1, workerId: "c".repeat(32) }));
  });
  const runtime = new WorkerRuntime(new URL(url), "first");
  const first = new AbortController();
  const all = [runtime.contextWindow(model, first.signal, true), runtime.contextWindow(model, first.signal, true)];
  await started.promise;
  first.abort();
  await Promise.all(all.map(result => assert.rejects(result, { name: "AbortError" })));
  const signal = AbortSignal.timeout(8000);
  assert.equal(await runtime.contextWindow(model, signal, true), undefined);
  assert.equal(await runtime.contextWindow(model, signal, true), 16000);
  assert.equal(calls, 3);
});
