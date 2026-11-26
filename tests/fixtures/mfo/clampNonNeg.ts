/** Tier-1 fixture: pure clamp (eval T01 sketch). */
export function clampNonNeg(x: bigint, lo: bigint, hi: bigint): bigint {
  if (x < lo) return lo;
  if (x > hi) return hi;
  return x;
}
