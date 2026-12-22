export const filler = count => Array.from({ length: count }, (_, i) => [
  `Archive record ${i}. This is synthetic padding with no decisions or actionable details.`,
  `Nonbinding reference ${i}. ${"sample ".repeat(660)}`,
]);

// Each phase must independently exceed the 16K context threshold.
export const decisionArchive = (input, output) => [[input, output], ...filler(8)];
