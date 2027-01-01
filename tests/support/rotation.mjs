// Saturday UTC is the full run. Advancing only on sample days avoids skipping
// the same window every week. Selection happens before any model calls.
const today = Math.floor(Date.now() / 86_400_000);
const day = today - Math.floor((today + 4) / 7);
export const sampling = process.env.BENCH_MODE === "sample";
export const mode = sampling ? "sample" : "weekly";

export function rotate(rows, size, fixed = 1, index = day) {
  if (rows.length <= size) return rows;
  if (fixed < 0 || fixed >= size) throw Error("Invalid sample");
  return rows.slice(0, fixed).concat(Array.from({ length: size - fixed }, (_, i) =>
    rows[fixed + (index * (size - fixed) + i) % (rows.length - fixed)]));
}

export function sampleGroups(rows, group, take) {
  if (!sampling) return rows;
  return Object.values(Object.groupBy(rows, group)).flatMap(bucket => {
    const count = take(bucket);
    return rotate(bucket, count, count === 1 ? 0 : 1);
  });
}
