/**
 * TypeSafe JEV / System One client.
 *
 * Current API (looked up before implementation):
 *   POST {base}/v1/systemone
 *   Authorization: Bearer $TYPESAFE_API_KEY
 *   Body: { model, state, questions }
 *   Default host: https://api.typesafe.ai
 *   Default model: jev-latest  (TYPESAFE_DEFAULT_MODEL)
 *   Local-compatible servers (e.g. local-jev) speak the same wire format on
 *   TYPESAFE_BASE_URL, commonly http://127.0.0.1:8765
 *
 * Score answers return `score` on the caller-defined ordered scale.
 */

import type { JevCheckConfig, JevClient, JevJudgeResult } from "./types.js";
import {
  DEFAULT_JEV_MODEL,
  DEFAULT_LOCAL_JEV_BASE_URL,
  DEFAULT_TYPESAFE_BASE_URL,
} from "./types.js";

export class JevUnreachableError extends Error {
  readonly code = "JEV_UNREACHABLE";
  constructor(message: string) {
    super(message);
    this.name = "JevUnreachableError";
  }
}

export const DESCRIPTION_MATCH_CRITERIA = [
  "The description contradicts the accepted Check.lean obligations or adds claims that were not proved.",
  "The description is incomplete or only loosely related to the accepted obligations.",
  "The description matches the accepted theorem, including precondition, postcondition, frame, and axiom-audit assumptions, and does not add extra claims.",
] as const;

export const WANTED_MATCH_CRITERIA = [
  "The proved description contradicts the wanted description.",
  "The proved description is only loosely related to the wanted description.",
  "The proved description is a close match for the wanted description.",
] as const;

function trimSlash(url: string): string {
  return url.replace(/\/+$/, "");
}

function systemOneUrl(baseUrl: string): string {
  const base = trimSlash(baseUrl);
  if (base.endsWith("/v1/systemone")) return base;
  if (base.endsWith("/v1")) return `${base}/systemone`;
  return `${base}/v1/systemone`;
}

async function probeLocalJev(timeoutMs: number): Promise<boolean> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), Math.min(timeoutMs, 800));
  try {
    const health = await fetch(`${DEFAULT_LOCAL_JEV_BASE_URL}/healthz`, {
      method: "GET",
      signal: controller.signal,
    });
    if (health.ok) return true;
  } catch {
    // try models next
  } finally {
    clearTimeout(timer);
  }

  const controller2 = new AbortController();
  const timer2 = setTimeout(() => controller2.abort(), Math.min(timeoutMs, 800));
  try {
    const models = await fetch(`${DEFAULT_LOCAL_JEV_BASE_URL}/v1/models`, {
      method: "GET",
      signal: controller2.signal,
    });
    return models.ok;
  } catch {
    return false;
  } finally {
    clearTimeout(timer2);
  }
}

export async function resolveJevEndpoint(
  config: JevCheckConfig
): Promise<{ readonly baseUrl: string; readonly apiKey?: string; readonly model: string }> {
  const model = config.model?.trim() || DEFAULT_JEV_MODEL;
  if (config.baseUrl?.trim()) {
    return { baseUrl: trimSlash(config.baseUrl.trim()), apiKey: config.apiKey, model };
  }
  if (await probeLocalJev(config.timeoutMs)) {
    return {
      baseUrl: DEFAULT_LOCAL_JEV_BASE_URL,
      apiKey: config.apiKey ?? "local",
      model,
    };
  }
  if (config.apiKey?.trim()) {
    return { baseUrl: DEFAULT_TYPESAFE_BASE_URL, apiKey: config.apiKey.trim(), model };
  }
  throw new JevUnreachableError(
    "JEV check is enabled but JEV is unreachable: TYPESAFE_API_KEY is not set and no local JEV server responded at http://127.0.0.1:8765. Set TYPESAFE_API_KEY (and optionally TYPESAFE_BASE_URL) or start a local System One server. The Lean kernel status is unchanged; the JEV score is not a verification result."
  );
}

export class HttpJevClient implements JevClient {
  constructor(private readonly config: JevCheckConfig) {}

