#!/usr/bin/env node
/**
 * lean-verify / verifier CLI entry.
 *
 * Subcommands:
 *   lean-verify anchor <file> --symbol … --json
 *   lean-verify check  --anchor-id sha256:… --proof-stdin --json
 *   lean-verify verify <file> --symbol … --json
 *   lean-verify mcp [--workspace <dir>]
 *
 * Exit codes: 0 Verified | 2 SoundnessLimited | 10 IncompleteOrRefuted
 *             | 11 InputOrExtractionError | 12 SecurityOrPolicyViolation
 */

import {
  StubCliLlmProvider,
  StubLeanKernelVerifier,
  StubMfoLeanAnchor,
  checkLeanProof,
  exitCodeForStatus,
  extractLeanAnchor,
  verifyUnit,
  ExitCode,
  type AgentToolDeps,
  type ObligationKind,
} from "@lean-verify/core";
import { readFileSync } from "node:fs";
import { runMcpServer } from "./mcpServer.js";

function usage(): never {
  process.stderr.write(`Usage:
  lean-verify anchor <file> [--symbol NAME] [--line N] [--obligation KIND]... [--json]
  lean-verify check --anchor-id sha256:<hex> (--proof-stdin | --proof-file PATH) [--json]
  lean-verify verify <file> [--symbol NAME] [--line N] [--spec TEXT] [--json]
  lean-verify mcp [--workspace DIR]

Exit codes:
  0  Verified
  2  SoundnessLimited
  10 IncompleteOrRefuted
  11 InputOrExtractionError
  12 SecurityOrPolicyViolation
`);
  process.exit(ExitCode.InputOrExtractionError);
}

function defaultDeps(): AgentToolDeps {
  return {
    anchor: new StubMfoLeanAnchor(),
    kernel: new StubLeanKernelVerifier(),
    llm: new StubCliLlmProvider({ provider: "llm", timeoutMs: 60_000 }),
  };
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

  if (cmd === "mcp") {
    const workspace = parseFlag(args, "--workspace");
    await runMcpServer(workspace);
    return;
  }

  const json = hasFlag(args, "--json");
  const deps = defaultDeps();

  try {
    if (cmd === "anchor") {
      const file = args[1];
      if (!file || file.startsWith("-")) {
        process.stderr.write("anchor: missing <file>\n");
        process.exit(ExitCode.InputOrExtractionError);
      }
      const obligations = parseRepeat(args, "--obligation") as ObligationKind[];
      const result = await extractLeanAnchor(
        {
          file,
          symbol: parseFlag(args, "--symbol"),
          line: parseFlag(args, "--line")
            ? Number(parseFlag(args, "--line"))
            : undefined,
          obligations: obligations.length > 0 ? obligations : undefined,
        },
        deps
      );
      if (json) emitJson(result);
      else process.stdout.write(`${result.anchorId}\n`);
      // Scaffold extract succeeds structurally → not a kernel Verified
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
      else process.stdout.write(`${result.status}\n`);
      process.exit(exitCodeForStatus(result.status));
    }

    if (cmd === "verify") {
      const file = args[1];
      if (!file || file.startsWith("-")) {
        process.stderr.write("verify: missing <file>\n");
        process.exit(ExitCode.InputOrExtractionError);
      }
      const result = await verifyUnit(
        {
          file,
          symbol: parseFlag(args, "--symbol"),
          line: parseFlag(args, "--line")
            ? Number(parseFlag(args, "--line"))
            : undefined,
          spec: parseFlag(args, "--spec"),
        },
        deps
      );
      if (json) emitJson(result);
      else process.stdout.write(`${result.status}\n`);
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
