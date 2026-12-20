#!/usr/bin/env node
/**
 * lean-verify / verifier CLI entry.
 *
 * Subcommands:
 *   lean-verify anchor <file> [--symbol NAME] [--line N] [--obligation KIND]... [--formal-spec-pre ...] [--formal-spec-post ...] [--json]
 *   lean-verify check  --anchor-id sha256:<hex> (--proof-stdin | --proof-file PATH) [--jev] [--json]
 *   lean-verify verify <file> [--symbol NAME] [--line N] [--spec TEXT] [--provider KIND] [--model SLUG] [--max-rounds N] [--jev] [--json]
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
  checkLeanProof,
  exitCodeForStatus,
  extractLeanAnchor,
  jevConfigFromEnv,
  verifyUnit,
  type AgentToolDeps,
  type CheckProofOutput,
  type CliProviderKind,
  type JevCheckConfig,
  type ObligationKind,
} from "@lean-verify/core";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { runMcpServer } from "./mcpServer.js";

function usage(): never {
  process.stderr.write(`Usage:
  lean-verify anchor <file> [--symbol NAME] [--line N] [--obligation KIND]... [--formal-spec-pre EXPR] [--formal-spec-post EXPR] [--workspace DIR] [--json]
  lean-verify check --anchor-id sha256:<hex> (--proof-stdin | --proof-file PATH) [--workspace DIR] [--jev] [--jev-threshold N] [--jev-max-retries N] [--json]
  lean-verify verify <file> [--symbol NAME] [--line N] [--spec TEXT] [--obligation KIND]... [--provider KIND] [--model SLUG] [--max-rounds N] [--workspace DIR] [--jev] [--jev-threshold N] [--jev-max-retries N] [--json]
  lean-verify mcp [--workspace DIR]

Optional JEV description check (default off):
  --jev                 After Lean accepts a proof, describe the accepted theorem and ask JEV
                        whether that description matches the proof. The JEV score is not a
                        verification result. Also enabled by VERIFIER_JEV_ENABLED=1.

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

function emitHumanResult(result: CheckProofOutput): void {
  process.stdout.write(`${result.status}\n`);
  if (!result.jevCheck) return;
  process.stdout.write("\nTheorem description (from accepted Check.lean obligations; not a verification result):\n");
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
  const deps = buildDeps({
    workspaceRoot,
    provider: parseFlag(args, "--provider") as CliProviderKind | undefined,
    modelOverride: parseFlag(args, "--model"),
    jev: resolveCliJev(args),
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
      const result = await checkLeanProof({ anchorId, proofSource }, deps);
      if (json) emitJson(result);
      else emitHumanResult(result);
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
        },
        deps
      );
      if (json) emitJson(result);
      else emitHumanResult(result);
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
