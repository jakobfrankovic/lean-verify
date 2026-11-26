/**
 * CliLeanVerificationPlugin — VerificationEnginePlugin skeleton.
 * Spec: cli-llm-lean-verification.md §4.1
 */

import type {
  CancellationToken,
  DeconstructedUnit,
  VerificationEnginePlugin,
  VerificationResult,
} from "../extraction/pluginBoundary.js";
import type { CliLlmProvider } from "../llm/cliLlmProvider.js";
import type { LeanKernelVerifier } from "./kernelVerifier.js";
import type { MfoLeanAnchor } from "./mfoLeanAnchor.js";

export class CliLeanVerificationPlugin implements VerificationEnginePlugin {
  public readonly engineId = "cli-llm-lean4";
  public readonly capabilities = ["contract-frame", "invariant-synth"] as const;

  constructor(
    private readonly llm: CliLlmProvider,
    private readonly anchor: MfoLeanAnchor,
    private readonly kernel: LeanKernelVerifier,
    private readonly maxRepairRounds = 3
  ) {}

  async verify(unit: DeconstructedUnit, token: CancellationToken): Promise<VerificationResult> {
    // TODO: Emit Anchor+Check → synthesize Proof via llm → kernel.check + repair ≤ maxRepairRounds
    void this.llm;
    void this.anchor;
    void this.kernel;
    void this.maxRepairRounds;
    void unit;
    if (token.isCancellationRequested) {
      return { status: "Unknown", obligationsDischarged: [], counterexamples: [] };
    }
    return {
      status: "Unknown",
      obligationsDischarged: [],
      counterexamples: [],
    };
  }
}
