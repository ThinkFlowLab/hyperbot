import { parser } from "sax";
import type { ArtifactMediaType } from "@hyperbot/contracts";

export function imageMediaType(bytes: Uint8Array) {
  const buffer = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (buffer.length >= 24 && buffer.subarray(0, 8).toString("hex") === "89504e470d0a1a0a"
      && buffer.toString("ascii", 12, 16) === "IHDR") return "image/png";
  if (buffer.length >= 4 && buffer.subarray(0, 3).toString("hex") === "ffd8ff") return "image/jpeg";
  if (buffer.length >= 16 && buffer.toString("ascii", 0, 4) === "RIFF"
      && buffer.toString("ascii", 8, 12) === "WEBP") return "image/webp";
}

// XML validation identifies SVG. Browser isolation is still required for active content.
export function isSvgArtifact(name: string, bytes: Uint8Array): boolean {
  if (!/\.svg$/i.test(name) || bytes.byteLength > 1024 * 1024) return false;
  try {
    const source = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    if (/[\x00-\x08\x0b\x0c\x0e-\x1f\ufffe\uffff]/u.test(source)) return false;
    const xml = parser(true, { xmlns: true, strictEntities: true, maxTagDepth: 128 });
    const reject = () => { throw new Error("Unsupported SVG document"); };
    let root = false;
    xml.ondoctype = reject;
    xml.onsgmldeclaration = reject;
    xml.onprocessinginstruction = ({ name, body }) => {
      if (root || name !== "xml" || !/^version\s*=\s*(["'])1\.0\1(?:\s+encoding\s*=\s*(["'])utf-8\2)?(?:\s+standalone\s*=\s*(["'])(?:yes|no)\3)?\s*$/i.test(body)) reject();
    };
    xml.onopentag = tag => {
      if (!root && (tag.local !== "svg" || tag.uri !== "http://www.w3.org/2000/svg")) reject();
      root = true;
    };
    xml.write(source).close();
    return root;
  } catch {
    return false;
  }
}

export function isJsonTextName(name: string) {
  return /\.(json|jsonld|geojson|jsonl|ndjson)$/i.test(name);
}

export function uploadMediaType(name: string, bytes: Uint8Array): ArtifactMediaType {
  const image = imageMediaType(bytes);
  if (image) return image;
  if (isSvgArtifact(name, bytes)) return "image/svg+xml";
  if ((isJsonTextName(name) || /\.(txt|md|markdown|csv|tsv|log|xml|yaml|yml)$/i.test(name)) && !bytes.includes(0)) {
    try {
      new TextDecoder("utf-8", { fatal: true }).decode(bytes);
      return /\.(md|markdown)$/i.test(name) ? "text/markdown" : "text/plain";
    } catch {
      return "application/octet-stream";
    }
  }
  return "application/octet-stream";
}
