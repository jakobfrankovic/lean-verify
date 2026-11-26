/**
 * Transport-agnostic agent tool handlers (stubs).
 * Spec: local-agent-tool-architecture.md §2–§3
 *
 * Tools: extractLeanAnchor | checkLeanProof | verifyUnit
 */

import {
  ERR_RECURSIVE_SYNTHESIS_BLOCKED,
  isRecursiveSynthesisBlocked,
  type CliLlmProvider,
} from "../llm/cliLlmProvider.js";
import type { LeanKernelVerifier } from "../lean/kernelVerifier.js";
import { scanForbiddenLean } from "../lean/kernelVerifier.js";
import type { MfoLeanAnchor } from "../lean/mfoLeanAnchor.js";
import {
  asSymbolId,
  type MathFunctionObject,
  type SoundnessEnvelope,
} from "../extraction/mathIr.js";
import type {
  CheckProofInput,
  CheckProofOutput,
  ExtractAnchorInput,
  ExtractAnchorOutput,
  VerifyUnitInput,
  VerifyUnitOutput,
} from "./types.js";

export interface AgentToolDeps {
  readonly anchor: MfoLeanAnchor;
  readonly kernel: LeanKernelVerifier;
  readonly llm: CliLlmProvider;
  /** Optional override for tests — inject a prebuilt MFO without extraction. */
  readonly resolveMfo?: (input: ExtractAnchorInput) => Promise<MathFunctionObject>;
}

const anchorStore = new Map<
  string,
  { readonly artifact: ReturnType<MfoLeanAnchor["emit"]>; readonly mfo: MathFunctionObject }
>();

function emptySoundness(): SoundnessEnvelope {
  return { grade: "Exact", havocNodes: [], explicitAssumptions: [] };
}

function placeholderMfo(input: ExtractAnchorInput): MathFunctionObject {
  const name = input.symbol ?? `line_${input.line ?? 1}`;
  return {
    schemaVersion: "1.0",
    symbolId: asSymbolId(name),
    displayName: name,
    typeParams: [],
    arithmeticProfile: {
      languageId: "typescript",
      intOverflowMode: "unbounded",
      divByZeroMode: "Exn",
    },
    inputs: { params: [], captures: [] },
    frame: { reads: [], writes: [], allocations: [] },
    codomain: {
      returnSort: { kind: "Unit" },
      exceptionSort: { kind: "Unit" },
      mayDiverge: false,
    },
    behavior: { ssaBindings: [], loops: [], calls: [], transitions: [] },
    soundness: emptySoundness(),
    sourceMap: {},
  };
}

/**
 * Mode B step 1 — extract MFO + pin Anchor/Check under anchorId.
 * TODO: wire TreeSitterHost + GSSA lowerer + real MfoLeanAnchor.
 */
export async function extractLeanAnchor(
  input: ExtractAnchorInput,
  deps: AgentToolDeps
): Promise<ExtractAnchorOutput> {
  const mfo = deps.resolveMfo
    ? await deps.resolveMfo(input)
    : placeholderMfo(input);

  const obligations = input.obligations ?? ["frame", "contract"];
  const unit = { mfo, calleeSummaries: new Map() };
  const artifact = deps.anchor.emit(unit, obligations);
  const anchorId = `sha256:${artifact.anchorSha256}`;
  anchorStore.set(anchorId, { artifact, mfo });

  return {
    anchorId,
    symbolId: mfo.symbolId,
    lspEnriched: false,
    soundness: mfo.soundness,
    mfoSummary: {
      inputs: mfo.inputs.params.map((p) => p.originalName),
      reads: mfo.frame.reads.map((r) => r.kind),
      writes: mfo.frame.writes.map((w) => w.kind),
      loopIds: mfo.behavior.loops.map((l) => String(l.loopId)),
      clauseIds: mfo.behavior.transitions.map((t) => t.clauseId),
    },
    anchorSource: artifact.anchorSource,
    expectedTheorems: obligations.map((o) => ({
      name: `target_${o}`,
      signature: `-- TODO: theorem signature for obligation ${o}`,
    })),
  };
}

