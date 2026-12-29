import { applyHunks, parsePatch, PatchParseError } from "@deepseek-ai/dsh-fs-patch";
import { relative, resolve } from "node:path";
import { applyGitDiff, readPatchSource, type LocalBashResult } from "./local.js";

function reject(reason: string): LocalBashResult {
  return { status: "invalid_request", mode: "workspace-write", exitCode: null,
    stdout: "", stderr: reason, next: "Inspect the current file and supply a corrected patch." };
}

// Keep paths quoted and file contents in +/- records, including unterminated lines.
function lines(text: string, prefix: string) {
  if (!text) return { range: "0,0", data: "" };
  const terminated = text.endsWith("\n");
  const parts = (terminated ? text.slice(0, -1) : text).split("\n");
  return { range: "1," + parts.length, data: parts.map(line => prefix + line + "\n").join("")
    + (terminated ? "" : "\\ No newline at end of file\n") };
}

function fileDiff(path: string, before?: string, after?: string): string {
  const a = JSON.stringify("a/" + path);
  const b = JSON.stringify("b/" + path);
  const old = lines(before ?? "", "-");
  const next = lines(after ?? "", "+");
  const mode = before === undefined ? "new file mode 100644\n" : after === undefined ? "deleted file mode 100644\n" : "";
  const header = "diff --git " + a + " " + b + "\n" + mode;
  if (!old.data && !next.data) return header;
  return header + "--- " + (before === undefined ? "/dev/null" : a)
    + "\n+++ " + (after === undefined ? "/dev/null" : b)
    + "\n@@ -" + old.range + " +" + next.range + " @@\n" + old.data + next.data;
}

// DSH matches text without touching the host filesystem. Read and write only
// through the confined runner, submitting the entire change to Git once.
export async function applyLocalPatch(root: string, patch: string, signal: AbortSignal): Promise<LocalBashResult> {
  if (!patch.trimStart().startsWith("*** Begin Patch")) return applyGitDiff(root, patch, signal);
  let operations;
  try { operations = parsePatch(patch); } catch (error) {
    if (error instanceof PatchParseError) return reject("Patch line " + error.lineNumber + ": " + error.reason);
    throw error;
  }
  if (operations.length > 24) return reject("Split the patch into at most 24 files per call.");
  const paths = new Set<string>();
  let diff = "";
  for (const op of operations) {
    const path = relative(root, resolve(root, op.path));
    if (!path || path.split("/").some(part => part === ".." || part.toLowerCase() === ".git")
      || path.includes("\\") || path.includes("\n") || path.includes("\r")) {
      return reject("Use a file inside the project at patch line " + op.lineNumber + ".");
    }
    if (paths.has(path)) return reject("Combine updates to the same file into one operation.");
    paths.add(path);
    if (op.kind === "add") {
      diff += fileDiff(path, undefined, op.content);
      continue;
    }
    if (op.kind === "update" && op.moveTo) return reject("Use a Git diff for renames.");
    const source = await readPatchSource(root, path, signal);
    if (source.status !== "completed") return source;
    const before = source.stdout;
    if (source.exitCode !== 0 || before.includes("\0") || before.includes("\ufffd") || Buffer.byteLength(before) > 160_000) {
      return reject("Expected an existing UTF-8 text file up to 160 KB at patch line " + op.lineNumber + ".");
    }
    if (op.kind === "delete") {
      diff += fileDiff(path, before);
    } else {
      const result = applyHunks(before.replaceAll("\r\n", "\n"), op.hunks);
      if (!result.ok) return reject("Context did not match at patch line " + result.failure.hunkLineNumber + ".");
      const after = before.includes("\r\n") ? result.after.replaceAll("\n", "\r\n") : result.after;
      if (before !== after) diff += fileDiff(path, before, after);
    }
  }
  if (Buffer.byteLength(diff) > 1_000_000) return reject("Split this change into smaller patches.");
  return diff ? applyGitDiff(root, diff, signal) : reject("The patch has no changes.");
}
