/**
 * Seeded random numbers. `Math.random()` cannot be seeded, and every scripted
 * behaviour in the benchmark must be repeatable from a seed, so the two small
 * functions below are used instead. Neither is suitable for security.
 */

/** FNV-1a, 32-bit: turns a string into a well-mixed unsigned integer. */
export function fnv1a(text: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

/** mulberry32: returns a function that yields numbers in [0, 1). Same seed, same sequence, on any machine. */
export function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
