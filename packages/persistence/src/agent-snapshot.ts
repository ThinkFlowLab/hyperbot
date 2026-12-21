import { deflateSync, inflateSync } from "node:zlib";

// Keep compression local to SQLite. The Worker and authorization checks use
// the same JSON as before, including when restoring an older checkpoint.
export const snapshotLimit = 4_000_000;

export function packSnapshot(json: string): string {
  if (json.length < 128_000 || Buffer.byteLength(json) > snapshotLimit) return json;
  const packed = "z1:" + deflateSync(json, { level: 1 }).toString("base64");
  return packed.length < json.length ? packed : json;
}

export function readSnapshot(raw: string): unknown {
  if (!raw.startsWith("z1:")) return JSON.parse(raw);
  const bytes = inflateSync(Buffer.from(raw.slice(3), "base64"), { maxOutputLength: snapshotLimit });
  return JSON.parse(bytes.toString("utf8"));
}
