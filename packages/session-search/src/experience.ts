type Trace = { id: string; steps?: { name: string; status: string; reason?: string | null; delivered?: number; effect?: string | null }[] };

// Mine only metadata. A completed call is not a guarantee of task correctness.
export function recoveryDrafts(turns: readonly Trace[]) {
  const paths = new Map<string, { runs: Set<string>; deliveries: Set<string> }>();
  for (const { id, steps = [] } of turns) {
    for (let i = 1; i < steps.length; i++) {
      const first = steps[i - 1], next = steps[i];
      if (first.status !== "failed" || next.status !== "complete" || first.name === next.name
        || next.reason || (next.effect && next.effect !== "read" && !next.delivered)
        || ![first, next].every(step => /^[a-zA-Z][a-zA-Z0-9_]{0,79}$/.test(step.name))) continue;
      const key = first.name + " " + next.name + " " + (first.reason ?? "unclassified");
      if (!paths.has(key)) paths.set(key, { runs: new Set(), deliveries: new Set() });
      const evidence = paths.get(key)!;
      evidence.runs.add(id);
      if (next.delivered) evidence.deliveries.add(id);
    }
  }
  return [...paths].filter(([, evidence]) => evidence.runs.size >= 2).slice(0, 3).map(([path, { runs, deliveries }]) => {
    const [failed, completed, reason] = path.split(" ");
    return { failed, completed, reason, sources: [...runs], deliveredIn: [...deliveries], reviewRequired: true,
      draft: [
        "---", "name: review-recovery-" + failed.toLowerCase().replaceAll("_", "-").slice(0, 30).replace(/-+$/, ""),
        "description: Review a recurring tool failure before choosing a fallback.", "---",
        "Inspect why " + failed + " failed (" + reason + "). Check whether " + completed + " fits the task and is authorized.",
        "Respect denials. Verify the result against the request. Completion alone does not establish correctness.",
      ].join("\n") };
  });
}
