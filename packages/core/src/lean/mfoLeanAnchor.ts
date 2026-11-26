/**
 * Deterministic MFO → Anchor.lean / Check.lean emitter (stub).
 * Spec: cli-llm-lean-verification.md §2
 */

import type { DeconstructedUnit } from "../extraction/pluginBoundary.js";

export interface LeanAnchorArtifact {
  readonly anchorSource: string;
  readonly checkHarnessSource: string;
  readonly anchorSha256: string;
  /** Maps Anchor declaration/clause identifiers & MfoAssumptions.* → MFO.sourceMap keys */
  readonly provenanceIndex: Readonly<Record<string, string>>;
}

export interface MfoLeanAnchor {
  emit(unit: DeconstructedUnit, targetObligationIds: readonly string[]): LeanAnchorArtifact;
}

/**
 * Stub emitter — returns a placeholder artifact so types/tests compile.
 * TODO(lean): emit sorts, State, FramePreserved, Outcome, LoopStar, R_<sym>, MfoAssumptions.
 */
export class StubMfoLeanAnchor implements MfoLeanAnchor {
  emit(unit: DeconstructedUnit, targetObligationIds: readonly string[]): LeanAnchorArtifact {
    const sym = unit.mfo.displayName.replace(/[^A-Za-z0-9_]/g, "_");
    const obligations = targetObligationIds.length > 0 ? targetObligationIds : ["frame", "contract"];
    const anchorSource = [
      "-- TODO: StubMfoLeanAnchor — deterministic Anchor.lean not yet emitted",
      `namespace Anchor`,
      `-- symbol: ${unit.mfo.symbolId}`,
      `-- obligations: ${obligations.join(", ")}`,
      `end Anchor`,
      "",
    ].join("\n");

    const checkHarnessSource = [
      "-- TODO: StubMfoLeanAnchor — trusted Check.lean harness not yet emitted",
      "import Anchor",
      "import Proof",
      `-- pin theorems for ${sym}`,
      "",
    ].join("\n");

    // Stable stub digest (not cryptographic MFO pin yet)
    const anchorSha256 = stubSha256Hex(`${unit.mfo.symbolId}|${obligations.join(",")}`);

    return {
      anchorSource,
      checkHarnessSource,
      anchorSha256,
      provenanceIndex: {},
    };
  }
}

/** Minimal hex digest for scaffold smoke tests (replace with crypto.createHash in real emitter). */
function stubSha256Hex(payload: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < payload.length; i++) {
    h ^= payload.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  const hex = (h >>> 0).toString(16).padStart(8, "0");
  return (hex + hex + hex + hex + hex + hex + hex + hex).slice(0, 64);
}
