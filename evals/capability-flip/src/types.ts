/**
 * Types for the Stage 0 Capability-Flip (0/10 → Solved) benchmark harness.
 * Aligned with Project docs/formal-coding-benchmark.md §4.1.
 */

export type ProblemLanguage = "typescript" | "python";

export type ArmKind = "C0_weak_baseline" | "R1_strong_reference" | "T1_weak_lean_verify";

export interface CapabilityFlipProblemMeta {
  readonly id: string;
  readonly title: string;
  readonly language: ProblemLanguage;
  readonly targetFile: string;
  readonly targetSymbol: string;
  readonly obligations: readonly ("frame" | "noUnhandledExn" | "termination" | "contract")[];
  readonly formalSpec?: {
    readonly pre?: string;
    readonly post: string;
  };
  readonly visibleTestFile: string;
  readonly oracleFile: string;
  readonly referenceSolutionFile: string;
}

export interface LoadedProblem {
  readonly meta: CapabilityFlipProblemMeta;
  readonly rootDir: string;
  readonly promptText: string;
  readonly workspaceFiles: Readonly<Record<string, string>>;
  readonly contextSha256: string;
}

export interface OracleRunResult {
  readonly passed: boolean;
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly durationMs: number;
}

export interface TrialRecord {
  readonly problemId: string;
  readonly arm: ArmKind;
  readonly trialIndex: number;
  readonly model: string;
  readonly contextSha256: string;
  readonly visiblePassed: boolean;
  readonly oraclePassed: boolean;
  readonly leanVerifyRounds?: number;
  readonly leanFinalStatus?: string;
  readonly durationMs: number;
  readonly error?: string;
}

export interface FisherStats {
  readonly kTreatment: number;
  readonly nTreatment: number;
  readonly kBaseline: number;
  readonly nBaseline: number;
  readonly oneSidedPValue: number;
  readonly twoSidedPValue: number;
  readonly clopperPearsonBaselineUpper95: number;
  readonly conservativeBinomialPValue: number;
  readonly statisticallySignificantTwoSided: boolean;
  readonly flagshipFlip: boolean;
}

export interface ProblemFlipReport {
  readonly problemId: string;
  readonly title: string;
  readonly language: ProblemLanguage;
  readonly contextSha256: string;
  readonly contextHashParityVerified: boolean;
  readonly c0Passes: number;
  readonly c0Trials: number;
  readonly qualifiedZeroBaseline: boolean;
  readonly r1Passes: number;
  readonly r1Trials: number;
  readonly strongSolvable: boolean;
  readonly t1Passes: number;
  readonly t1Trials: number;
  readonly fisher: FisherStats;
  readonly trials: readonly TrialRecord[];
}

export interface BenchmarkReport {
  readonly schemaVersion: "1.0";
  readonly mode: "capability-flip";
  readonly generatedAtIso: string;
  readonly provider: string;
  readonly weakModel: string;
  readonly strongModel: string;
  readonly trialsPerArm: number;
  readonly enforceContextHash: boolean;
  readonly problems: readonly ProblemFlipReport[];
}
