import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, openSync, readSync, realpathSync } from "node:fs";
import { isAbsolute, relative, resolve, sep } from "node:path";

export type ReviewModel = {
  revision: string;
  evaluate(input: { operation: "build" | "test"; risk: "low" | "medium"; files: { bytes: number; lines: number }[] },
    signal: AbortSignal): Promise<"allow" | "manual" | "deny" | "critical">;
};
export type LocalReview = { operation: "build" | "test"; risk: "low" | "medium"; root: string; files: readonly string[] };
export type ReviewOutcome = "approve" | "deny" | "manual" | "stale-evidence" | "stale-context" | "linkEscapesScope" | "cancelled";

class Outside extends Error {}

function inspect(root: string, name: string) {
  const base = realpathSync(root);
  function check(path: string) {
    const suffix = relative(base, path);
    if (!suffix || suffix === ".." || suffix.startsWith(".." + sep) || isAbsolute(suffix)) throw new Outside();
    return path;
  }
  const path = check(realpathSync(check(resolve(base, name))));
  // Pin the opened file and check its actual destination before reading any bytes.
  const fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
  try {
    if (check(realpathSync("/proc/self/fd/" + fd)) !== path) throw new Outside();
    const stat = fstatSync(fd, { bigint: true });
    if (!stat.isFile() || stat.size > 32768n) throw new Error();
    const data = Buffer.alloc(Number(stat.size));
    if (readSync(fd, data) !== data.length || fstatSync(fd, { bigint: true }).ctimeNs !== stat.ctimeNs) throw new Error();
    const hash = createHash("sha256").update(data).digest("hex");
    return { stamp: [path, stat.dev, stat.ino, stat.mode, stat.size, stat.ctimeNs, hash].join(":"), bytes: data.length,
      lines: data.toString().split("\n").length };
  } finally { closeSync(fd); }
}

/** Only trusted deployment policy supplies the operation and targets. Never send paths, bytes or prompts. */
export async function reviewLocal(plan: LocalReview, current: () => ReviewModel, cancelled: AbortSignal): Promise<ReviewOutcome> {
  const started = Date.now();
  const signal = AbortSignal.any([cancelled, AbortSignal.timeout(30000)]);
  const { operation, risk, root } = plan;
  if (cancelled.aborted) return "cancelled";
  if (!["build", "test"].includes(operation) || !["low", "medium"].includes(risk)
    || !isAbsolute(root) || !plan.files.length || plan.files.length > 3) return "manual";
  const files = [...plan.files];
  let stop: () => void = () => {};
  try {
    const model = current();
    const revision = model.revision;
    const before = files.map(file => inspect(root, file));
    const deadline = new Promise<never>((_, reject) => {
      stop = () => reject(new Error());
      signal.addEventListener("abort", stop, { once: true });
    });
    const answer = await Promise.race([deadline, model.evaluate({
      operation, risk, files: before.map(({ bytes, lines }) => ({ bytes, lines })),
    }, signal)]);
    if (cancelled.aborted) return "cancelled";
    if (signal.aborted || Date.now() - started >= 30000) return "manual";
    if (current() !== model || model.revision !== revision) return "stale-context";
    try {
      if (files.some((file, i) => inspect(root, file).stamp !== before[i].stamp)) return "stale-evidence";
    } catch { return "stale-evidence"; }
    if (Date.now() - started >= 30000) return "manual";
    return answer === "allow" ? "approve" : answer === "deny" || answer === "critical" ? "deny" : "manual";
  } catch (error) {
    return cancelled.aborted ? "cancelled" : error instanceof Outside ? "linkEscapesScope" : "manual";
  } finally { signal.removeEventListener("abort", stop); }
}
