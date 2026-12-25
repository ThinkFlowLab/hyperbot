import { createHash, randomUUID } from "node:crypto";
import type { Run } from "@hyperbot/contracts";
import type { ToolScope } from "@hyperbot/core";
import type { RuntimeStore } from "@hyperbot/persistence";
import type { HarnessSession } from "./harness-types.js";

interface Binding extends HarnessSession {
  audience: string;
  notes: [string, string][];
  files: [string, string[]][];
}

const digest = (value: string) => createHash("sha256").update(value).digest("hex");

// Keep only references and digests, never extra copies of memory or file contents.
export function openHarnessSession(store: RuntimeStore, run: Run, scope: ToolScope, harnessId: string,
                                   notes: Map<string, string>, files: string[], readNote: (id: string) => string | undefined, toolRevision?: string) {
  if (!run.conversationId && !run.groupId) return;
  const key = digest(JSON.stringify([scope.appId, scope.userId, run.botId, run.conversationId, run.groupId, harnessId]));
  const saved = store.takeHarnessSession(key);
  if (!store.features.enabled("context-history")) return;
  const audience = () => digest(JSON.stringify(["hyperbot-connectors-only-v1", store.runBot(run.id), run.groupId && store.groups.members(run.groupId), ...(toolRevision ? [toolRevision] : [])]));
  const filesAvailable = (binding: Binding) => binding.files.every(([origin, ids]) => store.inputArtifactContextAvailable(origin, ids));
  const notesAvailable = (binding: Binding) => {
    if (binding.audience !== audience()) return false;
    return binding.notes.every(([id, hash]) => {
      const current = readNote(id);
      return current !== undefined && digest(current) === hash;
    });
  };
  const previous: Binding | undefined = saved && JSON.parse(saved);
  // Bound the amount of authorization history a single resume may require.
  const binding: Binding = previous && previous.notes.length < 100 && previous.files.length < 64 && notesAvailable(previous) && filesAvailable(previous)
    ? previous : { workspace: randomUUID(), audience: audience(), notes: [], files: [] };
  const references = new Map(binding.notes);
  for (const [text, id] of notes) references.set(id, digest(text));
  binding.notes = [...references];
  if (files.length) binding.files.push([run.id, files]);
  return {
    session: binding,
    notesAvailable: () => notesAvailable(binding),
    filesAvailable: () => filesAvailable(binding),
    commit: () => binding.id ? { key, data: JSON.stringify(binding) } : undefined,
  };
}
