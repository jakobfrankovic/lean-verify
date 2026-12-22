/**
 * Optional JEV description-check types.
 * JEV judges only whether a generated description matches the accepted Lean proof.
 * The JEV score is never a verification result.
 */

export interface JevCheckConfig {
  readonly enabled: boolean;
  /** Minimum JEV score on the 0–2 description-match scale. Default 1.5. */
  readonly threshold: number;
  /** Extra description regenerations after the first attempt. Default 2. */
  readonly maxDescriptionRetries: number;
  readonly timeoutMs: number;
  readonly baseUrl?: string;
  readonly apiKey?: string;
  readonly model?: string;
}

export interface CheckObligation {
  readonly obligation: string;
  readonly checkTheorem: string;
  readonly proofTheorem: string;
  readonly signature: string;
}

export interface AxiomAuditFacts {
  readonly axiomsUsed: readonly string[];
  readonly triggeredMfoAssumptions: readonly string[];
}

export interface ExtractedCheckFacts {
  readonly obligations: readonly CheckObligation[];
  readonly framePreservedDef?: string;
  readonly axiomAudit: AxiomAuditFacts;
  readonly checkLeanSource: string;
}

export interface JevScoreAnswer {
  readonly score: number;
  readonly confidence?: number;
}

export interface JevJudgeResult {
  readonly score: number;
  readonly model?: string;
  readonly raw?: unknown;
}

export interface JevClient {
  judgeDescriptionMatch(input: {
    readonly checkLean: string;
    readonly proofLean: string;
    readonly axiomAudit: AxiomAuditFacts;
    readonly description: string;
    readonly timeoutMs: number;
  }): Promise<JevJudgeResult>;
  /** Optional: score whether the proved description matches the wanted description. */
  scoreWantedMatch?(input: {
    readonly provedDescription: string;
    readonly wantedDescription: string;
    readonly timeoutMs: number;
  }): Promise<JevJudgeResult>;
}

export interface JevDescriptionCheck {
  readonly enabled: true;
  /** Always present after an accepted proof when JEV is enabled. */
  readonly description: string;
  /** JEV match score, or null when JEV could not be reached. */
  readonly score: number | null;
  readonly threshold: number;
  readonly matched: boolean | null;
  readonly attempts: number;
  readonly proofUnchanged: true;
  /** Explicitly not a kernel verdict. */
  readonly isVerificationResult: false;
  readonly error?: string;
}

export const DEFAULT_JEV_THRESHOLD = 1.5;
export const DEFAULT_JEV_MAX_DESCRIPTION_RETRIES = 2;
export const DEFAULT_JEV_TIMEOUT_MS = 30_000;
export const DEFAULT_TYPESAFE_BASE_URL = "https://api.typesafe.ai";
export const DEFAULT_LOCAL_JEV_BASE_URL = "http://127.0.0.1:8765";
export const DEFAULT_JEV_MODEL = "jev-latest";
