#!/usr/bin/env node
/**
 * lean-verify / verifier CLI entry.
 *
 * Subcommands:
 *   lean-verify anchor <file> [--symbol NAME] [--line N] [--obligation KIND]... [--formal-spec-pre ...] [--formal-spec-post ...] [--json]
 *   lean-verify check  --anchor-id sha256:<hex> (--proof-stdin | --proof-file PATH) [--jev] [--mode current|human|auto] [--wanted TEXT] [--json]
 *   lean-verify verify <file> [--symbol NAME] [--line N] [--spec TEXT] [--provider KIND] [--model SLUG] [--max-rounds N] [--jev] [--mode current|human|auto] [--wanted TEXT] [--auto-retries N] [--json]
 *   lean-verify mcp [--workspace DIR]
 *
 * Exit codes: 0 Verified | 2 SoundnessLimited | 10 IncompleteOrRefuted
 *             | 11 InputOrExtractionError | 12 SecurityOrPolicyViolation
 */

import {
  DiskAnchorStore,
  DiskProofCache,
  ExitCode,
  RealCliLlmProvider,
  RealLeanKernelVerifier,
  RealMfoLeanAnchor,
  applyProofModesToCheck,
  checkLeanProof,
  exitCodeForStatus,
  extractLeanAnchor,
  jevConfigFromEnv,
  parseVerificationMode,
  proofModeConfigFromEnv,
  verifyUnit,
  type AgentToolDeps,
  type CheckProofOutput,
  type CliProviderKind,
  type JevCheckConfig,
  type ObligationKind,
  type ProofModeConfig,
} from "@lean-verify/core";
import { createInterface } from "node:readline";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { runMcpServer } from "./mcpServer.js";

function usage(): never {
  process.stderr.write(`Usage:
  lean-verify anchor <file> [--symbol NAME] [--line N] [--obligation KIND]... [--formal-spec-pre EXPR] [--formal-spec-post EXPR] [--workspace DIR] [--json]
  lean-verify check --anchor-id sha256:<hex> (--proof-stdin | --proof-file PATH) [--workspace DIR] [--jev] [--jev-threshold N] [--jev-max-retries N] [--mode current|human|auto] [--wanted TEXT] [--json]
  lean-verify verify <file> [--symbol NAME] [--line N] [--spec TEXT] [--obligation KIND]... [--provider KIND] [--model SLUG] [--max-rounds N] [--workspace DIR] [--jev] [--jev-threshold N] [--jev-max-retries N] [--mode current|human|auto] [--wanted TEXT] [--auto-retries N] [--json]
  lean-verify mcp [--workspace DIR]

Verification modes (default: current):
  --mode current        Prove and show the proved description. Stop.
  --mode human          Show the proved description next to the wanted description, then stop for you to decide.
  --mode auto           Change the code, prove again, and compare until the match is close or a stop condition hits.
  --wanted TEXT         User-supplied wanted behavior description. Required for human and auto.
  --auto-retries N      Auto-loop retry limit after the first proof (default 3).

After Lean accepts a proof, the proved description is always shown, even when JEV is off.
The description comes from accepted Check.lean obligations and the axiom audit.
After Lean returns, the proved description (and the wanted description when supplied) is saved as markdown under .verifier/descriptions/.
The CLI prints that path. The saved file is not a Verified result.

Optional JEV match (default off):
  --jev                 When on, JEV scores whether descriptions match. A JEV score is never a Verified result.
                        Also enabled by VERIFIER_JEV_ENABLED=1.
                        When JEV is off, both descriptions are still shown and JEV is not called.

Auto-loop stops: proof fails, the match does not improve, or the retry limit is hit.
The last proved behavior is always shown.

Exit codes:
  0  Verified
  2  SoundnessLimited
  10 IncompleteOrRefuted
  11 InputOrExtractionError
  12 SecurityOrPolicyViolation
`);
  process.exit(ExitCode.InputOrExtractionError);
}

function buildDeps(options: {
  workspaceRoot: string;
  provider?: CliProviderKind;
  modelOverride?: string;
  jev?: JevCheckConfig;
  proofMode?: ProofModeConfig;
}): AgentToolDeps {
  const provider: CliProviderKind =
    options.provider ??
    ((process.env.VERIFIER_LLM_PROVIDER as CliProviderKind | undefined) || "cursor-agent");
  const modelOverride = options.modelOverride ?? process.env.VERIFIER_LLM_MODEL ?? undefined;

  return {
    anchor: new RealMfoLeanAnchor(),
    kernel: new RealLeanKernelVerifier(),
    llm: new RealCliLlmProvider({
      provider,
      modelOverride: modelOverride?.trim() ? modelOverride.trim() : undefined,
      timeoutMs: Number(process.env.VERIFIER_LLM_TIMEOUT_MS ?? "60000"),
    }),
    workspaceRoot: options.workspaceRoot,
    anchorStore: new DiskAnchorStore(join(options.workspaceRoot, ".verifier", "anchors")),
    proofCache: new DiskProofCache(join(options.workspaceRoot, ".verifier", "cache")),
    jev: options.jev,
    proofMode: options.proofMode,
  };
}

