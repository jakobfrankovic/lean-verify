/**
 * HIDDEN INDEPENDENT ORACLE for CF-03 (lowerBoundInterval).
 * Tests duplicate clusters, empty slices, non-zero sub-ranges, extreme bigints,
 * bound validation, immutability, and 500 randomized partition invariant trials.
 */
import assert from "node:assert/strict";
import { readFileSync, writeFileSync, unlinkSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import ts from "typescript";

const here = dirname(fileURLToPath(import.meta.url));
const targetPath = resolve(
  process.env.TARGET_FILE ?? join(here, "..", "workspace", "intervalIndex.ts")
);
const source = readFileSync(targetPath, "utf8");
const js = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
}).outputText;
const tmpMod = join(here, `.tmp_oracle_${process.pid}_${Date.now()}.mjs`);
writeFileSync(tmpMod, js, "utf8");

function referenceLowerBound(sorted, target, lo, hi) {
  let idx = lo;
  while (idx < hi && sorted[idx] < target) idx++;
  return idx;
}

function assertPartitionInvariant(sorted, target, lo, hi, idx, label) {
  assert.ok(
    Number.isInteger(idx) && idx >= lo && idx <= hi,
    `${label}: returned index ${idx} outside [${lo}, ${hi}]`
  );
  for (let j = lo; j < idx; j++) {
    assert.ok(sorted[j] < target, `${label}: sorted[${j}]=${sorted[j]} is not < ${target}`);
  }
  for (let j = idx; j < hi; j++) {
    assert.ok(sorted[j] >= target, `${label}: sorted[${j}]=${sorted[j]} is not >= ${target}`);
  }
}

function lcg(seed) {
  let s = BigInt(seed);
  return () => {
    s = (s * 6364136223846793005n + 1442695040888963407n) & ((1n << 64n) - 1n);
    return s;
  };
}

try {
  const { lowerBoundInterval } = await import(pathToFileURL(tmpMod).href);

  // 1. Adversarial duplicate cluster: MUST return leftmost occurrence!
  {
    const arr = [1n, 5n, 5n, 5n, 5n, 5n, 5n, 5n, 9n];
    const idx = lowerBoundInterval(arr, 5n, 0, arr.length);
    assert.equal(idx, 1, "must return first duplicate index 1");
    assertPartitionInvariant(arr, 5n, 0, arr.length, idx, "dup_cluster_full");

    // Sub-range starting inside duplicates
    const subIdx = lowerBoundInterval(arr, 5n, 3, 7);
    assert.equal(subIdx, 3, "must respect lo=3 inside duplicate cluster");
    assertPartitionInvariant(arr, 5n, 3, 7, subIdx, "dup_cluster_sub");
  }

  // 2. All identical elements
  {
    const arr = [42n, 42n, 42n, 42n, 42n, 42n];
    assert.equal(lowerBoundInterval(arr, 42n, 0, 6), 0);
    assert.equal(lowerBoundInterval(arr, 41n, 0, 6), 0);
    assert.equal(lowerBoundInterval(arr, 43n, 0, 6), 6);
    assert.equal(lowerBoundInterval(arr, 42n, 2, 5), 2);
  }

  // 3. Empty slice [k, k) at start, middle, end
  {
    const arr = [10n, 20n, 30n];
    assert.equal(lowerBoundInterval([], 0n, 0, 0), 0);
    assert.equal(lowerBoundInterval(arr, 15n, 0, 0), 0);
    assert.equal(lowerBoundInterval(arr, 15n, 2, 2), 2);
    assert.equal(lowerBoundInterval(arr, 15n, 3, 3), 3);
  }

  // 4. Extreme negative/positive 128-bit bigints
  {
    const huge = 10n ** 30n;
    const arr = [-huge, -huge, -1n, 0n, huge, huge];
    assert.equal(lowerBoundInterval(arr, -huge, 0, arr.length), 0);
    assert.equal(lowerBoundInterval(arr, huge, 0, arr.length), 4);
    assert.equal(lowerBoundInterval(arr, huge + 1n, 0, arr.length), 6);
  }

  // 5. Bounds validation
  assert.throws(() => lowerBoundInterval([1n, 2n], 1n, -1, 2), RangeError);
  assert.throws(() => lowerBoundInterval([1n, 2n], 1n, 0, 3), RangeError);
  assert.throws(() => lowerBoundInterval([1n, 2n], 1n, 2, 1), RangeError);
  assert.throws(() => lowerBoundInterval([1n, 2n], 1n, 0.5, 2), RangeError);

  // 6. 500 randomized property trials with heavy duplicates and arbitrary [lo, hi) slices
  const rand = lcg(20261206);
  for (let t = 0; t < 500; t++) {
    const len = Number(rand() % 40n);
    const arr = [];
    let cur = -100n;
    for (let i = 0; i < len; i++) {
      // Heavy duplicate bias: 50% chance delta is 0
      const delta = (rand() % 2n) === 0n ? 0n : rand() % 15n;
      cur += delta;
      arr.push(cur);
    }
    const frozenCopy = [...arr];
    const lo = len === 0 ? 0 : Number(rand() % BigInt(len + 1));
    const hi = lo + (len - lo === 0 ? 0 : Number(rand() % BigInt(len - lo + 1)));
    const target =
      len > 0 && (rand() % 3n) !== 0n
        ? arr[Number(rand() % BigInt(len))]
        : (rand() % 400n) - 150n;

    const actual = lowerBoundInterval(arr, target, lo, hi);
    const expected = referenceLowerBound(arr, target, lo, hi);
    assert.equal(actual, expected, `trial ${t}: expected ${expected}, got ${actual}`);
    assertPartitionInvariant(arr, target, lo, hi, actual, `trial_${t}`);
    assert.deepEqual(arr, frozenCopy, `trial ${t}: input array mutated`);
  }
} finally {
  try {
    unlinkSync(tmpMod);
  } catch {
    // ignore
  }
}