/**
 * Mode B step 2 — check Proof.lean against pinned Anchor/Check.
 * TODO: restore bytes from store; lake env lean --json; #print axioms.
 */
export async function checkLeanProof(
  input: CheckProofInput,
  deps: AgentToolDeps
): Promise<CheckProofOutput> {
  const pinned = anchorStore.get(input.anchorId);
  if (!pinned) {
    return {
      status: "IncompleteOrRefuted",
      anchorId: input.anchorId,
      cacheHit: false,
      kernel: {
        typechecked: false,
        diagnostics: [
          {
            file: "Check.lean",
            line: 1,
            column: 1,
            severity: "error",
            message: `unknown anchorId: ${input.anchorId}`,
          },
        ],
        axiomsUsed: [],
        unauthorizedAxioms: [],
        triggeredMfoAssumptions: [],
      },
      unsolvedGoals: [],
      summaryExported: false,
    };
  }

  const forbidden = scanForbiddenLean(input.proofSource);
  if (forbidden.length > 0) {
    return {
      status: "PolicyRejected",
      anchorId: input.anchorId,
      cacheHit: false,
      kernel: {
        typechecked: false,
        diagnostics: [
          {
            file: "Proof.lean",
            line: 1,
            column: 1,
            severity: "error",
            message: `forbidden Lean constructs: ${forbidden.join(", ")}`,
          },
        ],
        axiomsUsed: [],
        unauthorizedAxioms: forbidden,
        triggeredMfoAssumptions: [],
      },
      unsolvedGoals: [],
      summaryExported: false,
    };
  }

  const kernel = await deps.kernel.check(
    pinned.artifact,
    input.proofSource,
    pinned.mfo,
    { isCancellationRequested: false }
  );

  // Scaffold: kernel stub never typechecks → IncompleteOrRefuted
  const status: CheckProofOutput["status"] = kernel.typechecked
    ? kernel.triggeredMfoAssumptions.length > 0
      ? "SoundnessLimited"
      : kernel.unauthorizedAxioms.length > 0
        ? "PolicyRejected"
        : "Verified"
    : "IncompleteOrRefuted";

  return {
    status,
    anchorId: input.anchorId,
    cacheHit: false,
    kernel,
    unsolvedGoals: [],
    summaryExported: false,
  };
}

/**
 * Mode A — one-shot verify with recursion-guarded CLI-LLM repair loop.
 * TODO: full repair loop, ProofCache, single-flight lease.
 */
export async function verifyUnit(
  input: VerifyUnitInput,
  deps: AgentToolDeps
): Promise<VerifyUnitOutput> {
  if (isRecursiveSynthesisBlocked()) {
    return {
      status: "PolicyRejected",
      anchorId: "",
      cacheHit: false,
      kernel: {
        typechecked: false,
        diagnostics: [
          {
            file: "Proof.lean",
            line: 1,
            column: 1,
            severity: "error",
            message: ERR_RECURSIVE_SYNTHESIS_BLOCKED,
          },
        ],
        axiomsUsed: [],
        unauthorizedAxioms: [ERR_RECURSIVE_SYNTHESIS_BLOCKED],
        triggeredMfoAssumptions: [],
      },
      unsolvedGoals: [],
      summaryExported: false,
      roundsUsed: 0,
    };
  }

  const extracted = await extractLeanAnchor(input, deps);
  const synth = await deps.llm.invoke(
    `TODO verify_unit prompt for ${input.file}`,
    { isCancellationRequested: false }
  );
  const checked = await checkLeanProof(
    { anchorId: extracted.anchorId, proofSource: synth.leanModuleSource },
    deps
  );

  return {
    ...checked,
    roundsUsed: 1,
    synthesizedProofSource: synth.leanModuleSource,
  };
}
