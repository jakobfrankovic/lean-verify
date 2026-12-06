/** Starter implementation (contains classic binary-search boundary & duplicate bugs). */
export function lowerBoundInterval(
  sorted: readonly bigint[],
  target: bigint,
  lo: number,
  hi: number
): number {
  if (!Number.isInteger(lo) || !Number.isInteger(hi) || lo < 0 || lo > hi || hi > sorted.length) {
    throw new RangeError("Invalid interval bounds");
  }
  let left = lo;
  let right = hi - 1;
  while (left <= right) {
    const mid = Math.floor((left + right) / 2);
    if (sorted[mid]! === target) {
      return mid; // BUG: returns arbitrary duplicate instead of leftmost, and misses half-open edge cases
    }
    if (sorted[mid]! < target) {
      left = mid + 1;
    } else {
      right = mid - 1;
    }
  }
  return left;
}
