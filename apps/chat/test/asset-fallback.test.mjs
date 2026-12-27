import assert from "node:assert/strict";
import { get as httpGet } from "node:http";
import { createHash } from "node:crypto";
import { mkdtemp, rename, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { brotliCompressSync, gzipSync, gunzipSync } from "node:zlib";
import { openLocalApp, mountAssets } from "../../../packages/local-app/dist/index.js";

async function setup(t) {
  const dir = await mkdtemp(join(tmpdir(), "asset-fallback-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const { app } = openLocalApp({ baseUrl: "http://127.0.0.1:1", credential: "fixture", accessKey: "test" }, "test");
  t.after(() => app.close());
  const file = join(dir, "bundle.js");
  const raw = Buffer.from("let x = 1;\n".repeat(256));
  await writeFile(file, raw);
  mountAssets(app, { "/bundle.js": [pathToFileURL(file), "text/javascript"] }, pathToFileURL(dir + "/"));
  const url = await app.listen({ host: "127.0.0.1", port: 0 });
  const get = (headers = {}) => new Promise((resolve, reject) => {
    httpGet(url + "/bundle.js", { headers: { "accept-encoding": "br, gzip", ...headers } }, response => {
      const chunks = [];
      response.on("data", chunk => chunks.push(chunk));
      response.on("error", reject);
      response.on("end", () => resolve({ statusCode: response.statusCode, headers: response.headers, rawPayload: Buffer.concat(chunks) }));
    }).on("error", reject);
  });
  return { dir, file, raw, get };
}

test("a truncated Brotli file and valid gzip of another source never reach clients", async t => {
  const { dir, raw, get } = await setup(t);
  const key = join(dir, createHash("sha256").update(raw).digest("base64url"));
  await writeFile(key + ".br", brotliCompressSync(raw).subarray(0, 4));
  await writeFile(key + ".gz", gzipSync(Buffer.alloc(raw.length)));
  for (const response of await Promise.all(Array.from({ length: 16 }, () => get()))) {
    assert.equal(response.statusCode, 200);
    assert.equal(response.headers["content-encoding"], "gzip");
    assert.ok(gunzipSync(response.rawPayload).equals(raw));
  }
  assert.equal((await get({ "accept-encoding": "br, identity;q=0" })).statusCode, 406);
});

test("replacing an asset with the same size and timestamp invalidates its ETag", async t => {
  const { raw, file, get } = await setup(t);
  const stamp = new Date("2025-01-01T00:00:00Z");
  await utimes(file, stamp, stamp);
  const first = await get();
  const next = Buffer.from(raw);
  next[8] = 50;
  await writeFile(file + ".next", next);
  await utimes(file + ".next", stamp, stamp);
  await rename(file + ".next", file);
  const response = await get({ "if-none-match": first.headers.etag });
  assert.equal(response.statusCode, 200);
  assert.notEqual(response.headers.etag, first.headers.etag);
  assert.ok(gunzipSync(response.rawPayload).equals(next));
});
