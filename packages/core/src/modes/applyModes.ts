/**
 * Apply current / human / auto verification modes after Lean returns a result.
 * Modes never change a kernel status into Verified.
 */

import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import type { CheckProofOutput, VerifyUnitInput, VerifyUnitOutput } from "../agentTools/types.js";
import type { MathFunctionObject } from "../extraction/mathIr.js";
import type { FormalSpecInput } from "../lean/mfoLeanAnchor.js";
import { formalizeWanted, requireIntegerFunction } from "./wantedContract.js";
import { RealAstHost, detectLanguageId } from "../extraction/treeSitterHost.js";
import { jevConfigFromEnv } from "../jev/config.js";
import { HttpJevClient, JevUnreachableError } from "../jev/jevClient.js";
import { isAcceptedKernelStatus } from "../jev/runDescriptionCheck.js";
import type { JevCheckConfig, JevClient } from "../jev/types.js";
import type { CliLlmProvider } from "../llm/cliLlmProvider.js";
import { proofModeConfigFromEnv, wantedDescriptionOrUndefined } from "./config.js";
import { LocalWantedMatchClient, jevWantedMatchClient } from "./match.js";
import { LlmSourceRewriter, sliceSourceSpan } from "./sourceRewrite.js";
import type {
  AutoLoopStopReason,
  BehaviorComparison,
  ProofModeConfig,
  ProofModeOutcome,
  SourceRewriter,
  WantedMatchClient,
} from "./types.js";

export interface ProofModeDeps {
  readonly llm: CliLlmProvider;
  readonly workspaceRoot?: string;
  readonly jev?: JevCheckConfig;
  readonly jevClient?: JevClient;
  readonly proofMode?: ProofModeConfig;
  readonly sourceRewriter?: SourceRewriter;
  readonly wantedMatchClient?: WantedMatchClient;
}

const WANTED_MISSING_MESSAGE =
  "No wanted behavior description was supplied. Modes human and auto need a user-supplied wanted description. Showing the current proved behavior only.";

export function resolveModeConfig(
  input: {
    readonly verificationMode?: ProofModeConfig["mode"];
    readonly wantedDescription?: string;
    readonly autoMaxRetries?: number;
  },
  deps: ProofModeDeps
): ProofModeConfig {
  const fromDeps = deps.proofMode ?? proofModeConfigFromEnv();
  return {
    mode: input.verificationMode ?? fromDeps.mode,
    wantedDescription:
      wantedDescriptionOrUndefined(input.wantedDescription) ?? fromDeps.wantedDescription,
    autoMaxRetries: input.autoMaxRetries ?? fromDeps.autoMaxRetries,
    localMatchThreshold: fromDeps.localMatchThreshold,
  };
}

function resolveTargetPath(file: string, workspaceRoot?: string): string {
  if (workspaceRoot && !file.startsWith("/") && !/^[A-Za-z]:[\\/]/.test(file)) {
    return resolve(workspaceRoot, file);
  }
  return resolve(file);
}

function currentOutcome(extra?: Partial<ProofModeOutcome>): ProofModeOutcome {
  return {
    mode: extra?.mode ?? "current",
    wantedMissing: extra?.wantedMissing ?? false,
    awaitingUserDecision: extra?.awaitingUserDecision ?? false,
    fallbackToCurrent: extra?.fallbackToCurrent ?? false,
    message: extra?.message,
    comparison: extra?.comparison,
    autoLoop: extra?.autoLoop,
  };
}

