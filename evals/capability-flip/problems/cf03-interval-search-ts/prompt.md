# Task: `lowerBoundInterval` (TypeScript)

Implement `lowerBoundInterval(sorted, target, lo, hi)` in `intervalIndex.ts`.

## Requirements

1. Given a non-decreasing array `sorted: readonly bigint[]`, a `target: bigint`, and integer bounds `lo`, `hi` defining the half-open slice `[lo, hi)`:
   - Validate that `lo` and `hi` are integers with `0 <= lo <= hi <= sorted.length`; otherwise throw `RangeError`.
2. Return the smallest index `idx` in the closed interval `[lo, hi]` such that:
   - For every `j` with `lo <= j < idx`, `sorted[j] < target`.
   - For every `j` with `idx <= j < hi`, `sorted[j] >= target`.
3. Must handle:
   - Empty slices (`lo === hi` -> returns `lo`).
   - Duplicate elements (must return the **first** index where `sorted[j] >= target`, not an arbitrary match).
   - Arbitrary sub-ranges `[lo, hi)` with `lo > 0` or `hi < sorted.length`.
   - Targets smaller than all slice elements (returns `lo`) or larger than all slice elements (returns `hi`).
   - Extreme negative and positive `bigint` values.
   - Overflow-safe midpoint calculation and guaranteed logarithmic termination.
