/**
 * Resolve optional JEV settings from CLI/env/explicit config. Default is off.
 */

import type { JevCheckConfig } from "./types.js";
import {
  DEFAULT_JEV_MAX_DESCRIPTION_RETRIES,
  DEFAULT_JEV_THRESHOLD,
  DEFAULT_JEV_TIMEOUT_MS,
} from "./types.js";

function envFlagEnabled(value: string | undefined): boolean {
  if (!value) return false;
  return /^(1|true|yes|on)$/i.test(value.trim());
}

export function jevConfigFromEnv(
  env: NodeJS.ProcessEnv = process.env,
  overrides: Partial<JevCheckConfig> = {}
): JevCheckConfig {
  const enabled = overrides.enabled ?? envFlagEnabled(env.VERIFIER_JEV_ENABLED);
  const thresholdRaw = overrides.threshold ?? Number(env.VERIFIER_JEV_THRESHOLD ?? DEFAULT_JEV_THRESHOLD);
  const retriesRaw =
    overrides.maxDescriptionRetries ??
    Number(env.VERIFIER_JEV_MAX_RETRIES ?? DEFAULT_JEV_MAX_DESCRIPTION_RETRIES);
  const timeoutRaw = overrides.timeoutMs ?? Number(env.VERIFIER_JEV_TIMEOUT_MS ?? DEFAULT_JEV_TIMEOUT_MS);

  return {
    enabled,
    threshold: Number.isFinite(thresholdRaw) ? thresholdRaw : DEFAULT_JEV_THRESHOLD,
    maxDescriptionRetries: Number.isFinite(retriesRaw)
      ? Math.max(0, Math.min(Math.floor(retriesRaw), 5))
      : DEFAULT_JEV_MAX_DESCRIPTION_RETRIES,
    timeoutMs: Number.isFinite(timeoutRaw) ? Math.max(1_000, timeoutRaw) : DEFAULT_JEV_TIMEOUT_MS,
    baseUrl: overrides.baseUrl ?? (env.TYPESAFE_BASE_URL?.trim() || undefined),
    apiKey: overrides.apiKey ?? (env.TYPESAFE_API_KEY?.trim() || undefined),
    model: overrides.model ?? (env.TYPESAFE_DEFAULT_MODEL?.trim() || undefined),
  };
}
