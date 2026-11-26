/**
 * Content-addressed ProofCache (stub).
 * Spec: local-agent-tool-architecture.md §1.2
 *
 * Key: SHA-256(anchorSha256 || checkHarnessSha256 || verifierEngineVersion)
 * TODO(cache): persist under <workspace>/.verifier/cache; bypass when VERIFIER_EVAL_MODE=1
 */

export const VERIFIER_ENGINE_VERSION = "0.1.0-scaffold";

export type CachedVerdictStatus =
  | "Verified"
  | "SoundnessLimited"
  | "IncompleteOrRefuted"
  | "PolicyRejected";

export interface ProofCacheEntry {
  readonly cacheKey: string;
  readonly status: CachedVerdictStatus;
  readonly proofSource: string;
  readonly storedAtIso: string;
}

export interface ProofCache {
  get(cacheKey: string): Promise<ProofCacheEntry | undefined>;
  set(entry: ProofCacheEntry): Promise<void>;
}

export class InMemoryProofCache implements ProofCache {
  private readonly store = new Map<string, ProofCacheEntry>();

  async get(cacheKey: string): Promise<ProofCacheEntry | undefined> {
    if (process.env.VERIFIER_EVAL_MODE === "1") return undefined;
    return this.store.get(cacheKey);
  }

  async set(entry: ProofCacheEntry): Promise<void> {
    if (process.env.VERIFIER_EVAL_MODE === "1") return;
    this.store.set(entry.cacheKey, entry);
  }
}

export function buildCacheKey(
  anchorSha256: string,
  checkHarnessSha256: string,
  engineVersion: string = VERIFIER_ENGINE_VERSION
): string {
  return `sha256-stub:${anchorSha256.slice(0, 16)}:${checkHarnessSha256.slice(0, 16)}:${engineVersion}`;
}
