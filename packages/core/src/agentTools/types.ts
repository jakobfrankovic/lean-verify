/**
 * Agent tool payload & goal-feedback interfaces.
 * Spec: local-agent-tool-architecture.md §4.1
 */

import type { SoundnessEnvelope, SourceSpan, SymbolId } from "../extraction/mathIr.js";
import type { KernelCheckOutcome } from "../lean/kernelVerifier.js";
import type { JevDescriptionCheck } from "../jev/types.js";
import type { ProofModeOutcome, VerificationMode } from "../modes/types.js";

export type ObligationKind = "frame" | "noUnhandledExn" | "termination" | "contract";

export interface UnitSelector {
  readonly file: string;
  readonly symbol?: string;
  readonly line?: number;
}

export interface ExtractAnchorInput extends UnitSelector {
  readonly obligations?: readonly ObligationKind[];
  readonly formalSpec?: { readonly pre?: string; readonly post: string };
}

export interface ExtractAnchorOutput {
  readonly anchorId: string;
  readonly symbolId: SymbolId;
  readonly lspEnriched: boolean;
  readonly soundness: SoundnessEnvelope;
  readonly mfoSummary: {
    readonly inputs: readonly string[];
    readonly reads: readonly string[];
    readonly writes: readonly string[];
    readonly loopIds: readonly string[];
    readonly clauseIds: readonly string[];
  };
  readonly anchorSource: string;
  readonly expectedTheorems: readonly { readonly name: string; readonly signature: string }[];
}

export interface CheckProofInput {
  readonly anchorId: string;
  readonly proofSource: string;
  readonly verificationMode?: VerificationMode;
  readonly wantedDescription?: string;
}

export interface LeanUnsolvedGoal {
  readonly theoremName?: string;
  readonly line: number;
  readonly column: number;
  readonly goalState: string;
  readonly mfoSpanKey?: string;
  readonly mappedSourceSpan?: SourceSpan;
}

export interface CheckProofOutput {
  readonly status: "Verified" | "SoundnessLimited" | "IncompleteOrRefuted" | "PolicyRejected";
  readonly anchorId: string;
  readonly cacheHit: boolean;
  readonly kernel: KernelCheckOutcome;
  readonly unsolvedGoals: readonly LeanUnsolvedGoal[];
  readonly summaryExported: boolean;
  /**
   * Present after Lean accepts the proof (Verified or SoundnessLimited).
   * Derived only from accepted Check.lean obligations and the axiom audit.
   */
  readonly provedDescription?: string;
  /** Present only when the optional JEV description check is enabled and Lean accepted the proof. */
  readonly jevCheck?: JevDescriptionCheck;
  /** Mode outcome: comparison, human stop, or auto-loop stop. Never a Verified result. */
  readonly proofMode?: ProofModeOutcome;
  /**
   * Absolute path of the markdown file written under `.verifier/descriptions/`
   * after Lean returned. Reopening this file is not a Verified result.
   */
  readonly descriptionFilePath?: string;
  /** Function name used in the saved description filename. */
  readonly descriptionFunctionName?: string;
  /** Run id used in the saved description filename. */
  readonly descriptionRunId?: string;
}

export interface VerifyUnitInput extends UnitSelector {
  readonly spec?: string;
  readonly formalSpec?: { readonly pre?: string; readonly post: string };
  readonly obligations?: readonly ObligationKind[];
  readonly maxRepairRounds?: number;
  readonly verificationMode?: VerificationMode;
  readonly wantedDescription?: string;
  readonly autoMaxRetries?: number;
}

export interface VerifyUnitOutput extends CheckProofOutput {
  readonly roundsUsed: number;
  readonly synthesizedProofSource?: string;
}

/** Deterministic CLI / MCP exit codes (local-agent-tool-architecture.md §3.2). */
export const ExitCode = {
  Verified: 0,
  SoundnessLimited: 2,
  IncompleteOrRefuted: 10,
  InputOrExtractionError: 11,
  SecurityOrPolicyViolation: 12,
} as const;

export type ExitCodeValue = (typeof ExitCode)[keyof typeof ExitCode];

export function exitCodeForStatus(status: CheckProofOutput["status"]): ExitCodeValue {
  switch (status) {
    case "Verified":
      return ExitCode.Verified;
    case "SoundnessLimited":
      return ExitCode.SoundnessLimited;
    case "PolicyRejected":
      return ExitCode.SecurityOrPolicyViolation;
    case "IncompleteOrRefuted":
    default:
      return ExitCode.IncompleteOrRefuted;
  }
}