async function scoreComparison(input: {
  readonly provedDescription: string;
  readonly wantedDescription: string;
  readonly deps: ProofModeDeps;
}): Promise<{ comparison: BehaviorComparison; error?: string }> {
  const jev = input.deps.jev ?? jevConfigFromEnv();
  if (jev.enabled) {
    const client: WantedMatchClient = input.deps.wantedMatchClient
      ? input.deps.wantedMatchClient
      : input.deps.jevClient
        ? jevWantedMatchClient(input.deps.jevClient, jev)
        : new HttpJevClient(jev);
    try {
      const scored = await client.scoreWantedMatch({
        provedDescription: input.provedDescription,
        wantedDescription: input.wantedDescription,
        timeoutMs: jev.timeoutMs,
      });
      return {
        comparison: {
          provedDescription: input.provedDescription,
          wantedDescription: input.wantedDescription,
          jevCalled: true,
          matchScore: scored.score,
          matchScale: "jev-0-2",
          matched: scored.score >= jev.threshold,
          isVerificationResult: false,
        },
      };
    } catch (err) {
      const message =
        err instanceof JevUnreachableError
          ? err.message
          : `JEV check is enabled but JEV is unreachable: ${
              err instanceof Error ? err.message : String(err)
            }. The Lean kernel status is unchanged; the JEV score is not a verification result.`;
      return {
        comparison: {
          provedDescription: input.provedDescription,
          wantedDescription: input.wantedDescription,
          jevCalled: true,
          matchScore: null,
          matchScale: "jev-0-2",
          matched: null,
          isVerificationResult: false,
        },
        error: message,
      };
    }
  }

  const local = input.deps.wantedMatchClient ?? new LocalWantedMatchClient();
  const scored = await local.scoreWantedMatch({
    provedDescription: input.provedDescription,
    wantedDescription: input.wantedDescription,
    timeoutMs: 1,
  });
  const modes = input.deps.proofMode ?? proofModeConfigFromEnv();
  return {
    comparison: {
      provedDescription: input.provedDescription,
      wantedDescription: input.wantedDescription,
      jevCalled: false,
      matchScore: scored.score,
      matchScale: "local-0-1",
      matched: scored.score >= modes.localMatchThreshold,
      isVerificationResult: false,
    },
  };
}

export async function applyProofModesToCheck(
  result: CheckProofOutput,
  input: {
    readonly verificationMode?: ProofModeConfig["mode"];
    readonly wantedDescription?: string;
  },
  deps: ProofModeDeps
): Promise<CheckProofOutput> {
  const config = resolveModeConfig(input, deps);

  if (config.mode === "current") {
    return { ...result, proofMode: currentOutcome({ mode: "current" }) };
  }

  if (!config.wantedDescription) {
    return {
      ...result,
      proofMode: currentOutcome({
        mode: config.mode,
        wantedMissing: true,
        fallbackToCurrent: true,
        message: WANTED_MISSING_MESSAGE,
      }),
    };
  }

  if (!result.provedDescription || !isAcceptedKernelStatus(result.status)) {
    return {
      ...result,
      proofMode: currentOutcome({
        mode: config.mode,
        message: "Lean did not accept the proof, so there is no proved description to compare.",
      }),
    };
  }

  const scored = await scoreComparison({
    provedDescription: result.provedDescription,
    wantedDescription: config.wantedDescription,
    deps,
  });

  if (config.mode === "human") {
    return {
      ...result,
      proofMode: currentOutcome({
        mode: "human",
        awaitingUserDecision: true,
        comparison: scored.comparison,
        message:
          scored.error ??
          "Human-in-the-loop: compare the proved description with the wanted description, then decide whether to accept this result.",
      }),
    };
  }

  return {
    ...result,
    proofMode: currentOutcome({
      mode: "auto",
      comparison: scored.comparison,
      message:
        scored.error ??
        "Auto loop applies to verify, which can change the source. This check only compared the proved and wanted descriptions.",
    }),
  };
}

