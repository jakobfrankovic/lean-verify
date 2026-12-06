/**
 * Canonical context_sha256 computation & byte-identical parity enforcement.
 * Ensures C0 (weak baseline), R1 (strong reference), and T1 (weak + lean-verify)
 * receive byte-identical prompt + workspace bundles.
 */

import { createHash } from "node:crypto";
import type { ArmKind } from "./types.js";

function normalizeNewlines(s: string): string {
  return s.replace(/\r\n/g, "\n");
}

/**
 * Compute deterministic SHA-256 over prompt text + sorted workspace files.
 * Oracle files are NEVER included.
 */
export function computeContextSha256(
  promptText: string,
  workspaceFiles: Readonly<Record<string, string>>
): string {
  const hash = createHash("sha256");
  hash.update("PROMPT\n");
  hash.update(normalizeNewlines(promptText));
  hash.update("\n---WORKSPACE---\n");

  const sortedPaths = Object.keys(workspaceFiles).sort();
  for (const relPath of sortedPaths) {
    hash.update(`FILE:${relPath}\n`);
    hash.update(normalizeNewlines(workspaceFiles[relPath]!));
    hash.update("\n---ENDFILE---\n");
  }
  return hash.digest("hex");
}

/** Hard assertion enforcing byte-identical context parity across arms. */
export function assertIdenticalContextHash(
  expectedSha256: string,
  actualSha256: string,
  arm: ArmKind
): void {
  if (expectedSha256 !== actualSha256) {
    throw new Error(
      `CONTEXT PARITY VIOLATION on arm ${arm}: expected context_sha256=${expectedSha256}, got ${actualSha256}`
    );
  }
}
