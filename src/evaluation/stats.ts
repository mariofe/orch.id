/**
 * Small, dependency-free statistics for benchmark reports. Benchmarks run few
 * repetitions, so every rate comes with a 95% interval, and differences are
 * judged by their interval, never by the point estimate alone.
 */

const Z95 = 1.959963984540054;

export interface Interval {
  readonly low: number;
  readonly high: number;
}

/** Wilson score interval for `successes` of `n` (95%). `n` = 0 gives [0, 1]. */
export function wilson(successes: number, n: number, z = Z95): Interval {
  if (n <= 0) return { low: 0, high: 1 };
  const p = successes / n;
  const z2 = z * z;
  const denominator = 1 + z2 / n;
  const centre = (p + z2 / (2 * n)) / denominator;
  const margin = (z * Math.sqrt((p * (1 - p)) / n + z2 / (4 * n * n))) / denominator;
  return { low: clamp01(centre - margin), high: clamp01(centre + margin) };
}

/**
 * Newcombe's hybrid score interval for the difference of two independent
 * proportions, a/n − b/m (95%). Well behaved for small samples and rates at
 * 0 or 1, unlike the normal approximation.
 */
export function proportionDifference(
  a: number,
  n: number,
  b: number,
  m: number,
): Interval & { readonly estimate: number } {
  const p1 = n > 0 ? a / n : 0;
  const p2 = m > 0 ? b / m : 0;
  const w1 = wilson(a, n);
  const w2 = wilson(b, m);
  const d = p1 - p2;
  return {
    estimate: d,
    low: d - Math.sqrt((p1 - w1.low) ** 2 + (w2.high - p2) ** 2),
    high: d + Math.sqrt((w1.high - p1) ** 2 + (p2 - w2.low) ** 2),
  };
}

export function mean(values: readonly number[]): number | null {
  if (values.length === 0) return null;
  return values.reduce((sum, v) => sum + v, 0) / values.length;
}

/** Linear-interpolated quantile (q in [0, 1]); null for no values. */
export function quantile(values: readonly number[], q: number): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((x, y) => x - y);
  const position = (sorted.length - 1) * q;
  const lower = Math.floor(position);
  const upper = Math.ceil(position);
  const lo = sorted[lower] ?? 0;
  const hi = sorted[upper] ?? lo;
  return lo + (hi - lo) * (position - lower);
}

export const median = (values: readonly number[]): number | null => quantile(values, 0.5);

/** Deterministic PRNG (mulberry32) for reproducible run orders. */
export function seededRandom(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Fisher–Yates shuffle with a seeded generator; returns a new array. */
export function seededShuffle<T>(items: readonly T[], seed: number): T[] {
  const random = seededRandom(seed);
  const result = [...items];
  for (let i = result.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1));
    const a = result[i] as T;
    result[i] = result[j] as T;
    result[j] = a;
  }
  return result;
}

function clamp01(x: number): number {
  return Math.min(1, Math.max(0, x));
}
