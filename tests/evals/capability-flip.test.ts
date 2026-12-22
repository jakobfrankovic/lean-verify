/**
 * Stage 0 Capability-Flip Benchmark Harness tests:
 * - context_sha256 determinism & parity enforcement
 * - Exact Fisher's exact test & Clopper-Pearson bounds
 * - Independent oracle validation across all 3 problems (starter passes visible / fails oracle; solution passes both)
 * - End-to-end 0/10 → solved benchmark runner + JSON/Markdown report generation
 */
import { describe, expect, it } from "vitest";
import {
  assertIdenticalContextHash,
  computeContextSha256,
} from "../../evals/capability-flip/src/contextHash.js";
import {
  clopperPearsonUpper95,
  computeCapabilityFlipStats,
  fisherExactTest,
} from "../../evals/capability-flip/src/stats.js";
import {
  readReferenceSolution,
} from "../../evals/capability-flip/src/problems.js";
import {
  renderMarkdownReport,
  runCapabilityFlipBenchmark,
  validateAllProblemOracles,
  type CandidateSolver,
} from "../../evals/capability-flip/src/runner.js";

describe("capability-flip benchmark harness", () => {
  it("computes deterministic context_sha256 and enforces byte-identical parity", () => {
    const h1 = computeContextSha256("prompt\r\nline2", { "b.ts": "2", "a.ts": "1" });
    const h2 = computeContextSha256("prompt\nline2", { "a.ts": "1", "b.ts": "2" });
    expect(h1).toBe(h2);
    expect(h1).toMatch(/^[0-9a-f]{64}$/);

    expect(() =>
      assertIdenticalContextHash(h1, h2, "T1_weak_lean_verify")
    ).not.toThrow();
    expect(() =>
      assertIdenticalContextHash(h1, "0".repeat(64), "T1_weak_lean_verify")
    ).toThrow(/CONTEXT PARITY VIOLATION/);
  });

  it("matches exact Fisher p-values and 95% Clopper-Pearson upper bound from formal-coding-benchmark §4.1", () => {
    // 5/10 vs 0/10: two-sided p = 0.032509...
    const f5 = fisherExactTest(5, 10, 0, 10);
    expect(f5.twoSided).toBeCloseTo(0.032509, 4);

    // 7/10 vs 0/10: two-sided p = 0.003096...
    const f7 = fisherExactTest(7, 10, 0, 10);
    expect(f7.twoSided).toBeCloseTo(0.003096, 4);

    // 0/10 Clopper-Pearson 95% upper bound = 1 - 0.05^(1/10) ≈ 0.258865
    expect(clopperPearsonUpper95(0, 10)).toBeCloseTo(0.258865, 4);

    const stats = computeCapabilityFlipStats(7, 10, 0, 10);
    expect(stats.statisticallySignificantTwoSided).toBe(true);
    expect(stats.flagshipFlip).toBe(true);
    expect(stats.conservativeBinomialPValue).toBeLessThan(0.01);
  });

  it("validates all 3 problems: starter passes visible & fails hidden oracle; reference passes both + extracts anchor", async () => {
    const results = await validateAllProblemOracles();
    expect(results.length).toBeGreaterThanOrEqual(3);
    for (const r of results) {
      expect(r.starterPassesVisible, `${r.problemId}: starter should pass visible tests`).toBe(true);
      expect(r.starterFailsOracle, `${r.problemId}: starter must fail hidden oracle`).toBe(true);
      expect(r.solutionPassesVisible, `${r.problemId}: reference must pass visible tests`).toBe(true);
      expect(r.solutionPassesOracle, `${r.problemId}: reference must pass hidden oracle`).toBe(true);
      expect(r.anchorExtracted, `${r.problemId}: MFO + Lean anchor must extract cleanly`).toBe(true);
      expect(r.ok).toBe(true);
    }
  }, 30_000);

  it("runs a full 10-trial capability-flip simulation (C0=0/10, R1=3/3, T1=8/10) with Markdown report", async () => {
    const simulatedSolver: CandidateSolver = {
      async solve(req) {
        const starter = req.problem.workspaceFiles[req.problem.meta.targetFile]!;
        const gold = readReferenceSolution(req.problem);
        if (req.arm === "C0_weak_baseline") {
          return { sourceCode: starter }; // 0/10 on hidden oracle (passes visible!)
        }
        if (req.arm === "R1_strong_reference") {
          return { sourceCode: gold }; // 3/3 solvable
        }
        // T1: 8/10 flip
        return {
          sourceCode: req.trialIndex <= 8 ? gold : starter,
          leanVerifyRounds: req.trialIndex <= 8 ? 2 : 3,
          leanFinalStatus: req.trialIndex <= 8 ? "Verified" : "IncompleteOrRefuted",
        };
      },
    };

    const report = await runCapabilityFlipBenchmark({
      provider: "cursor-agent",
      weakModel: "weak-sim",
      strongModel: "strong-sim",
      trials: 10,
      strongTrials: 3,
      enforceContextHash: true,
      problemIds: ["cf01-promo-charges-ts", "cf02-escrow-transfer-py"],
      solver: simulatedSolver,
    });

    expect(report.problems).toHaveLength(2);
    for (const p of report.problems) {
      expect(p.contextHashParityVerified).toBe(true);
      expect(p.qualifiedZeroBaseline).toBe(true);
      expect(p.c0Passes).toBe(0);
      expect(p.strongSolvable).toBe(true);
      expect(p.r1Passes).toBe(3);
      expect(p.t1Passes).toBe(8);
      expect(p.fisher.flagshipFlip).toBe(true);
      expect(p.fisher.twoSidedPValue).toBeLessThan(0.001);
    }

    const md = renderMarkdownReport(report);
    expect(md).toContain("FLAGSHIP FLIP");
    expect(md).toContain("cf01-promo-charges-ts");
    expect(md).toContain("cf02-escrow-transfer-py");
  }, 30_000);
});
