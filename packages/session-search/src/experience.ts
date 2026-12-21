type Trace = { id: string; steps?: { name: string; status: string }[] };

// Mine only metadata. A completed call is not a guarantee of task correctness.
export function recoveryDrafts(turns: readonly Trace[]) {
  const paths = new Map<string, Set<string>>();
  for (const { id, steps = [] } of turns) {
    for (let i = 1; i < steps.length; i++) {
      const first = steps[i - 1], next = steps[i];
      if (first.status !== "failed" || next.status !== "complete" || first.name === next.name
        || ![first, next].every(step => /^[a-zA-Z0-9_]{1,80}$/.test(step.name))) continue;
      const key = first.name + " " + next.name;
      if (!paths.has(key)) paths.set(key, new Set());
      paths.get(key)!.add(id);
    }
  }
  return [...paths].filter(([, ids]) => ids.size >= 2).slice(0, 3).map(([path, ids]) => {
    const [failed, completed] = path.split(" ");
    return { failed, completed, sources: [...ids], reviewRequired: true,
      draft: [
        "---", "name: review-recovery-" + failed.toLowerCase().replaceAll("_", "-").slice(0, 30).replace(/-+$/, ""),
        "description: Review a recurring tool failure before choosing a fallback.", "---",
        "Inspect why " + failed + " failed. Check whether " + completed + " fits the task and is authorized.",
        "Respect denials. Verify the result against the request. Completion alone does not establish correctness.",
      ].join("\n") };
  });
}