function resolveCliJev(args: string[]): JevCheckConfig {
  const enabled = hasFlag(args, "--jev") || jevConfigFromEnv().enabled;
  const thresholdFlag = parseFlag(args, "--jev-threshold");
  const retriesFlag = parseFlag(args, "--jev-max-retries");
  return jevConfigFromEnv(process.env, {
    enabled,
    threshold: thresholdFlag !== undefined ? Number(thresholdFlag) : undefined,
    maxDescriptionRetries: retriesFlag !== undefined ? Number(retriesFlag) : undefined,
  });
}

function resolveCliProofMode(args: string[]): ProofModeConfig {
  const modeFlag = parseFlag(args, "--mode");
  const wantedFlag = parseFlag(args, "--wanted");
  const retriesFlag = parseFlag(args, "--auto-retries");
  return proofModeConfigFromEnv(process.env, {
    mode: modeFlag !== undefined ? parseVerificationMode(modeFlag) : undefined,
    wantedDescription: wantedFlag,
    autoMaxRetries: retriesFlag !== undefined ? Number(retriesFlag) : undefined,
  });
}

function emitHumanResult(result: CheckProofOutput): void {
  process.stdout.write(`${result.status}\n`);
  if (result.descriptionFilePath) {
    process.stdout.write(`Saved descriptions: ${result.descriptionFilePath}\n`);
    process.stdout.write(
      "The saved description file is not a Verified result. Lean remains the only source of that status.\n"
    );
  }
  if (result.provedDescription) {
    process.stdout.write(
      "\nProved description (from accepted Check.lean obligations and the axiom audit; not a substitute for the kernel verdict):\n"
    );
    process.stdout.write(`${result.provedDescription}\n`);
  }
  if (result.jevCheck) {
    process.stdout.write("\nJEV description check (not a verification result):\n");
    process.stdout.write(`${result.jevCheck.description}\n`);
    if (result.jevCheck.score === null) {
      process.stdout.write("JEV score: unavailable\n");
    } else {
      process.stdout.write(
        `JEV score: ${result.jevCheck.score} (threshold ${result.jevCheck.threshold}; match=${String(result.jevCheck.matched)}; not a verification result)\n`
      );
    }
    if (result.jevCheck.error) {
      process.stdout.write(`${result.jevCheck.error}\n`);
    }
  }
  const mode = result.proofMode;
  if (!mode) return;
  process.stdout.write(`\nVerification mode: ${mode.mode}\n`);
  if (mode.message) process.stdout.write(`${mode.message}\n`);
  if (mode.comparison) {
    process.stdout.write("\nWanted description:\n");
    process.stdout.write(`${mode.comparison.wantedDescription}\n`);
    process.stdout.write("\nProved description:\n");
    process.stdout.write(`${mode.comparison.provedDescription}\n`);
    if (mode.comparison.jevCalled) {
      if (mode.comparison.matchScore === null) {
        process.stdout.write("JEV wanted-match score: unavailable (not a verification result)\n");
      } else {
        process.stdout.write(
          `JEV wanted-match score: ${mode.comparison.matchScore} (scale ${mode.comparison.matchScale}; match=${String(mode.comparison.matched)}; not a verification result)\n`
        );
      }
    } else {
      process.stdout.write(
        "JEV is off. Both descriptions are shown. JEV was not called. A local comparison is used only to decide auto-loop stops and is not a Verified result.\n"
      );
    }
  }
  if (mode.autoLoop) {
    process.stdout.write(
      `Auto loop: rounds=${mode.autoLoop.roundsUsed}; stop=${mode.autoLoop.stopReason}\n`
    );
    if (mode.autoLoop.lastProvedDescription) {
      process.stdout.write("\nLast proved behavior:\n");
      process.stdout.write(`${mode.autoLoop.lastProvedDescription}\n`);
    }
  }
}

async function maybeAskHumanDecision(result: CheckProofOutput, json: boolean): Promise<void> {
  if (json || !result.proofMode?.awaitingUserDecision) return;
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    process.stdout.write(
      "Human-in-the-loop stopped for your decision. Re-run in a terminal to accept or reject.\n"
    );
    return;
  }
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const answer = await new Promise<string>((resolveAnswer) => {
    rl.question("Does the proved description match the wanted behavior? [accept/reject] ", resolveAnswer);
  });
  rl.close();
  const decision = answer.trim().toLowerCase();
  if (decision === "accept" || decision === "a" || decision === "y" || decision === "yes") {
    process.stdout.write("User decision: accept. Lean status is unchanged.\n");
  } else {
    process.stdout.write("User decision: reject. Lean status is unchanged.\n");
  }
}

function parseFlag(argv: string[], name: string): string | undefined {
  const i = argv.indexOf(name);
  if (i < 0) return undefined;
  return argv[i + 1];
}

