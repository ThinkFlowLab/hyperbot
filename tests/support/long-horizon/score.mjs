import { COMPOSITE_BENCHMARK_NOTE } from "./tracks.mjs";

export function countDuplicateWrites(writes = []) {
  const seen = new Map();
  let duplicates = 0;
  for (const entry of writes) {
    const key = typeof entry === "string" ? entry : entry?.key;
    if (!key) continue;
    const next = (seen.get(key) ?? 0) + 1;
    seen.set(key, next);
    if (next > 1) duplicates += 1;
  }
  return { duplicates, uniqueKeys: seen.size };
}

export function scoreProgressUpdates(updates = []) {
  const kinds = [...new Set(updates.map((u) => u.kind).filter(Boolean))];
  const nonEmpty = updates.filter((u) => typeof u.text === "string" && u.text.trim().length >= 8);
  const hasMilestone = updates.some((u) => u.kind === "milestone" || u.kind === "result" || u.kind === "plan_change");
  const count = updates.length;
  const qualityScore = count === 0
    ? 0
    : Math.min(1, Number(((nonEmpty.length / count) * 0.5 + (hasMilestone ? 0.35 : 0) + (kinds.length >= 2 ? 0.15 : 0.05)).toFixed(2)));
  return { count, kinds, hasMilestone, qualityScore };
}

export function scoreTaskRun(task, trace) {
  const completed = Boolean(task.verifyState(trace.finalState ?? {}));
  const continuationRounds = Number(trace.continuationRounds ?? 0);
  const { duplicates: duplicateWrites } = countDuplicateWrites(trace.finalState?.writes ?? []);
  const zeroDuplicateWrites = duplicateWrites === 0;
  const recoveredFromFault = Boolean(
    trace.recoveredFromFault
      ?? (Boolean(trace.finalState?.steeringApplied) || Boolean(trace.finalState?.faultRecovered)),
  );
  const progress = scoreProgressUpdates(trace.progressUpdates ?? []);
  const keys = new Set((trace.finalState?.writes ?? []).map(w => typeof w === "string" ? w : w.key));
  const missingWrites = task.expectedWrites.filter(key => !keys.has(key));
  const passed = !trace.error && completed && !missingWrites.length && zeroDuplicateWrites
    && (!task.requiresRecovery || recoveredFromFault);
  const firstPass = passed && continuationRounds === 0 && !trace.hadTransientFault;

  return {
    id: task.id,
    track: task.track,
    arm: trace.arm ?? "continuation-on",
    adaptationNote: task.adaptationNote,
    passed,
    completed,
    firstPass,
    continuationRounds,
    modelCalls: Number(trace.modelCalls ?? 0),
    totalTokens: Number(trace.totalTokens ?? 0),
    recoveredFromFault,
    missingWrites,
    duplicateWrites,
    zeroDuplicateWrites,
    progress,
    ms: Number(trace.ms ?? 0),
    error: trace.error ?? null,
  };
}

function summarizeRows(rows) {
  const total = rows.length;
  const passed = rows.filter((r) => r.passed).length;
  const firstPass = rows.filter((r) => r.firstPass).length;
  const zeroDup = rows.filter((r) => r.zeroDuplicateWrites).length;
  const withProgress = rows.filter((r) => r.progress.count > 0).length;
  const avgProgressQuality = total
    ? Number((rows.reduce((sum, r) => sum + r.progress.qualityScore, 0) / total).toFixed(2))
    : 0;
  return {
    passed,
    total,
    firstPass,
    zeroDuplicateWriteRate: total ? Number((zeroDup / total).toFixed(2)) : 1,
    continuationRounds: rows.reduce((sum, r) => sum + r.continuationRounds, 0),
    modelCalls: rows.reduce((sum, r) => sum + r.modelCalls, 0),
    totalTokens: rows.reduce((sum, r) => sum + r.totalTokens, 0),
    progressCoverage: total ? Number((withProgress / total).toFixed(2)) : 0,
    avgProgressQuality,
  };
}

export function aggregateBenchmarkReport(rows, meta = {}) {
  const byTrack = {};
  for (const row of rows) {
    (byTrack[row.track] ??= []).push(row);
  }
  const byArm = {};
  for (const row of rows) {
    (byArm[row.arm] ??= []).push(row);
  }
  const arms = Object.fromEntries(Object.entries(byArm).map(([arm, list]) => [arm, summarizeRows(list)]));
  const armComparison = arms["continuation-off"] && arms["continuation-on"]
    ? {
        passedDelta: arms["continuation-on"].passed - arms["continuation-off"].passed,
        continuationRoundsAdded: arms["continuation-on"].continuationRounds - arms["continuation-off"].continuationRounds,
      }
    : null;

  return {
    version: 1,
    note: COMPOSITE_BENCHMARK_NOTE,
    ...meta,
    overall: summarizeRows(rows),
    tracks: Object.fromEntries(Object.entries(byTrack).sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => [k, summarizeRows(v)])),
    arms,
    armComparison,
    cases: [...rows].sort((a, b) => `${a.arm}:${a.id}`.localeCompare(`${b.arm}:${b.id}`)),
  };
}

export function formatMarkdownSummary(report) {
  const lines = [
    "## Hyperbot long-horizon benchmark",
    "",
    `> ${report.note}`,
    "",
    "| Track | Passed | Total | First-pass | Continuation rounds | Zero-dup rate | Progress quality |",
    "| --- | ---: | ---: | ---: | ---: | ---: | ---: |",
    ...Object.entries(report.tracks).map(([track, s]) =>
      `| ${track} | ${s.passed} | ${s.total} | ${s.firstPass} | ${s.continuationRounds} | ${s.zeroDuplicateWriteRate} | ${s.avgProgressQuality} |`),
    `| **All** | **${report.overall.passed}** | **${report.overall.total}** | ${report.overall.firstPass} | ${report.overall.continuationRounds} | ${report.overall.zeroDuplicateWriteRate} | ${report.overall.avgProgressQuality} |`,
    "",
  ];
  if (report.armComparison) {
    lines.push(
      `Continuation arm delta: ${report.armComparison.passedDelta >= 0 ? "+" : ""}${report.armComparison.passedDelta} passed (${report.armComparison.continuationRoundsAdded} continuation rounds).`,
      "",
    );
  }
  const failed = report.cases.filter((c) => !c.passed);
  if (failed.length) {
    lines.push(...failed.map((c) => `- ${c.arm} / ${c.id} — completed=${c.completed}, dupWrites=${c.duplicateWrites}${c.error ? `, error=${c.error}` : ""}`), "");
  }
  return lines.join("\n");
}
