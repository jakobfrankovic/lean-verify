/**
 * Resolve verification mode, wanted description, and auto-loop limits.
 * Default mode is current behavior.
 */

import {
  DEFAULT_AUTO_MAX_RETRIES,
  DEFAULT_LOCAL_MATCH_THRESHOLD,
  DEFAULT_VERIFICATION_MODE,
  type ProofModeConfig,
  type VerificationMode,
} from "./types.js";

export function parseVerificationMode(raw: string | undefined): VerificationMode {
  const value = (raw ?? "").trim().toLowerCase();
  if (!value) return DEFAULT_VERIFICATION_MODE;
  if (value === "current" || value === "prove" || value === "1") return "current";
  if (
    value === "human" ||
    value === "human-in-the-loop" ||
    value === "hitl" ||
    value === "2"
  ) {
    return "human";
  }
  if (value === "auto" || value === "auto-loop" || value === "3") return "auto";
  throw new Error(
    `Unknown verification mode "${raw}". Use current, human, or auto.`
  );
}

export function proofModeConfigFromEnv(
  env: NodeJS.ProcessEnv = process.env,
  overrides: Partial<ProofModeConfig> = {}
): ProofModeConfig {
  const mode = overrides.mode ?? parseVerificationMode(env.VERIFIER_MODE);
  const wantedRaw =
    overrides.wantedDescription ?? env.VERIFIER_WANTED_DESCRIPTION ?? env.VERIFIER_WANTED;
  const wantedDescription = wantedRaw?.trim() ? wantedRaw.trim() : undefined;
  const retriesRaw =
    overrides.autoMaxRetries ??
    Number(env.VERIFIER_AUTO_MAX_RETRIES ?? DEFAULT_AUTO_MAX_RETRIES);
  const localRaw =
    overrides.localMatchThreshold ??
    Number(env.VERIFIER_LOCAL_MATCH_THRESHOLD ?? DEFAULT_LOCAL_MATCH_THRESHOLD);

  return {
    mode,
    wantedDescription,
    autoMaxRetries: Number.isFinite(retriesRaw)
      ? Math.max(0, Math.min(Math.floor(retriesRaw), 8))
      : DEFAULT_AUTO_MAX_RETRIES,
    localMatchThreshold: Number.isFinite(localRaw)
      ? localRaw
      : DEFAULT_LOCAL_MATCH_THRESHOLD,
  };
}

export function wantedDescriptionOrUndefined(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}
