/**
 * Content-addressed ProofCache (in-memory & disk-persisted under `.verifier/cache`).
 * Spec: local-agent-tool-architecture.md §1.2
 *
 * Key: SHA-256(anchorSha256 || checkHarnessSha256 || verifierEngineVersion)
 * Always bypassed when VERIFIER_EVAL_MODE=1.
 */

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export const VERIFIER_ENGINE_VERSION = "0.2.0";

export type CachedVerdictStatus =
  | "Verified"
  | "SoundnessLimited"
  | "IncompleteOrRefuted"
  | "PolicyRejected";

export interface ProofCacheEntry {
  readonly cacheKey: string;
  readonly status: CachedVerdictStatus;
  readonly proofSource: string;
  readonly axiomsUsed?: readonly string[];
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

export class DiskProofCache implements ProofCache {
  private readonly memory = new Map<string, ProofCacheEntry>();

  constructor(private readonly baseDir?: string) {}

  private resolveDir(): string {
    if (this.baseDir) return this.baseDir;
    if (process.env.VERIFIER_CACHE_DIR) return join(process.env.VERIFIER_CACHE_DIR, "proofs");
    return join(process.cwd(), ".verifier", "cache");
  }

  private filePath(cacheKey: string): string {
    const hex = cacheKey.replace(/^sha256:/, "").replace(/[^a-f0-9]/gi, "");
    return join(this.resolveDir(), `${hex}.json`);
  }

  async get(cacheKey: string): Promise<ProofCacheEntry | undefined> {
    if (process.env.VERIFIER_EVAL_MODE === "1") return undefined;
    const hit = this.memory.get(cacheKey);
    if (hit) return hit;
    try {
      const fp = this.filePath(cacheKey);
      if (!existsSync(fp)) return undefined;
      const parsed = JSON.parse(readFileSync(fp, "utf8")) as ProofCacheEntry;
      this.memory.set(cacheKey, parsed);
      return parsed;
    } catch {
      return undefined;
    }
  }

  async set(entry: ProofCacheEntry): Promise<void> {
    if (process.env.VERIFIER_EVAL_MODE === "1") return;
    this.memory.set(entry.cacheKey, entry);
    try {
      const dir = this.resolveDir();
      mkdirSync(dir, { recursive: true });
      writeFileSync(this.filePath(entry.cacheKey), JSON.stringify(entry, null, 2), "utf8");
    } catch {
      // non-fatal on read-only workspaces
    }
  }
}

export function buildCacheKey(
  anchorSha256: string,
  checkHarnessSha256: string,
  engineVersion: string = VERIFIER_ENGINE_VERSION
): string {
  const hex = createHash("sha256")
    .update(anchorSha256)
    .update("|")
    .update(checkHarnessSha256)
    .update("|")
    .update(engineVersion)
    .digest("hex");
  return `sha256:${hex}`;
}
