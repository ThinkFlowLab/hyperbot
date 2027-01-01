import type { AgentCoreRuntime } from "@hyperbot/core";
import type { WebSearchReply } from "./service.js";

const retentionMs = 15 * 60_000;
const maxRuns = 256;

export interface CachedPage {
  preview: ReturnType<NonNullable<AgentCoreRuntime["readWebpage"]>>;
  extended: boolean;
  retry?: "available" | "spent";
}

export interface SearchHealth {
  blocked?: number;
  retryAfter?: number;
  rejected?: number;
}

export interface ResearchProgress {
  health?: SearchHealth;
  searches: Map<string, Promise<WebSearchReply>>;
  pages: Map<string, CachedPage>;
  blockedHosts: Set<string>;
  readableHosts: Set<string>;
  dnsFailures: number;
  inlineCharacters: number;
  evidence: Set<string>;
  sources: Set<string>;
  updatedAt: number;
}

// Keep recent evidence available for reuse even when a run has no retrieval quota.
export function trimResearchCache(cache: { size: number; keys(): IterableIterator<string>; delete(key: string): boolean }, size: number) {
  for (const key of cache.keys()) {
    if (cache.size <= size) break;
    cache.delete(key);
  }
}

// V8 may keep an entire response alive behind a short substring. Round-trip
// clipped fields through UTF-8 to detach the prefix and repair split surrogates.
export function previewText(value: string, limit: number, trim = false): string {
  const prefix = (trim ? value.trim() : value).slice(0, limit);
  return prefix.length < value.length ? Buffer.from(prefix).toString() : prefix.toWellFormed();
}

export class ResearchSessions {
  private readonly runs = new Map<string, ResearchProgress>();
  private timer?: NodeJS.Timeout;

  close() {
    clearTimeout(this.timer);
    this.timer = undefined;
    this.runs.clear();
  }

  // One unreferenced timer for the oldest session. Refreshing a session moves
  // it to the end of the map, so a busy run needs no timer of its own.
  private scheduleExpiry(delay: number) {
    this.timer = setTimeout(() => {
      this.timer = undefined;
      const now = Date.now();
      for (const [id, progress] of this.runs) {
        const remaining = progress.updatedAt + retentionMs + 1 - now;
        if (remaining > 0) {
          this.scheduleExpiry(Math.min(remaining, retentionMs + 1));
          break;
        }
        this.runs.delete(id);
      }
    }, delay);
    this.timer.unref();
  }

  forRun(runId: string): ResearchProgress {
    const now = Date.now();
    const cached = this.runs.get(runId);
    this.runs.delete(runId);
    for (const [id, progress] of this.runs) {
      if (now - progress.updatedAt <= retentionMs && this.runs.size < maxRuns) break;
      this.runs.delete(id);
    }
    const progress: ResearchProgress = cached && now - cached.updatedAt <= retentionMs
      ? cached : { searches: new Map(), pages: new Map(), blockedHosts: new Set<string>(),
        readableHosts: new Set<string>(), dnsFailures: 0, inlineCharacters: 0, evidence: new Set(), sources: new Set(), updatedAt: now };
    progress.updatedAt = now;
    this.runs.set(runId, progress);
    if (!this.timer) this.scheduleExpiry(retentionMs + 1);
    return progress;
  }
}
