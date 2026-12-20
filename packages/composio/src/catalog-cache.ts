import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

export interface CatalogToolkit {
  slug: string; name: string; noAuth: boolean;
  /** Optional display metadata. Older snapshots and custom providers omit these fields. */
  description?: string; categories?: string[];
}

/**
 * Normalize optional catalog metadata from a Composio item, a cached snapshot, or a custom provider.
 * Accepts category labels or Composio { id, name } objects and drops anything malformed.
 */
export function catalogMetadata(source: unknown): Pick<CatalogToolkit, "description" | "categories"> {
  if (!source || typeof source !== "object") return {};
  const entry = source as { description?: unknown; categories?: unknown; meta?: unknown };
  const meta = entry.meta && typeof entry.meta === "object" ? entry.meta as { description?: unknown; categories?: unknown } : {};
  const result: Pick<CatalogToolkit, "description" | "categories"> = {};
  const description = typeof entry.description === "string" ? entry.description : meta.description;
  if (typeof description === "string" && description.trim()) result.description = description.trim();
  const raw = Array.isArray(entry.categories) ? entry.categories : meta.categories;
  if (Array.isArray(raw)) {
    const labels: string[] = [];
    for (const item of raw) {
      const label = typeof item === "string" ? item
        : item && typeof item === "object" && typeof (item as { name?: unknown }).name === "string" ? (item as { name: string }).name : "";
      const trimmed = label.trim();
      if (trimmed && !labels.includes(trimmed)) labels.push(trimmed);
    }
    if (labels.length) result.categories = labels;
  }
  return result;
}

interface CatalogSnapshot {
  version: 1;
  project: string;
  toolkits: CatalogToolkit[];
}

function isToolkit(item: unknown): item is CatalogToolkit {
  if (!item || typeof item !== "object") return false;
  const entry = item as Partial<CatalogToolkit>;
  // Optional metadata never invalidates an entry, so older or partially written snapshots still load.
  return typeof entry.slug === "string" && typeof entry.name === "string" && typeof entry.noAuth === "boolean";
}

export function toolkitCatalogFile(path: string, apiKey: string) {
  const project = createHash("sha256").update(apiKey).digest("hex");
  return {
    async load(): Promise<CatalogToolkit[] | undefined> {
      try {
        const saved = JSON.parse(await readFile(path, "utf8")) as Partial<CatalogSnapshot> | null;
        if (saved?.version === 1 && saved.project === project
          && Array.isArray(saved.toolkits) && saved.toolkits.every(isToolkit)) {
          return saved.toolkits.map((item) => ({ slug: item.slug, name: item.name, noAuth: item.noAuth, ...catalogMetadata(item) }));
        }
      } catch { /* A missing or unreadable cache is a cold start. */ }
    },
    async save(toolkits: CatalogToolkit[]): Promise<void> {
      const temp = `${path}.${randomUUID()}.tmp`;
      try {
        await mkdir(dirname(path), { recursive: true, mode: 0o700 });
        await writeFile(temp, JSON.stringify({ version: 1, project, toolkits } satisfies CatalogSnapshot),
          { flag: "wx", mode: 0o600 });
        await rename(temp, path);
      } catch {
        await rm(temp, { force: true }).catch(() => {});
      }
    },
  };
}
