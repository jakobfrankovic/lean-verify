/**
 * Apply current / human / auto verification modes after Lean returns a result.
 * Modes never change a kernel status into Verified.
 */

import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import type { CheckProofOutput, VerifyUnitInput, VerifyUnitOutput } from "../agentTools/types.js";
import { RealAstHost, detectLanguageId } from "../extraction/treeSitterHost.js";
import { jevConfigFromEnv } from "../jev/config.js";
import { HttpJevClient, JevUnreachableError } from "../jev/jevClient.js";
import { isAcceptedKernelStatus } from "../jev/runDescriptionCheck.js";
import type { JevCheckConfig, JevClient } from "../jev/types.js";
import type { CliLlmProvider } from "../llm/cliLlmProvider.js";
import { persistProofDescriptions } from "../descriptions/persist.js";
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

function resolveModeConfig(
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

function rewriteSavedDescriptionFile(
  result: CheckProofOutput,
  wantedDescription: string | undefined,
  deps: ProofModeDeps
): CheckProofOutput {
  if (!result.descriptionFilePath || !result.descriptionRunId || !result.descriptionFunctionName) {
    return result;
  }
  try {
    persistProofDescriptions({
      workspaceRoot: deps.workspaceRoot ?? process.cwd(),
      functionName: result.descriptionFunctionName,
      runId: result.descriptionRunId,
      kernelStatus: result.status,
      provedDescription: result.provedDescription,
      wantedDescription:
        wantedDescriptionOrUndefined(wantedDescription) ??
        wantedDescriptionOrUndefined(result.proofMode?.comparison?.wantedDescription) ??
        wantedDescriptionOrUndefined(deps.proofMode?.wantedDescription),
    });
  } catch {
    // Saving descriptions is best-effort and never changes the kernel status.
  }
  return result;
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
  const withMode = await applyProofModesToCheckInner(result, config, deps);
  return rewriteSavedDescriptionFile(withMode, config.wantedDescription, deps);
}

async function applyProofModesToCheckInner(
  result: CheckProofOutput,
  config: ProofModeConfig,
  deps: ProofModeDeps
): Promise<CheckProofOutput> {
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
  reverify: (nextInput: VerifyUnitInput) => Promise<VerifyUnitOutput>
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

  let scored = await scoreComparison({
    provedDescription: initial.provedDescription,
    wantedDescription: config.wantedDescription,
    deps,
  });

  if (config.mode === "human") {
    return {
      ...initial,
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

  const scores: number[] = [];
  if (scored.comparison.matchScore !== null) scores.push(scored.comparison.matchScore);

  if (scored.comparison.matched) {
    return {
      ...initial,
      proofMode: currentOutcome({
        mode: "auto",
        comparison: scored.comparison,
        autoLoop: {
          roundsUsed: 0,
          stopReason: "matchClose",
          lastProvedDescription: initial.provedDescription,
          scores,
        },
        message:
          scored.error ??
          "Auto loop stopped because the proved description is already close to the wanted description.",
      }),
    };
  }

  const filePath = resolveTargetPath(input.file, deps.workspaceRoot);
  let lastProved = initial;
  let lastSource = readFileSync(filePath, "utf8");
  let previousScore = scored.comparison.matchScore;
  let roundsUsed = 0;
  let stopReason: AutoLoopStopReason = "retryLimit";
  let lastComparison = scored.comparison;

  const rewriter = deps.sourceRewriter ?? new LlmSourceRewriter(deps.llm);
  const host = new RealAstHost();

  for (let round = 1; round <= config.autoMaxRetries; round++) {
    roundsUsed = round;
    const languageId = detectLanguageId(filePath);
    const currentSource = readFileSync(filePath, "utf8");
    let functionSource = currentSource;
    try {
      const unit = await host.extractCallable({
        filePath,
        sourceText: currentSource,
        languageId,
        symbol: input.symbol,
        line: input.line,
      });
      functionSource = sliceSourceSpan(currentSource, unit.span);
    } catch {
      functionSource = currentSource;
    }

    let rewritten: string;
    try {
      rewritten = await rewriter.rewrite({
        filePath,
        languageId,
        currentSource,
        functionSource,
        wantedDescription: config.wantedDescription,
        provedDescription: lastProved.provedDescription ?? "",
      });
    } catch {
      stopReason = "rewriteFailed";
      writeFileSync(filePath, lastSource, "utf8");
      break;
    }

    if (!rewritten.trim() || rewritten === currentSource) {
      stopReason = "matchDidNotImprove";
      writeFileSync(filePath, lastSource, "utf8");
      break;
    }

    writeFileSync(filePath, rewritten, "utf8");
    const next = await reverify(input);

    if (!isAcceptedKernelStatus(next.status) || !next.provedDescription) {
      stopReason = "proofFailed";
      writeFileSync(filePath, lastSource, "utf8");
      break;
    }

    lastProved = next;
    lastSource = rewritten;
    scored = await scoreComparison({
      provedDescription: next.provedDescription,
      wantedDescription: config.wantedDescription,
      deps,
    });
    lastComparison = scored.comparison;
    if (scored.comparison.matchScore !== null) scores.push(scored.comparison.matchScore);

    if (scored.comparison.matched) {
      stopReason = "matchClose";
      break;
    }

    const improved =
      scored.comparison.matchScore !== null &&
      previousScore !== null &&
      scored.comparison.matchScore > previousScore;
    if (!improved) {
      stopReason = "matchDidNotImprove";
      break;
    }
    previousScore = scored.comparison.matchScore;
    if (round === config.autoMaxRetries) {
      stopReason = "retryLimit";
    }
  }

  return {
    ...lastProved,
    proofMode: currentOutcome({
      mode: "auto",
      comparison: lastComparison,
      autoLoop: {
        roundsUsed,
        stopReason,
        lastProvedDescription: lastProved.provedDescription,
        scores,
      },
      message:
        scored.error ??
        `Auto loop stopped (${stopReason}). Last proved behavior is shown. A match score is not a Verified result.`,
    }),
  };
}
