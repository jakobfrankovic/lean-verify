/**
 * CliLeanVerificationPlugin — VerificationEnginePlugin with bounded Lean-diagnostic repair loop.
 * Spec: cli-llm-lean-verification.md §3.3 & §4.1
 */

import type {
  CancellationToken,
  DeconstructedUnit,
  VerificationEnginePlugin,
  VerificationResult,
} from "../extraction/pluginBoundary.js";
import type { CliLlmProvider } from "../llm/cliLlmProvider.js";
import {
  extractUnsolvedGoals,
  type KernelCheckOutcome,
  type LeanKernelVerifier,
} from "./kernelVerifier.js";
import type { FormalSpecInput, LeanAnchorArtifact, MfoLeanAnchor } from "./mfoLeanAnchor.js";

export function buildInitialProofPrompt(
  artifact: LeanAnchorArtifact,
  spec?: string
): string {
  const theorems = (artifact.expectedTheorems ?? [])
    .map((t) => `- \`${t.name}\` : \`${t.signature}\``)
    .join("\n");

  return [
    "You are synthesizing a Lean 4 proof module (`Proof.lean`) against an immutable `Anchor.lean`.",
    "Rules:",
    "- Start with `import Anchor` and put all target theorems inside `namespace Proof` (`open Anchor`).",
    "- Do NOT use `sorry`, `axiom`, `unsafe`, `@[implemented_by]`, `@[extern]`, `elab`, `macro`, or `IO.Process`.",
    "- Return ONLY the complete Lean 4 module inside a single ```lean ... ``` fenced code block.",
    spec ? `\nTarget specification note:\n${spec}` : "",
    theorems ? `\nRequired theorem signatures (checked by Check.lean):\n${theorems}` : "",
    "\nRead-only `Anchor.lean`:\n```lean\n" + artifact.anchorSource + "```",
  ]
    .filter(Boolean)
    .join("\n");
}

export function buildRepairProofPrompt(
  artifact: LeanAnchorArtifact,
  previousProof: string,
  outcome: KernelCheckOutcome,
  round: number,
  maxRounds: number
): string {
  const diagLines = outcome.diagnostics
    .filter((d) => d.severity === "error" || d.message.includes("sorry"))
    .slice(0, 12)
    .map((d) => `[${d.file}:${d.line}:${d.column}] (${d.severity}) ${d.message}`)
    .join("\n");

  const axiomNote =
    outcome.unauthorizedAxioms.length > 0
      ? `\nUnauthorized axioms detected: ${outcome.unauthorizedAxioms.join(", ")} (remove all sorry / custom axioms).`
      : "";

  return [
    `Lean 4 kernel check failed (repair round ${round}/${maxRounds}). Fix Proof.lean and return the complete module in a single \`\`\`lean ... \`\`\` block.`,
    "Do NOT use `sorry`, `axiom`, `unsafe`, or metaprogramming escape hatches.",
    axiomNote,
    "\nLean diagnostics / unsolved goals:\n" + (diagLines || "(check failed)"),
    "\nPrevious failing `Proof.lean`:\n```lean\n" + previousProof + "\n```",
    "\nRead-only `Anchor.lean`:\n```lean\n" + artifact.anchorSource + "```",
  ]
    .filter(Boolean)
    .join("\n");
}

export class CliLeanVerificationPlugin implements VerificationEnginePlugin {
  public readonly engineId = "cli-llm-lean4";
  public readonly capabilities = ["contract-frame", "invariant-synth"] as const;

  constructor(
    private readonly llm: CliLlmProvider,
    private readonly anchor: MfoLeanAnchor,
    private readonly kernel: LeanKernelVerifier,
    private readonly maxRepairRounds = 3
  ) {}

  async verify(
    unit: DeconstructedUnit,
    token: CancellationToken,
    options?: {
      readonly obligations?: readonly string[];
      readonly formalSpec?: FormalSpecInput;
      readonly specText?: string;
    }
  ): Promise<VerificationResult> {
    if (token.isCancellationRequested) {
      return { status: "Unknown", obligationsDischarged: [], counterexamples: [] };
    }

    const obligations = options?.obligations ?? ["frame", "contract"];
    const artifact = this.anchor.emit(unit, obligations, options?.formalSpec);
    let prompt = buildInitialProofPrompt(artifact, options?.specText);

    for (let round = 1; round <= this.maxRepairRounds; round++) {
      if (token.isCancellationRequested) break;
      const synth = await this.llm.invoke(prompt, token);
      const outcome = await this.kernel.check(
        artifact,
        synth.leanModuleSource,
        unit.mfo,
        token
      );

      if (outcome.typechecked) {
        const status =
          outcome.triggeredMfoAssumptions.length > 0 ? "SoundnessLimited" : "Verified";
        return {
          status,
          obligationsDischarged: obligations,
          counterexamples: [],
        };
      }

      // Stop immediately on non-sorry unauthorized axioms or forbidden constructs
      const hasHardPolicyViolation = outcome.unauthorizedAxioms.some(
        (ax) => ax !== "sorryAx"
      );
      if (hasHardPolicyViolation) {
        return {
          status: "Unknown",
          obligationsDischarged: [],
          counterexamples: [],
        };
      }

      // Build repair prompt for next round
      void extractUnsolvedGoals(outcome.diagnostics, artifact, unit.mfo);
      prompt = buildRepairProofPrompt(
        artifact,
        synth.leanModuleSource,
        outcome,
        round,
        this.maxRepairRounds
      );
    }

    return {
      status: "Unknown",
      obligationsDischarged: [],
      counterexamples: [],
    };
  }
}
