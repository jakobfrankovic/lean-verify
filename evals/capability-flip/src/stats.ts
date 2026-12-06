/**
 * Exact statistical tests for the Stage 0 Capability-Flip Benchmark (§4.1):
 * - Exact Fisher's test (one-sided & two-sided) on 2x2 table (kT/nT vs kB/nB)
 * - 95% Clopper-Pearson upper bound on baseline failure rate
 * - Conservative exact binomial test against that upper bound
 */

import type { FisherStats } from "./types.js";

function logFactorial(n: number): number {
  let acc = 0;
  for (let i = 2; i <= n; i++) acc += Math.log(i);
  return acc;
}

function logChoose(n: number, k: number): number {
  if (k < 0 || k > n) return -Infinity;
  return logFactorial(n) - logFactorial(k) - logFactorial(n - k);
}

/** Hypergeometric PMF P(X = x) for drawing x successes in n1 draws from N = n1+n2 with K = k1+k2 total successes. */
function hypergeomPmf(x: number, n1: number, n2: number, K: number): number {
  const N = n1 + n2;
  if (x < Math.max(0, K - n2) || x > Math.min(n1, K)) return 0;
  const logP = logChoose(n1, x) + logChoose(n2, K - x) - logChoose(N, K);
  return Math.exp(logP);
}

/** Exact one-sided and two-sided Fisher's exact test for treatment (kT/nT) > baseline (kB/nB). */
export function fisherExactTest(
  kTreatment: number,
  nTreatment: number,
  kBaseline: number,
  nBaseline: number
): { readonly oneSided: number; readonly twoSided: number } {
  const K = kTreatment + kBaseline;
  const minX = Math.max(0, K - nBaseline);
  const maxX = Math.min(nTreatment, K);

  const pObs = hypergeomPmf(kTreatment, nTreatment, nBaseline, K);

  let oneSided = 0;
  let twoSided = 0;
  for (let x = minX; x <= maxX; x++) {
    const p = hypergeomPmf(x, nTreatment, nBaseline, K);
    if (x >= kTreatment) {
      oneSided += p;
    }
    if (p <= pObs + 1e-12) {
      twoSided += p;
    }
  }
  return {
    oneSided: Math.min(1, oneSided),
    twoSided: Math.min(1, twoSided),
  };
}

/** 95% one-sided Clopper-Pearson upper bound for k=0/n (general beta-quantile fallback for k>0). */
export function clopperPearsonUpper95(k: number, n: number, alpha = 0.05): number {
  if (n <= 0) return 1;
  if (k >= n) return 1;
  if (k === 0) {
    return 1 - Math.pow(alpha, 1 / n);
  }
  // Binary search p in [0, 1] such that P(Bin(n, p) <= k) = alpha
  let lo = k / n;
  let hi = 1;
  for (let iter = 0; iter < 60; iter++) {
    const mid = (lo + hi) / 2;
    let cdf = 0;
    for (let j = 0; j <= k; j++) {
      cdf += Math.exp(logChoose(n, j) + j * Math.log(mid) + (n - j) * Math.log(1 - mid));
    }
    if (cdf > alpha) lo = mid;
    else hi = mid;
  }
  return hi;
}

/** Exact upper-tail binomial p-value P(Bin(n, p0) >= k). */
export function binomialUpperTail(k: number, n: number, p0: number): number {
  if (k <= 0) return 1;
  if (k > n) return 0;
  if (p0 <= 0) return 0;
  if (p0 >= 1) return 1;
  let sum = 0;
  for (let j = k; j <= n; j++) {
    sum += Math.exp(logChoose(n, j) + j * Math.log(p0) + (n - j) * Math.log(1 - p0));
  }
  return Math.min(1, sum);
}

export function computeCapabilityFlipStats(
  kTreatment: number,
  nTreatment: number,
  kBaseline: number,
  nBaseline: number
): FisherStats {
  const fisher = fisherExactTest(kTreatment, nTreatment, kBaseline, nBaseline);
  const cpUpper = clopperPearsonUpper95(kBaseline, nBaseline, 0.05);
  const conservativeBinom = binomialUpperTail(kTreatment, nTreatment, cpUpper);
  return {
    kTreatment,
    nTreatment,
    kBaseline,
    nBaseline,
    oneSidedPValue: Number(fisher.oneSided.toFixed(6)),
    twoSidedPValue: Number(fisher.twoSided.toFixed(6)),
    clopperPearsonBaselineUpper95: Number(cpUpper.toFixed(6)),
    conservativeBinomialPValue: Number(conservativeBinom.toFixed(6)),
    statisticallySignificantTwoSided: fisher.twoSided < 0.05,
    flagshipFlip: kBaseline === 0 && nBaseline >= 10 && kTreatment >= 7 && fisher.twoSided < 0.01,
  };
}
