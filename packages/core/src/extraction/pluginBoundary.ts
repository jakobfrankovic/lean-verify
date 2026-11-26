/**
 * Plug-in boundary for interchangeable verification engines.
 * Spec: Project docs/mathematical-function-model.md §6
 */

import type {
  MathFunctionObject,
  SsaTerm,
  SourceSpan,
  StateFrame,
  SymbolId,
} from "./mathIr.js";

export interface RelationalSummary {
  readonly symbolId: SymbolId;
  readonly precondition: SsaTerm;
  readonly postRelation: SsaTerm;
  readonly verifiedFrame: StateFrame;
  readonly terminates: boolean;
}

export interface DeconstructedUnit {
  readonly mfo: MathFunctionObject;
  readonly calleeSummaries: ReadonlyMap<SymbolId, RelationalSummary>;
}

export interface CounterexampleTrace {
  readonly violatedProperty: string;
  readonly inputValuation: Readonly<Record<string, string>>;
  readonly preStateValuation: Readonly<Record<string, string>>;
  readonly executionSteps: readonly {
    readonly span: SourceSpan;
    readonly stateSnapshot: Readonly<Record<string, string>>;
  }[];
}

export interface VerificationResult {
  readonly status: "Verified" | "Refuted" | "Unknown" | "SoundnessLimited";
  readonly obligationsDischarged: readonly string[];
  readonly counterexamples: readonly CounterexampleTrace[];
  readonly synthesizedSummary?: RelationalSummary;
}

export interface VerificationEnginePlugin {
  readonly engineId: string;
  readonly capabilities: readonly (
    | "chc-smt"
    | "bounded-symexec"
    | "contract-frame"
    | "invariant-synth"
  )[];
  verify(
    unit: DeconstructedUnit,
    token: { readonly isCancellationRequested: boolean }
  ): Promise<VerificationResult>;
}

/** Cancellation token shape shared by CLI / MCP / vscode hosts (no vscode import). */
export interface CancellationToken {
  readonly isCancellationRequested: boolean;
  onCancellationRequested?(cb: () => void): unknown;
}
