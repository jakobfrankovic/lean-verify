/**
 * Transport-agnostic agent tool handlers (Mode A verify_unit & Mode B extract_lean_anchor + check_lean_proof).
 * Spec: local-agent-tool-architecture.md §2–§3
 */

import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import {
  DiskProofCache,
  buildCacheKey,
  type ProofCache,
} from "../cache/proofCache.js";
import {
  asSymbolId,
  type MathFunctionObject,
  type SoundnessEnvelope,
} from "../extraction/mathIr.js";
import {
  HeadlessNoopEnricher,
  extractMfoFromFile,
  type SemanticEnricherPort,
} from "../extraction/treeSitterHost.js";
import {
  buildInitialProofPrompt,
  buildRepairProofPrompt,
} from "../lean/cliLeanPlugin.js";
import {
  extractUnsolvedGoals,
  scanForbiddenLean,
  type LeanKernelVerifier,
} from "../lean/kernelVerifier.js";
import {
  DiskAnchorStore,
  type MfoLeanAnchor,
} from "../lean/mfoLeanAnchor.js";
import {
  ERR_RECURSIVE_SYNTHESIS_BLOCKED,
  isRecursiveSynthesisBlocked,
  type CliLlmProvider,
} from "../llm/cliLlmProvider.js";
import { extractCheckFacts } from "../jev/checkObligations.js";
import { jevConfigFromEnv } from "../jev/config.js";
import { generateProofDescription } from "../jev/proofDescription.js";
import { isAcceptedKernelStatus, runJevDescriptionCheck } from "../jev/runDescriptionCheck.js";
import type { JevCheckConfig, JevClient, JevDescriptionCheck } from "../jev/types.js";
import { applyProofModesToVerify } from "../modes/applyModes.js";
import { wantedDescriptionOrUndefined } from "../modes/config.js";
import type { ProofModeConfig, SourceRewriter, WantedMatchClient } from "../modes/types.js";
import {
  newDescriptionRunId,
  persistProofDescriptions,
} from "../descriptions/persist.js";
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
  readonly workspaceRoot?: string;
  readonly anchorStore?: DiskAnchorStore;
  readonly proofCache?: ProofCache;
  readonly enricher?: SemanticEnricherPort;
  /** Optional override for tests — inject a prebuilt MFO without filesystem extraction. */
  readonly resolveMfo?: (input: ExtractAnchorInput) => Promise<MathFunctionObject>;
  /** Optional JEV description check. Default off; omitted means env/default-off. */
  readonly jev?: JevCheckConfig;
  /** Test seam for the JEV System One client. */
  readonly jevClient?: JevClient;
  /** Verification mode, wanted description, and auto-loop limits. Default: current. */
  readonly proofMode?: ProofModeConfig;
  /** Test seam for auto-loop source rewrites. */
  readonly sourceRewriter?: SourceRewriter;
  /** Test seam for wanted-description matching. JEV is used only when enabled. */
  readonly wantedMatchClient?: WantedMatchClient;
  /**
   * When true, checkLeanProof does not write a description file.
   * verifyUnit sets this so one verify run writes one file after modes finish.
   */
  readonly skipDescriptionPersist?: boolean;
}

function resolveJevConfig(deps: AgentToolDeps): JevCheckConfig {
  return deps.jev ?? jevConfigFromEnv();
}

function attachProvedDescription(
  result: CheckProofOutput,
  pinned: { artifact: { checkHarnessSource: string; anchorSource: string } } | undefined
): CheckProofOutput {
  if (!pinned || !isAcceptedKernelStatus(result.status)) return result;
  const facts = extractCheckFacts({
    checkLeanSource: pinned.artifact.checkHarnessSource,
    anchorSource: pinned.artifact.anchorSource,
    kernel: result.kernel,
  });
  return { ...result, provedDescription: generateProofDescription(facts, 0) };
}

async function attachJevCheckIfEnabled(
  result: CheckProofOutput,
  proofSource: string,
  pinned: { artifact: { checkHarnessSource: string; anchorSource: string } } | undefined,
  deps: AgentToolDeps
): Promise<CheckProofOutput> {
  const withDescription = attachProvedDescription(result, pinned);
  const config = resolveJevConfig(deps);
  if (!config.enabled || !pinned) return withDescription;
  const jevCheck: JevDescriptionCheck | undefined = await runJevDescriptionCheck({
    status: withDescription.status,
    checkLeanSource: pinned.artifact.checkHarnessSource,
    anchorSource: pinned.artifact.anchorSource,
    proofSource,
    kernel: withDescription.kernel,
    config,
    client: deps.jevClient,
  });
  return jevCheck ? { ...withDescription, jevCheck } : withDescription;
}

