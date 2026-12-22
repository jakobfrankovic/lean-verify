/**
 * User-facing verification modes.
 * Lean remains the only source of a Verified result.
 */

export type VerificationMode = "current" | "human" | "auto";

export const DEFAULT_VERIFICATION_MODE: VerificationMode = "current";
export const DEFAULT_AUTO_MAX_RETRIES = 3;
export const DEFAULT_LOCAL_MATCH_THRESHOLD = 0.6;

export type AutoLoopStopReason =
  | "contractProved"
  | "proofFailed"
  | "unchanged"
  | "retryLimit"
  | "wantedMissing"
  | "rewriteFailed";

export interface ProofModeConfig {
  readonly mode: VerificationMode;
  readonly wantedDescription?: string;
  readonly autoMaxRetries: number;
  readonly localMatchThreshold: number;
}

export interface BehaviorComparison {
  readonly provedDescription: string;
  readonly wantedDescription: string;
  readonly jevCalled: boolean;
  readonly matchScore: number | null;
  readonly matchScale: "jev-0-2" | "local-0-1";
  readonly matched: boolean | null;
  /** Explicitly not a kernel verdict. */
  readonly isVerificationResult: false;
}

export interface AutoLoopTrace {
  readonly roundsUsed: number;
  readonly stopReason: AutoLoopStopReason;
  readonly lastProvedDescription?: string;
  readonly scores: readonly number[];
}

export interface ProofModeOutcome {
  readonly mode: VerificationMode;
  readonly wantedMissing: boolean;
  readonly awaitingUserDecision: boolean;
  readonly fallbackToCurrent: boolean;
  readonly message?: string;
  readonly wantedContract?: {
    readonly origin: "generated" | "provided";
    readonly pre?: string;
    readonly post: string;
    readonly status: import("../agentTools/types.js").CheckProofOutput["status"];
  };
  readonly comparison?: BehaviorComparison;
  readonly autoLoop?: AutoLoopTrace;
}

export interface SourceRewriteRequest {
  readonly filePath: string;
  readonly languageId: string;
  readonly currentSource: string;
  readonly functionSource: string;
  readonly wantedDescription: string;
  readonly provedDescription: string;
}

export interface SourceRewriter {
  rewrite(input: SourceRewriteRequest): Promise<string>;
}

export interface WantedMatchClient {
  scoreWantedMatch(input: {
    readonly provedDescription: string;
    readonly wantedDescription: string;
    readonly timeoutMs: number;
  }): Promise<{ readonly score: number }>;
}
