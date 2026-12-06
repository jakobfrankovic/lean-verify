/** Reference overflow-safe half-open binary search lowerBoundInterval. */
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
  let right = hi;
  while (left < right) {
    const mid = left + Math.floor((right - left) / 2);
    if (sorted[mid]! < target) {
      left = mid + 1;
    } else {
      right = mid;
    }
  }
  return left;
}
