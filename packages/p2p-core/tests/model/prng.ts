// Seeded random numbers for the connectivity model. mulberry32: same seed, same sequence, on every machine.
// Test-only. Never use Math.random in the model: a failing run must replay from its seed.
export type Rng = {
  /** A float in [0, 1). */
  next(): number;
  /** An integer in [lo, hi], both included. */
  int(lo: number, hi: number): number;
  chance(p: number): boolean;
  pick<T>(items: readonly T[]): T;
};

export function makeRng(seed: number): Rng {
  let a = seed | 0;
  const next = () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return {
    next,
    int: (lo, hi) => lo + Math.floor(next() * (hi - lo + 1)),
    chance: (p) => next() < p,
    pick: (items) => items[Math.floor(next() * items.length)] as never,
  };
}

/** Seed for run `i` of a model run with base seed `base`. Replay one run with `runSeed(base, i)`. */
export const runSeed = (base: number, i: number): number => (base + Math.imul(i + 1, 0x9e3779b1)) | 0;
