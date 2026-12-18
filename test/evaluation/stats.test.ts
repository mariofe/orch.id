import { describe, expect, it } from 'vitest';

import {
  mean,
  median,
  proportionDifference,
  quantile,
  seededShuffle,
  wilson,
} from '../../src/evaluation/stats.js';

describe('wilson', () => {
  it('matches reference values', () => {
    const a = wilson(8, 10);
    expect(a.low).toBeCloseTo(0.4902, 3);
    expect(a.high).toBeCloseTo(0.9433, 3);
    const zero = wilson(0, 5);
    expect(zero.low).toBe(0);
    expect(zero.high).toBeCloseTo(0.4345, 3);
    expect(wilson(5, 5).high).toBe(1);
    expect(wilson(0, 0)).toEqual({ low: 0, high: 1 });
  });

  it('narrows as runs accumulate', () => {
    const small = wilson(3, 5);
    const large = wilson(60, 100);
    expect(large.high - large.low).toBeLessThan(small.high - small.low);
  });
});

describe('proportionDifference (Newcombe)', () => {
  it('matches the reference example (56/70 vs 48/80)', () => {
    const d = proportionDifference(56, 70, 48, 80);
    expect(d.estimate).toBeCloseTo(0.2, 6);
    expect(d.low).toBeCloseTo(0.0524, 3);
    expect(d.high).toBeCloseTo(0.3339, 3);
  });

  it('includes zero for small, similar samples', () => {
    const d = proportionDifference(4, 5, 3, 5);
    expect(d.low).toBeLessThan(0);
    expect(d.high).toBeGreaterThan(0);
  });

  it('excludes zero for clear differences', () => {
    expect(proportionDifference(10, 10, 0, 10).low).toBeGreaterThan(0);
    expect(proportionDifference(0, 10, 10, 10).high).toBeLessThan(0);
  });
});

describe('summaries', () => {
  it('computes means and quantiles', () => {
    expect(mean([])).toBeNull();
    expect(mean([1, 2, 3])).toBe(2);
    expect(median([5, 1, 3])).toBe(3);
    expect(median([1, 2, 3, 4])).toBe(2.5);
    expect(quantile([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 0.9)).toBeCloseTo(9.1);
    expect(quantile([], 0.5)).toBeNull();
  });
});

describe('seededShuffle', () => {
  it('is a deterministic permutation per seed', () => {
    const items = Array.from({ length: 20 }, (_, i) => i);
    const a = seededShuffle(items, 42);
    expect(seededShuffle(items, 42)).toEqual(a);
    expect(seededShuffle(items, 43)).not.toEqual(a);
    expect([...a].sort((x, y) => x - y)).toEqual(items);
    expect(items[0]).toBe(0); // input untouched
  });
});
