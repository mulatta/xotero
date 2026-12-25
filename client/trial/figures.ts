export function figure(name: string, values: readonly number[], limit?: number): string {
  const sorted = [...values].sort((a, b) => a - b);
  const [low, middle, high] = [0, sorted.length >> 1, sorted.length - 1].map((at) =>
    (sorted[at] ?? Number.NaN).toFixed(name.endsWith(" s") ? 1 : 0),
  );
  const verdict =
    limit === undefined
      ? ""
      : values.every((value) => value <= limit)
        ? `, limit ${limit}`
        : `, OVER ${limit}`;
  return `${name}: ${middle} (${low} to ${high})${verdict}`;
}