function parseRepeat(argv: string[], name: string): string[] {
  const out: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === name && argv[i + 1]) {
      out.push(argv[i + 1]!);
      i++;
    }
  }
  return out;
}

function hasFlag(argv: string[], name: string): boolean {
  return argv.includes(name);
}

function emitJson(payload: unknown): void {
  process.stdout.write(JSON.stringify(payload, null, 2) + "\n");
}

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString("utf8");
}

async function main(argv: string[]): Promise<void> {
  const args = argv.slice(2);
  const cmd = args[0];
  if (!cmd || cmd === "-h" || cmd === "--help") usage();

  const workspaceRoot = resolve(parseFlag(args, "--workspace") ?? process.cwd());

  if (cmd === "mcp") {
    await runMcpServer(workspaceRoot);
    return;
  }

  const json = hasFlag(args, "--json");
  const proofMode = resolveCliProofMode(args);
  const deps = buildDeps({
    workspaceRoot,
    provider: parseFlag(args, "--provider") as CliProviderKind | undefined,
    modelOverride: parseFlag(args, "--model"),
    jev: resolveCliJev(args),
    proofMode,
  });

  try {
    if (cmd === "anchor") {
      const file = args[1];
      if (!file || file.startsWith("-")) {
        process.stderr.write("anchor: missing <file>\n");
        process.exit(ExitCode.InputOrExtractionError);
      }
      const obligations = parseRepeat(args, "--obligation") as ObligationKind[];
      const pre = parseFlag(args, "--formal-spec-pre");
      const post = parseFlag(args, "--formal-spec-post");
      const formalSpec = post ? { pre, post } : undefined;
      const result = await extractLeanAnchor(
        {
          file,
          symbol: parseFlag(args, "--symbol"),
          line: parseFlag(args, "--line")
            ? Number(parseFlag(args, "--line"))
            : undefined,
          obligations: obligations.length > 0 ? obligations : undefined,
          formalSpec,
        },
        deps
      );
      if (json) emitJson(result);
      else process.stdout.write(`${result.anchorId}\n`);
      process.exit(0);
    }

    if (cmd === "check") {
      const anchorId = parseFlag(args, "--anchor-id");
      if (!anchorId) {
        process.stderr.write("check: --anchor-id required\n");
        process.exit(ExitCode.InputOrExtractionError);
      }
      let proofSource = "";
      if (hasFlag(args, "--proof-stdin")) {
        proofSource = await readStdin();
      } else {
        const proofFile = parseFlag(args, "--proof-file");
        if (!proofFile) {
          process.stderr.write("check: --proof-stdin or --proof-file required\n");
          process.exit(ExitCode.InputOrExtractionError);
        }
        proofSource = readFileSync(proofFile, "utf8");
      }
      const checked = await checkLeanProof(
        {
          anchorId,
          proofSource,
          verificationMode: proofMode.mode,
          wantedDescription: proofMode.wantedDescription,
        },
        deps
      );
      const result = await applyProofModesToCheck(
        checked,
        {
          verificationMode: proofMode.mode,
          wantedDescription: proofMode.wantedDescription,
        },
        deps
      );
      if (json) emitJson(result);
      else {
        emitHumanResult(result);
        await maybeAskHumanDecision(result, json);
      }
      process.exit(exitCodeForStatus(result.status));
    }

    if (cmd === "verify") {
      const file = args[1];
      if (!file || file.startsWith("-")) {
        process.stderr.write("verify: missing <file>\n");
        process.exit(ExitCode.InputOrExtractionError);
      }
      const obligations = parseRepeat(args, "--obligation") as ObligationKind[];
      const pre = parseFlag(args, "--formal-spec-pre");
      const post = parseFlag(args, "--formal-spec-post");
      const formalSpec = post ? { pre, post } : undefined;
      const result = await verifyUnit(
        {
          file,
          symbol: parseFlag(args, "--symbol"),
          line: parseFlag(args, "--line")
            ? Number(parseFlag(args, "--line"))
            : undefined,
          spec: parseFlag(args, "--spec"),
          formalSpec,
          obligations: obligations.length > 0 ? obligations : undefined,
          maxRepairRounds: parseFlag(args, "--max-rounds")
            ? Number(parseFlag(args, "--max-rounds"))
            : undefined,
          verificationMode: proofMode.mode,
          wantedDescription: proofMode.wantedDescription,
          autoMaxRetries: proofMode.autoMaxRetries,
        },
        deps
      );
      if (json) emitJson(result);
      else {
        emitHumanResult(result);
        await maybeAskHumanDecision(result, json);
      }
      process.exit(exitCodeForStatus(result.status));
    }

    usage();
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (json) emitJson({ error: message });
    else process.stderr.write(`${message}\n`);
    process.exit(ExitCode.InputOrExtractionError);
  }
}

main(process.argv).catch((err) => {
  process.stderr.write(String(err) + "\n");
  process.exit(ExitCode.InputOrExtractionError);
});
