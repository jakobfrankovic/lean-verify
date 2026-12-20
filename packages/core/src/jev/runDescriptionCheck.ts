/**
 * After Lean accepts a proof, describe the accepted theorem and optionally ask JEV
 * whether that description matches the proof. Retries regenerate only the description.
 */

import type { KernelCheckOutcome } from "../lean/kernelVerifier.js";
import { extractCheckFacts } from "./checkObligations.js";
import { HttpJevClient, JevUnreachableError } from "./jevClient.js";
import { descriptionTiedToCheckedTheorem, generateProofDescription } from "./proofDescription.js";
import type { JevCheckConfig, JevClient, JevDescriptionCheck } from "./types.js";

export function isAcceptedKernelStatus(
  status: string
): status is "Verified" | "SoundnessLimited" {
  return status === "Verified" || status === "SoundnessLimited";
}

export async function runJevDescriptionCheck(input: {
  readonly status: string;
  readonly checkLeanSource: string;
  readonly anchorSource: string;
  readonly proofSource: string;
  readonly kernel: KernelCheckOutcome;
  readonly config: JevCheckConfig;
  readonly client?: JevClient;
}): Promise<JevDescriptionCheck | undefined> {
  if (!input.config.enabled) return undefined;
  if (!isAcceptedKernelStatus(input.status)) return undefined;

  const facts = extractCheckFacts({
    checkLeanSource: input.checkLeanSource,
    anchorSource: input.anchorSource,
    kernel: input.kernel,
  });

  const maxAttempts = 1 + input.config.maxDescriptionRetries;
  let description = generateProofDescription(facts, 0);
  let lastScore: number | null = null;
  let attempts = 0;
  const client = input.client ?? new HttpJevClient(input.config);

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    attempts = attempt + 1;
    description = generateProofDescription(facts, attempt);
    if (!descriptionTiedToCheckedTheorem(description, facts)) {
      description = generateProofDescription(facts, 0);
    }

    try {
      const judged = await client.judgeDescriptionMatch({
        checkLean: input.checkLeanSource,
        proofLean: input.proofSource,
        axiomAudit: facts.axiomAudit,
        description,
        timeoutMs: input.config.timeoutMs,
      });
      lastScore = judged.score;
      if (judged.score >= input.config.threshold) {
        return {
          enabled: true,
          description,
          score: judged.score,
          threshold: input.config.threshold,
          matched: true,
          attempts,
          proofUnchanged: true,
          isVerificationResult: false,
        };
      }
    } catch (err) {
      const message =
        err instanceof JevUnreachableError
          ? err.message
          : `JEV check is enabled but JEV is unreachable: ${err instanceof Error ? err.message : String(err)}. The Lean kernel status is unchanged; the JEV score is not a verification result.`;
      return {
        enabled: true,
        description,
        score: lastScore,
        threshold: input.config.threshold,
        matched: null,
        attempts,
        proofUnchanged: true,
        isVerificationResult: false,
        error: message,
      };
    }
  }

  return {
    enabled: true,
    description,
    score: lastScore,
    threshold: input.config.threshold,
    matched: lastScore !== null ? lastScore >= input.config.threshold : null,
    attempts,
    proofUnchanged: true,
    isVerificationResult: false,
  };
}