const defaultAnchorStore = new DiskAnchorStore();
const defaultProofCache = new DiskProofCache();
const activeUnitLeases = new Set<string>();

function emptySoundness(): SoundnessEnvelope {
  return { grade: "Exact", havocNodes: [], explicitAssumptions: [] };
}

function fallbackMfo(input: ExtractAnchorInput): MathFunctionObject {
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

function resolveTargetPath(file: string, workspaceRoot?: string): string {
  if (workspaceRoot && !file.startsWith("/") && !/^[A-Za-z]:[\\/]/.test(file)) {
    return resolve(workspaceRoot, file);
  }
  return resolve(file);
}

function resolveWorkspaceRoot(deps: AgentToolDeps): string {
  return deps.workspaceRoot ?? process.cwd();
}

function resolveWantedDescription(
  inputWanted: string | undefined,
  deps: AgentToolDeps,
  result?: CheckProofOutput
): string | undefined {
  return (
    wantedDescriptionOrUndefined(inputWanted) ??
    wantedDescriptionOrUndefined(result?.proofMode?.comparison?.wantedDescription) ??
    wantedDescriptionOrUndefined(deps.proofMode?.wantedDescription)
  );
}

function functionNameFromStore(
  result: CheckProofOutput,
  deps: AgentToolDeps,
  fallback?: string
): string {
  if (fallback?.trim()) return fallback.trim();
  const store = deps.anchorStore ?? defaultAnchorStore;
  const pinned = result.anchorId ? store.load(result.anchorId) : undefined;
  const fromMfo = pinned?.mfo.displayName?.trim();
  if (fromMfo) return fromMfo;
  return "unit";
}

/** After Lean returns, write proved (and wanted) descriptions. Never a Verified result. */
export function persistDescriptionsAfterLean(
  result: CheckProofOutput,
  context: {
    readonly functionName: string;
    readonly sourceFile?: string;
    readonly wantedDescription?: string;
    readonly runId?: string;
  },
  deps: AgentToolDeps
): CheckProofOutput {
  if (deps.skipDescriptionPersist) return result;
  const runId = context.runId ?? result.descriptionRunId ?? newDescriptionRunId();
  const functionName = context.functionName.trim() || result.descriptionFunctionName || "unit";
  try {
    const saved = persistProofDescriptions({
      workspaceRoot: resolveWorkspaceRoot(deps),
      functionName,
      runId,
      kernelStatus: result.status,
      provedDescription: result.provedDescription,
      wantedDescription: resolveWantedDescription(context.wantedDescription, deps, result),
      sourceFile: context.sourceFile,
    });
    return {
      ...result,
      descriptionFilePath: saved.path,
      descriptionFunctionName: saved.functionName,
      descriptionRunId: saved.runId,
    };
  } catch {
    return result;
  }
}

/**
 * Mode B step 1 — extract MFO + emit Anchor.lean & Check.lean + persist under `.verifier/anchors/`.
 */
export async function extractLeanAnchor(
  input: ExtractAnchorInput,
  deps: AgentToolDeps
): Promise<ExtractAnchorOutput> {
  let mfo: MathFunctionObject;
  if (deps.resolveMfo) {
    mfo = await deps.resolveMfo(input);
  } else {
    const absPath = resolveTargetPath(input.file, deps.workspaceRoot);
    if (existsSync(absPath)) {
      mfo = await extractMfoFromFile(absPath, {
        symbol: input.symbol,
        line: input.line,
        enricher: deps.enricher ?? new HeadlessNoopEnricher(),
      });
    } else {
      mfo = fallbackMfo(input);
    }
  }

  const obligations = input.obligations ?? ["frame", "contract"];
  const unit = { mfo, calleeSummaries: new Map() };
  const artifact = deps.anchor.emit(unit, obligations, input.formalSpec);
  const anchorId = `sha256:${artifact.anchorSha256}`;

  const store = deps.anchorStore ?? defaultAnchorStore;
  store.save({ anchorId, artifact, mfo });

  const expectedTheorems =
    artifact.expectedTheorems && artifact.expectedTheorems.length > 0
      ? artifact.expectedTheorems.map((t) => ({ name: t.name, signature: t.signature }))
      : obligations.map((o) => ({
          name: `Proof.target_${o}`,
          signature: `-- theorem signature for obligation ${o}`,
        }));

  return {
    anchorId,
    symbolId: mfo.symbolId,
    lspEnriched: Boolean(deps.enricher && !(deps.enricher instanceof HeadlessNoopEnricher)),
    soundness: mfo.soundness,
    mfoSummary: {
      inputs: mfo.inputs.params.map((p) => p.originalName),
      reads: mfo.frame.reads.map((r) =>
        r.kind === "FieldRegion" ? String(r.field) : r.kind
      ),
      writes: mfo.frame.writes.map((w) =>
        w.kind === "FieldRegion" ? String(w.field) : w.kind
      ),
      loopIds: mfo.behavior.loops.map((l) => String(l.loopId)),
      clauseIds: mfo.behavior.transitions.map((t) => t.clauseId),
    },
    anchorSource: artifact.anchorSource,
    expectedTheorems,
  };
}

/**
 * Mode B step 2 — check candidate Proof.lean against pinned Anchor/Check using real Lean 4 kernel & #print axioms.
 */
export async function checkLeanProof(
  input: CheckProofInput,
  deps: AgentToolDeps
): Promise<CheckProofOutput> {
  const store = deps.anchorStore ?? defaultAnchorStore;
  const pinned = store.load(input.anchorId);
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

  const hasNonSorryUnauthorized = kernel.unauthorizedAxioms.some(
    (ax) => ax !== "sorryAx"
  );
  const status: CheckProofOutput["status"] = kernel.typechecked
    ? kernel.triggeredMfoAssumptions.length > 0
      ? "SoundnessLimited"
      : "Verified"
    : hasNonSorryUnauthorized
      ? "PolicyRejected"
      : "IncompleteOrRefuted";

  const unsolvedGoals =
    status === "IncompleteOrRefuted"
      ? extractUnsolvedGoals(kernel.diagnostics, pinned.artifact, pinned.mfo)
      : [];

  let summaryExported = false;
  if (status === "Verified" || status === "SoundnessLimited") {
    const cache = deps.proofCache ?? defaultProofCache;
    const checkSha = createHash("sha256")
      .update(pinned.artifact.checkHarnessSource)
      .digest("hex");
    const cacheKey = buildCacheKey(pinned.artifact.anchorSha256, checkSha);
    await cache.set({
      cacheKey,
      status,
      proofSource: input.proofSource,
      axiomsUsed: kernel.axiomsUsed,
      storedAtIso: new Date().toISOString(),
    });
    summaryExported = true;
  }

  const checked = await attachJevCheckIfEnabled(
    {
      status,
      anchorId: input.anchorId,
      cacheHit: false,
      kernel,
      unsolvedGoals,
      summaryExported,
    },
    input.proofSource,
    pinned,
    deps
  );
  return persistDescriptionsAfterLean(
    checked,
    {
      functionName: pinned.mfo.displayName,
      wantedDescription: input.wantedDescription,
    },
    deps
  );
}

/**
 * Mode A — one-shot verification with ProofCache, recursion guard, single-flight lease,
 * and bounded Lean-diagnostic repair loop.
 */
export async function verifyUnit(
  input: VerifyUnitInput,
  deps: AgentToolDeps
): Promise<VerifyUnitOutput> {
  const innerDeps: AgentToolDeps = { ...deps, skipDescriptionPersist: true };
  const verified = await verifyUnitOnce(input, innerDeps);
  const withModes = await applyProofModesToVerify(verified, input, innerDeps, (nextInput) =>
    verifyUnitOnce(
      {
        ...nextInput,
        verificationMode: "current",
      },
      innerDeps
    )
  );
  const leanReturned = withModes.cacheHit || withModes.roundsUsed > 0 || withModes.kernel.typechecked;
  if (!leanReturned) {
    return withModes;
  }
  const persisted = persistDescriptionsAfterLean(
    withModes,
    {
      functionName: functionNameFromStore(withModes, deps, input.symbol),
      sourceFile: resolveTargetPath(input.file, deps.workspaceRoot),
      wantedDescription: input.wantedDescription,
    },
    { ...deps, skipDescriptionPersist: false }
  );
  return persisted as VerifyUnitOutput;
}

async function verifyUnitOnce(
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

  const leaseKey = `${resolveTargetPath(input.file, deps.workspaceRoot)}::${input.symbol ?? input.line ?? ""}`;
  if (activeUnitLeases.has(leaseKey)) {
    return {
      status: "PolicyRejected",
      anchorId: "",
      cacheHit: false,
      kernel: {
        typechecked: false,
        diagnostics: [
          {
            file: "Check.lean",
            line: 1,
            column: 1,
            severity: "error",
            message: `Concurrent verify_unit already active for ${leaseKey}`,
          },
        ],
        axiomsUsed: [],
        unauthorizedAxioms: ["ERR_CONCURRENT_LEASE"],
        triggeredMfoAssumptions: [],
      },
      unsolvedGoals: [],
      summaryExported: false,
      roundsUsed: 0,
    };
  }

  activeUnitLeases.add(leaseKey);
  try {
    const extracted = await extractLeanAnchor(input, deps);
    const store = deps.anchorStore ?? defaultAnchorStore;
    const pinned = store.load(extracted.anchorId);
    if (!pinned) {
      throw new Error(`Internal error: failed to load freshly anchored ${extracted.anchorId}`);
    }

    // Check ProofCache before invoking CLI LLM
    const cache = deps.proofCache ?? defaultProofCache;
    const checkSha = createHash("sha256")
      .update(pinned.artifact.checkHarnessSource)
      .digest("hex");
    const cacheKey = buildCacheKey(pinned.artifact.anchorSha256, checkSha);
    const cached = await cache.get(cacheKey);
    if (cached && (cached.status === "Verified" || cached.status === "SoundnessLimited")) {
      const cachedResult = await attachJevCheckIfEnabled(
        {
          status: cached.status,
          anchorId: extracted.anchorId,
          cacheHit: true,
          kernel: {
            typechecked: true,
            diagnostics: [],
            axiomsUsed: cached.axiomsUsed ?? [],
            unauthorizedAxioms: [],
            triggeredMfoAssumptions: [],
          },
          unsolvedGoals: [],
          summaryExported: true,
        },
        cached.proofSource,
        pinned,
        deps
      );
      return {
        ...cachedResult,
        roundsUsed: 0,
        synthesizedProofSource: cached.proofSource,
      };
    }

    const maxRounds = Math.max(1, Math.min(input.maxRepairRounds ?? 3, 6));
    let prompt = buildInitialProofPrompt(pinned.artifact, input.spec);
    let lastChecked: CheckProofOutput | undefined;
    let lastProof = "";

    for (let round = 1; round <= maxRounds; round++) {
      const synth = await deps.llm.invoke(prompt, { isCancellationRequested: false });
      lastProof = synth.leanModuleSource;
      const checked = await checkLeanProof(
        { anchorId: extracted.anchorId, proofSource: lastProof },
        deps
      );
      lastChecked = checked;

      if (checked.status === "Verified" || checked.status === "SoundnessLimited") {
        return {
          ...checked,
          roundsUsed: round,
          synthesizedProofSource: lastProof,
        };
      }

      if (checked.status === "PolicyRejected") {
        return {
          ...checked,
          roundsUsed: round,
          synthesizedProofSource: lastProof,
        };
      }

      prompt = buildRepairProofPrompt(
        pinned.artifact,
        lastProof,
        checked.kernel,
        round,
        maxRounds
      );
    }

    return {
      ...(lastChecked ?? {
        status: "IncompleteOrRefuted" as const,
        anchorId: extracted.anchorId,
        cacheHit: false,
        kernel: {
          typechecked: false,
          diagnostics: [],
          axiomsUsed: [],
          unauthorizedAxioms: [],
          triggeredMfoAssumptions: [],
        },
        unsolvedGoals: [],
        summaryExported: false,
      }),
      roundsUsed: maxRounds,
      synthesizedProofSource: lastProof,
    };
  } finally {
    activeUnitLeases.delete(leaseKey);
  }
}
