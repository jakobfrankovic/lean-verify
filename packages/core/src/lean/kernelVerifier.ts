/**
 * Lean 4 kernel oracle (stub).
 * Spec: cli-llm-lean-verification.md §3
 *
 * TODO(lean):
 * - Prewarm Lake pool under ~/.cache/verifier/lake-pool
 * - Write ephemeral run-<uuid>/{Anchor,Proof,Check}.lean
 * - Reject metaprogramming escape hatches pre-kernel
 * - Invoke `lake env lean --json Check.lean` (shell: false)
 * - Parse SerialMessage diagnostics + #print axioms tiers
 */

import type { MathFunctionObject, SourceSpan } from "../extraction/mathIr.js";
import type { LeanAnchorArtifact } from "./mfoLeanAnchor.js";

export interface LeanDiagnosticMessage {
  readonly file: "Anchor.lean" | "Proof.lean" | "Check.lean";
  readonly line: number;
  readonly column: number;
  readonly severity: "error" | "warning" | "information";
  readonly message: string;
}

export interface KernelCheckOutcome {
  readonly typechecked: boolean;
  readonly diagnostics: readonly LeanDiagnosticMessage[];
  readonly axiomsUsed: readonly string[];
  readonly unauthorizedAxioms: readonly string[];
  readonly triggeredMfoAssumptions: readonly {
    readonly axiomName: string;
    readonly span?: SourceSpan;
  }[];
}

export interface LeanKernelVerifier {
  check(
    anchor: LeanAnchorArtifact,
    candidateProofSource: string,
    mfo: MathFunctionObject,
    token: { readonly isCancellationRequested: boolean }
  ): Promise<KernelCheckOutcome>;
}

/**
 * Stub: does not invoke Lean/Lake. Always returns IncompleteOrRefuted-shaped outcome.
 * Keeps CI green without Lean toolchain installed.
 */
export class StubLeanKernelVerifier implements LeanKernelVerifier {
  async check(
    anchor: LeanAnchorArtifact,
    candidateProofSource: string,
    mfo: MathFunctionObject,
    token: { readonly isCancellationRequested: boolean }
  ): Promise<KernelCheckOutcome> {
    void anchor;
    void candidateProofSource;
    void mfo;
    if (token.isCancellationRequested) {
      return {
        typechecked: false,
        diagnostics: [
          {
            file: "Proof.lean",
            line: 1,
            column: 1,
            severity: "error",
            message: "cancelled",
          },
        ],
        axiomsUsed: [],
        unauthorizedAxioms: [],
        triggeredMfoAssumptions: [],
      };
    }
    // TODO: real lake env lean --json Check.lean
    return {
      typechecked: false,
      diagnostics: [
        {
          file: "Check.lean",
          line: 1,
          column: 1,
          severity: "information",
          message:
            "TODO: StubLeanKernelVerifier — Lean/Lake not invoked in scaffold; install Lean later",
        },
      ],
      axiomsUsed: [],
      unauthorizedAxioms: [],
      triggeredMfoAssumptions: [],
    };
  }
}

/** Forbidden Lean escape hatches (pre-kernel scan). */
export const FORBIDDEN_LEAN_PATTERNS: readonly RegExp[] = [
  /@\[implemented_by\]/,
  /@\[extern\]/,
  /@\[csimp\]/,
  /\bunsafe\b/,
  /\belab\b/,
  /\bmacro\b/,
  /IO\.Process/,
];

export function scanForbiddenLean(proofSource: string): readonly string[] {
  const hits: string[] = [];
  for (const re of FORBIDDEN_LEAN_PATTERNS) {
    if (re.test(proofSource)) {
      hits.push(re.source);
    }
  }
  return hits;
}