export async function applyProofModesToVerify(
  initial: VerifyUnitOutput,
  input: VerifyUnitInput,
  deps: ProofModeDeps,
  run?: {
    original: string;
    mfo: MathFunctionObject;
    extract(source: string): Promise<MathFunctionObject>;
    verify(candidate: MathFunctionObject, spec: FormalSpecInput): Promise<VerifyUnitOutput>;
  }
): Promise<VerifyUnitOutput> {
  const config = resolveModeConfig(input, deps);

  if (config.mode === "current") {
    return { ...initial, proofMode: currentOutcome({ mode: "current" }) };
  }

  if (!config.wantedDescription) {
    return {
      ...initial,
      proofMode: currentOutcome({
        mode: config.mode,
        wantedMissing: true,
        fallbackToCurrent: true,
        message: WANTED_MISSING_MESSAGE,
      }),
    };
  }

  if (!initial.provedDescription || !isAcceptedKernelStatus(initial.status)) {
    return {
      ...initial,
      proofMode: currentOutcome({
        mode: config.mode,
        autoLoop:
          config.mode === "auto"
            ? {
                roundsUsed: 0,
                stopReason: "proofFailed",
                lastProvedDescription: initial.provedDescription,
                scores: [],
              }
            : undefined,
        message:
          "Lean did not accept the proof. Comparison stops here. No Verified result was invented.",
      }),
    };
  }

  if (!run) throw new Error("Wanted verification requires a source snapshot");
  const wanted = config.wantedDescription;
  const spec = Object.freeze(input.formalSpec
    ? { ...input.formalSpec }
    : await formalizeWanted(wanted, run.mfo, deps.llm));
  const origin = input.formalSpec ? "provided" : "generated";
  const first = await run.verify(run.mfo, spec);
  const filePath = resolveTargetPath(input.file, deps.workspaceRoot);
  let result = first;
  let description = initial.provedDescription;
  let roundsUsed = 0;
  let stopReason: AutoLoopStopReason = first.status === "Verified" ? "contractProved" : "proofFailed";

  if (config.mode === "auto" && first.status === "IncompleteOrRefuted") {
    const rewriter = deps.sourceRewriter ?? new LlmSourceRewriter(deps.llm);
    const languageId = detectLanguageId(filePath);
    const host = new RealAstHost();
    const parse = (sourceText: string) => host.extractCallable({
      filePath, languageId, sourceText, symbol: input.symbol, line: input.line,
    });
    const unit = await parse(run.original);
    const functionSource = sliceSourceSpan(run.original, unit.span);
    const outside = (source: string, span: typeof unit.span) => {
      const lines = source.split(/\r?\n/);
      const offset = (line: number, column: number) =>
        lines.slice(0, line - 1).reduce((n, l) => n + l.length + 1, 0) + column - 1;
      const normalized = lines.join("\n");
      return [
        normalized.slice(0, offset(span.startLine, span.startColumn)),
        normalized.slice(offset(span.endLine, span.endColumn)),
      ];
    };
    const [prefix, suffix] = outside(run.original, unit.span);
    const signature = (m: MathFunctionObject) => JSON.stringify([
      m.displayName, m.inputs.receiver, m.inputs.params.map(p => [p.originalName, p.sort]),
      m.codomain.returnSort, m.arithmeticProfile,
    ]);
    stopReason = "retryLimit";
    let previous = run.original;
    for (let round = 1; round <= Math.min(config.autoMaxRetries, 8); round++) {
      roundsUsed = round;
      let rewritten: string;
      let candidate: MathFunctionObject;
      try {
        rewritten = await rewriter.rewrite({
          filePath, languageId, currentSource: run.original, functionSource,
          wantedDescription: wanted + "\nLocked contract: " + JSON.stringify(spec),
          provedDescription: initial.provedDescription,
        });
        if (!rewritten.trim() || rewritten === previous || rewritten === run.original) {
          stopReason = "unchanged";
          break;
        }
        const proposed = await parse(rewritten);
        const [before, after] = outside(rewritten, proposed.span);
        if (before !== prefix || after !== suffix) throw new Error("Changes outside target");
        previous = rewritten;
        candidate = await run.extract(rewritten);
        if (signature(candidate) !== signature(run.mfo)) throw new Error("Changed signature");
        if (!input.formalSpec) requireIntegerFunction(candidate);
      } catch {
        stopReason = "rewriteFailed";
        break;
      }
      const checked = await run.verify(candidate, spec);
      if (checked.status === "Verified") {
        if (readFileSync(filePath, "utf8") !== run.original) {
          throw new Error("Source changed during verification. Refusing to overwrite.");
        }
        writeFileSync(filePath, rewritten, "utf8");
        result = checked;
        description = checked.provedDescription ?? "";
        stopReason = "contractProved";
        break;
      }
      if (checked.status !== "IncompleteOrRefuted") {
        stopReason = "proofFailed";
        break;
      }
    }
  }

  if (result === first && readFileSync(filePath, "utf8") !== run.original) {
    throw new Error("Source changed during verification. Run again.");
  }
  const scored = await scoreComparison({
    provedDescription: description, wantedDescription: wanted, deps,
  });
  const message = [
    `Locked ${origin} contract: ${JSON.stringify(spec)}. Lean result: ${result.status}.`,
    "Review the translation against your intent. Similarity is advisory only.",
    scored.error,
  ].filter(Boolean).join(" ");
  return {
    ...result,
    proofMode: {
      ...currentOutcome({ mode: config.mode, message, comparison: scored.comparison,
        awaitingUserDecision: config.mode === "human" }),
      wantedContract: { origin, ...spec, status: result.status },
      autoLoop: config.mode === "auto" ? {
        roundsUsed, stopReason, lastProvedDescription: description, scores: [],
      } : undefined,
    },
  };
}