  async judgeDescriptionMatch(input: {
    readonly checkLean: string;
    readonly proofLean: string;
    readonly axiomAudit: { readonly axiomsUsed: readonly string[]; readonly triggeredMfoAssumptions: readonly string[] };
    readonly description: string;
    readonly timeoutMs: number;
  }): Promise<JevJudgeResult> {
    const endpoint = await resolveJevEndpoint(this.config);
    const url = systemOneUrl(endpoint.baseUrl);
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    if (endpoint.apiKey) {
      headers.Authorization = `Bearer ${endpoint.apiKey}`;
    }

    const body = {
      model: endpoint.model,
      state: {
        scope:
          "Judge only whether `description` matches the accepted Lean proof as stated by `check_lean` and `axiom_audit`. Do not judge whether the proof matches any user intent, source comment, or informal specification.",
        check_lean: input.checkLean,
        axiom_audit: input.axiomAudit,
        accepted_proof_lean: input.proofLean,
        description: input.description,
      },
      questions: {
        description_match: {
          type: "score",
          instructions:
            "How well does `description` match the theorem accepted by `check_lean` and the `axiom_audit`, without adding claims that were not proved? Ignore whether the proof matches the user's intent.",
          criteria: [...DESCRIPTION_MATCH_CRITERIA],
        },
      },
    };

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), input.timeoutMs);
    let response: Response;
    try {
      response = await fetch(url, {
        method: "POST",
        headers,
        body: JSON.stringify(body),
        signal: controller.signal,
      });
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      throw new JevUnreachableError(
        `JEV check is enabled but JEV is unreachable at ${url}: ${detail}. The Lean kernel status is unchanged; the JEV score is not a verification result.`
      );
    } finally {
      clearTimeout(timer);
    }

    const text = await response.text();
    if (!response.ok) {
      throw new JevUnreachableError(
        `JEV check is enabled but JEV returned HTTP ${response.status} from ${url}: ${text.slice(0, 400)}. The Lean kernel status is unchanged; the JEV score is not a verification result.`
      );
    }

    let parsed: {
      model?: string;
      answers?: { description_match?: { type?: string; score?: number } };
    };
    try {
      parsed = JSON.parse(text) as typeof parsed;
    } catch {
      throw new JevUnreachableError(
        `JEV check is enabled but JEV returned a non-JSON response from ${url}. The Lean kernel status is unchanged; the JEV score is not a verification result.`
      );
    }

    const score = parsed.answers?.description_match?.score;
    if (typeof score !== "number" || !Number.isFinite(score)) {
      throw new JevUnreachableError(
        `JEV check is enabled but JEV did not return a numeric description_match score. The Lean kernel status is unchanged; the JEV score is not a verification result.`
      );
    }

    return { score, model: parsed.model, raw: parsed };
  }

  async scoreWantedMatch(input: {
    readonly provedDescription: string;
    readonly wantedDescription: string;
    readonly timeoutMs: number;
  }): Promise<JevJudgeResult> {
    const endpoint = await resolveJevEndpoint(this.config);
    const url = systemOneUrl(endpoint.baseUrl);
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    if (endpoint.apiKey) {
      headers.Authorization = `Bearer ${endpoint.apiKey}`;
    }

    const body = {
      model: endpoint.model,
      state: {
        scope:
          "Judge only whether `proved_description` matches `wanted_description`. The proved description comes from accepted Check.lean obligations and the axiom audit. A high score is not a Lean Verified result.",
        proved_description: input.provedDescription,
        wanted_description: input.wantedDescription,
      },
      questions: {
        wanted_match: {
          type: "score",
          instructions:
            "How closely does `proved_description` match `wanted_description`? Ignore whether you personally would call the code verified.",
          criteria: [...WANTED_MATCH_CRITERIA],
        },
      },
    };

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), input.timeoutMs);
    let response: Response;
    try {
      response = await fetch(url, {
        method: "POST",
        headers,
        body: JSON.stringify(body),
        signal: controller.signal,
      });
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      throw new JevUnreachableError(
        `JEV check is enabled but JEV is unreachable at ${url}: ${detail}. The Lean kernel status is unchanged; the JEV score is not a verification result.`
      );
    } finally {
      clearTimeout(timer);
    }

    const text = await response.text();
    if (!response.ok) {
      throw new JevUnreachableError(
        `JEV check is enabled but JEV returned HTTP ${response.status} from ${url}: ${text.slice(0, 400)}. The Lean kernel status is unchanged; the JEV score is not a verification result.`
      );
    }

    let parsed: {
      model?: string;
      answers?: { wanted_match?: { type?: string; score?: number } };
    };
    try {
      parsed = JSON.parse(text) as typeof parsed;
    } catch {
      throw new JevUnreachableError(
        `JEV check is enabled but JEV returned a non-JSON response from ${url}. The Lean kernel status is unchanged; the JEV score is not a verification result.`
      );
    }

    const score = parsed.answers?.wanted_match?.score;
    if (typeof score !== "number" || !Number.isFinite(score)) {
      throw new JevUnreachableError(
        `JEV check is enabled but JEV did not return a numeric wanted_match score. The Lean kernel status is unchanged; the JEV score is not a verification result.`
      );
    }

    return { score, model: parsed.model, raw: parsed };
  }
}
