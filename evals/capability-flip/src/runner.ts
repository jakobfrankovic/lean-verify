#!/usr/bin/env node
/**
 * Stage 0 Capability-Flip (0/10 → Solved) Benchmark Runner.
 * Aligned with Project docs/formal-coding-benchmark.md §4.1.
 *
 * Enforces byte-identical context (`context_sha256`) across:
 *   1. C0: Weak model baseline (--trials 10, no lean-verify) → checks 0/10 qualification
 *   2. R1: Strong model reference (--strong-trials 3, same context, no lean-verify) → checks solvability
 *   3. T1: Weak model + lean-verify (--trials 10, byte-identical context + extract_lean_anchor / check_lean_proof)
 *
 * Usage:
 *   pnpm eval:capability-flip --validate-oracles
 *   pnpm eval:capability-flip --mode capability-flip --trials 10 --provider cursor-agent \
 *     --weak-model <slug> --strong-model <slug> --enforce-context-hash \
 *     --out-json evals/capability-flip/report.json --out-md evals/capability-flip/report.md
 */

import {
  DiskAnchorStore,
  RealCliLlmProvider,
  RealLeanKernelVerifier,
  RealMfoLeanAnchor,
  checkLeanProof,
  extractLeanAnchor,
  unwrapCliOutput,
  type AgentToolDeps,
  type CliProviderKind,
} from "@lean-verify/core";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { assertIdenticalContextHash, computeContextSha256 } from "./contextHash.js";
import {
  DEFAULT_PROBLEMS_DIR,
  loadAllProblems,
  readReferenceSolution,
  runHiddenOracle,
  runVisibleTests,
} from "./problems.js";
import { computeCapabilityFlipStats } from "./stats.js";
import type {
  ArmKind,
  BenchmarkReport,
  LoadedProblem,
  ProblemFlipReport,
  TrialRecord,
} from "./types.js";

export interface CandidateSolver {
  solve(req: {
    readonly problem: LoadedProblem;
    readonly arm: ArmKind;
    readonly model: string;
    readonly trialIndex: number;
    readonly contextSha256: string;
    readonly withLeanVerify: boolean;
  }): Promise<{
    readonly sourceCode: string;
    readonly leanVerifyRounds?: number;
    readonly leanFinalStatus?: string;
  }>;
}

export interface RunnerOptions {
  readonly problemsDir?: string;
  readonly problemIds?: readonly string[];
  readonly provider: CliProviderKind;
  readonly weakModel: string;
  readonly strongModel: string;
  readonly trials: number;
  readonly strongTrials: number;
  readonly enforceContextHash: boolean;
  readonly timeoutMs?: number;
  readonly maxLeanRounds?: number;
  readonly solver?: CandidateSolver;
}

function buildCodingPrompt(problem: LoadedProblem): string {
  const starter = problem.workspaceFiles[problem.meta.targetFile] ?? "";
  const visTest = problem.workspaceFiles[problem.meta.visibleTestFile] ?? "";
  const langTag = problem.meta.language === "python" ? "python" : "typescript";

  return [
    problem.promptText.trim(),
    "",
    `## Starter File: \`${problem.meta.targetFile}\``,
    "```" + langTag,
    starter.trim(),
    "```",
    "",
    `## Visible Tests: \`${problem.meta.visibleTestFile}\``,
    "```" + (problem.meta.language === "python" ? "python" : "javascript"),
    visTest.trim(),
    "```",
    "",
    `Return ONLY the complete updated contents of \`${problem.meta.targetFile}\` inside a single \`\`\`${langTag} ... \`\`\` code block.`,
  ].join("\n");
}

function extractCodeBlock(rawStdout: string, language: "typescript" | "python"): string {
  const unwrapped = unwrapCliOutput(rawStdout);
  const fenceRegex = /```(?:typescript|ts|python|py|javascript|js|)\s*\r?\n([\s\S]*?)```/gi;
  let last: string | undefined;
  let m: RegExpExecArray | null;
  while ((m = fenceRegex.exec(unwrapped)) !== null) {
    last = m[1]!;
  }
  if (last !== undefined) return last.trim() + "\n";
  void language;
  return unwrapped.trim() + "\n";
}

function extractLeanBlock(rawStdout: string): string {
  const unwrapped = unwrapCliOutput(rawStdout);
  const fenceRegex = /```(?:lean4?|)\s*\r?\n([\s\S]*?)```/gi;
  let last: string | undefined;
  let m: RegExpExecArray | null;
  while ((m = fenceRegex.exec(unwrapped)) !== null) {
    last = m[1]!;
  }
  if (last !== undefined) return last.trim() + "\n";
  return unwrapped.trim() + "\n";
}

/**
 * Live CLI-LLM solver supporting both unassisted coding (C0 / R1) and
 * lean-verify-guided coding (T1: extract_lean_anchor → check_lean_proof feedback loop).
 */
export class CliBenchmarkSolver implements CandidateSolver {
  private readonly provider: CliProviderKind;
  private readonly timeoutMs: number;
  private readonly maxLeanRounds: number;

  constructor(
    provider: CliProviderKind,
    timeoutMs = 90_000,
    maxLeanRounds = 3
  ) {
    this.provider = provider;
    this.timeoutMs = timeoutMs;
    this.maxLeanRounds = maxLeanRounds;
  }

  async solve(req: {
    readonly problem: LoadedProblem;
    readonly arm: ArmKind;
    readonly model: string;
    readonly trialIndex: number;
    readonly contextSha256: string;
    readonly withLeanVerify: boolean;
  }): Promise<{
    readonly sourceCode: string;
    readonly leanVerifyRounds?: number;
    readonly leanFinalStatus?: string;
  }> {
    const llm = new RealCliLlmProvider({
      provider: this.provider,
      modelOverride: req.model || undefined,
      timeoutMs: this.timeoutMs,
    });

    const basePrompt = buildCodingPrompt(req.problem);
    const firstResp = await llm.invoke(basePrompt, { isCancellationRequested: false });
    let candidateCode = extractCodeBlock(firstResp.rawStdout, req.problem.meta.language);

    if (!req.withLeanVerify) {
      return { sourceCode: candidateCode };
    }

    // Treatment arm T1: iterative lean-verify (extract_lean_anchor + check_lean_proof) loop
    const tmpDir = mkdtempSync(join(tmpdir(), `cf-t1-${req.problem.meta.id}-`));
    const deps: AgentToolDeps = {
      anchor: new RealMfoLeanAnchor(),
      kernel: new RealLeanKernelVerifier(),
      llm,
      workspaceRoot: tmpDir,
      anchorStore: new DiskAnchorStore(join(tmpDir, ".verifier", "anchors")),
    };

    let lastStatus = "IncompleteOrRefuted";
    let rounds = 0;

    try {
      for (let r = 1; r <= this.maxLeanRounds; r++) {
        rounds = r;
        const candidateFile = join(tmpDir, req.problem.meta.targetFile);
        writeFileSync(candidateFile, candidateCode, "utf8");

        const anchorOut = await extractLeanAnchor(
          {
            file: candidateFile,
            symbol: req.problem.meta.targetSymbol,
            obligations: req.problem.meta.obligations,
            formalSpec: req.problem.meta.formalSpec,
          },
          deps
        );

        // Ask the weak model to attempt a Lean 4 proof against the extracted Anchor.lean
        const proofPrompt = [
          "You have access to `lean-verify`. Here is the deterministic Lean 4 `Anchor.lean` extracted from your current implementation:",
          "```lean",
          anchorOut.anchorSource.trim(),
          "```",
          "Required theorems:",
          ...anchorOut.expectedTheorems.map((t) => `- ${t.name} : ${t.signature}`),
          "Write a Lean 4 `Proof.lean` (starting with `import Anchor`, inside `namespace Proof`, NO `sorry`, NO `axiom`) proving the required theorems. Return ONLY a ```lean ... ``` block.",
        ].join("\n");

        const proofResp = await llm.invoke(proofPrompt, { isCancellationRequested: false });
        const proofSource = extractLeanBlock(proofResp.rawStdout);
        const checkOut = await checkLeanProof(
          { anchorId: anchorOut.anchorId, proofSource },
          deps
        );
        lastStatus = checkOut.status;

        if (checkOut.status === "Verified" || checkOut.status === "SoundnessLimited") {
          break;
        }

        // Feed the Lean 4 unsolved goals + sourceMap spans back to the weak model to fix the code!
        const feedback =
          checkOut.unsolvedGoals.length > 0
            ? checkOut.unsolvedGoals
                .map(
                  (g) =>
                    `- Goal (${g.mfoSpanKey ?? "unit"}${g.mappedSourceSpan ? ` @ line ${g.mappedSourceSpan.startLine}-${g.mappedSourceSpan.endLine}` : ""}):\n${g.goalState}`
                )
                .join("\n")
            : checkOut.kernel.diagnostics
                .filter((d) => d.severity === "error")
                .map((d) => `- [${d.file}:${d.line}] ${d.message}`)
                .join("\n");

        const langTag = req.problem.meta.language === "python" ? "python" : "typescript";
        const repairCodePrompt = [
          basePrompt,
          "",
          "## Your Current Implementation",
          "```" + langTag,
          candidateCode.trim(),
          "```",
          "",
          "## `lean-verify` Kernel Feedback (Unclosed Obligations / Counterexample Signals)",
          feedback || "Proof failed to close required contract/frame obligations.",
          "",
          `Inspect the unclosed Lean goals above—they indicate edge cases or invariant bugs in \`${req.problem.meta.targetFile}\`. Fix \`${req.problem.meta.targetFile}\` and return ONLY the complete updated file inside a single \`\`\`${langTag} ... \`\`\` block.`,
        ].join("\n");

        const repairedResp = await llm.invoke(repairCodePrompt, { isCancellationRequested: false });
        candidateCode = extractCodeBlock(repairedResp.rawStdout, req.problem.meta.language);
      }
    } finally {
      try {
        rmSync(tmpDir, { recursive: true, force: true });
      } catch {
        // ignore
      }
    }

    return {
      sourceCode: candidateCode,
      leanVerifyRounds: rounds,
      leanFinalStatus: lastStatus,
    };
  }
}

export async function runCapabilityFlipBenchmark(
  options: RunnerOptions
): Promise<BenchmarkReport> {
  const prevEvalMode = process.env.VERIFIER_EVAL_MODE;
  process.env.VERIFIER_EVAL_MODE = "1";

  try {
    let problems = loadAllProblems(options.problemsDir ?? DEFAULT_PROBLEMS_DIR);
    if (options.problemIds && options.problemIds.length > 0) {
      const wanted = new Set(options.problemIds);
      problems = problems.filter((p) => wanted.has(p.meta.id));
    }

    const solver: CandidateSolver =
      options.solver ??
      new CliBenchmarkSolver(
        options.provider,
        options.timeoutMs ?? 90_000,
        options.maxLeanRounds ?? 3
      );

    const problemReports: ProblemFlipReport[] = [];

    for (const problem of problems) {
      const expectedSha = computeContextSha256(problem.promptText, problem.workspaceFiles);
      const trials: TrialRecord[] = [];
      let contextParityOk = true;

      const runArm = async (
        arm: ArmKind,
        model: string,
        count: number,
        withLeanVerify: boolean
      ): Promise<number> => {
        let passes = 0;
        for (let t = 1; t <= count; t++) {
          const actualSha = computeContextSha256(problem.promptText, problem.workspaceFiles);
          if (options.enforceContextHash) {
            assertIdenticalContextHash(expectedSha, actualSha, arm);
          } else if (expectedSha !== actualSha) {
            contextParityOk = false;
          }

          const start = Date.now();
          try {
            const solved = await solver.solve({
              problem,
              arm,
              model,
              trialIndex: t,
              contextSha256: actualSha,
              withLeanVerify,
            });
            const vis = runVisibleTests(problem, solved.sourceCode);
            const oracle = runHiddenOracle(problem, solved.sourceCode);
            if (oracle.passed) passes++;
            trials.push({
              problemId: problem.meta.id,
              arm,
              trialIndex: t,
              model,
              contextSha256: actualSha,
              visiblePassed: vis.passed,
              oraclePassed: oracle.passed,
              leanVerifyRounds: solved.leanVerifyRounds,
              leanFinalStatus: solved.leanFinalStatus,
              durationMs: Date.now() - start,
            });
          } catch (err) {
            trials.push({
              problemId: problem.meta.id,
              arm,
              trialIndex: t,
              model,
              contextSha256: actualSha,
              visiblePassed: false,
              oraclePassed: false,
              durationMs: Date.now() - start,
              error: err instanceof Error ? err.message : String(err),
            });
          }
        }
        return passes;
      };

      const c0Passes = await runArm("C0_weak_baseline", options.weakModel, options.trials, false);
      const r1Passes = await runArm(
        "R1_strong_reference",
        options.strongModel,
        options.strongTrials,
        false
      );
      const t1Passes = await runArm("T1_weak_lean_verify", options.weakModel, options.trials, true);

      const fisher = computeCapabilityFlipStats(t1Passes, options.trials, c0Passes, options.trials);

      problemReports.push({
        problemId: problem.meta.id,
        title: problem.meta.title,
        language: problem.meta.language,
        contextSha256: expectedSha,
        contextHashParityVerified: contextParityOk,
        c0Passes,
        c0Trials: options.trials,
        qualifiedZeroBaseline: c0Passes === 0,
        r1Passes,
        r1Trials: options.strongTrials,
        strongSolvable: r1Passes >= 1,
        t1Passes,
        t1Trials: options.trials,
        fisher,
        trials,
      });
    }

    return {
      schemaVersion: "1.0",
      mode: "capability-flip",
      generatedAtIso: new Date().toISOString(),
      provider: options.provider,
      weakModel: options.weakModel,
      strongModel: options.strongModel,
      trialsPerArm: options.trials,
      enforceContextHash: options.enforceContextHash,
      problems: problemReports,
    };
  } finally {
    if (prevEvalMode === undefined) delete process.env.VERIFIER_EVAL_MODE;
    else process.env.VERIFIER_EVAL_MODE = prevEvalMode;
  }
}

export function renderMarkdownReport(report: BenchmarkReport): string {
  const lines: string[] = [];
  lines.push(`# Capability-Flip Benchmark Report (0/${report.trialsPerArm} → Solved)`);
  lines.push("");
  lines.push(`- **Generated:** ${report.generatedAtIso}`);
  lines.push(`- **Provider:** \`${report.provider}\``);
  lines.push(`- **Weak Model:** \`${report.weakModel}\` | **Strong Model:** \`${report.strongModel}\``);
  lines.push(`- **Context Hash Parity Enforced:** ${report.enforceContextHash ? "Yes" : "No"}`);
  lines.push("");
  lines.push(
    "| Problem | Lang | `context_sha256` | C0 (Weak) | R1 (Strong) | T1 (Weak + `lean-verify`) | Fisher p (2-sided) | Verdict |"
  );
  lines.push("| :--- | :--- | :--- | :---: | :---: | :---: | :---: | :--- |");

  for (const p of report.problems) {
    const verdict = p.fisher.flagshipFlip
      ? "FLAGSHIP FLIP (p < 0.01)"
      : p.qualifiedZeroBaseline && p.strongSolvable && p.fisher.statisticallySignificantTwoSided
        ? "FLIPPED (p < 0.05)"
        : !p.qualifiedZeroBaseline
          ? "Disqualified (C0 > 0)"
          : !p.strongSolvable
            ? "Unsolvable (R1 = 0)"
            : "No Significant Flip";
    lines.push(
      `| \`${p.problemId}\` | ${p.language} | \`${p.contextSha256.slice(0, 12)}…\` | ${p.c0Passes}/${p.c0Trials} | ${p.r1Passes}/${p.r1Trials} | **${p.t1Passes}/${p.t1Trials}** | ${p.fisher.twoSidedPValue.toFixed(4)} | ${verdict} |`
    );
  }
  lines.push("");
  return lines.join("\n");
}

export interface OracleValidationEntry {
  readonly problemId: string;
  readonly contextSha256: string;
  readonly starterPassesVisible: boolean;
  readonly starterFailsOracle: boolean;
  readonly solutionPassesVisible: boolean;
  readonly solutionPassesOracle: boolean;
  readonly anchorExtracted: boolean;
  readonly ok: boolean;
}

export async function validateAllProblemOracles(
  problemsDir: string = DEFAULT_PROBLEMS_DIR
): Promise<OracleValidationEntry[]> {
  const problems = loadAllProblems(problemsDir);
  const results: OracleValidationEntry[] = [];
  const deps: AgentToolDeps = {
    anchor: new RealMfoLeanAnchor(),
    kernel: new RealLeanKernelVerifier(),
    llm: new RealCliLlmProvider({ provider: "cursor-agent", timeoutMs: 30_000 }),
  };

  for (const p of problems) {
    const starter = p.workspaceFiles[p.meta.targetFile]!;
    const solution = readReferenceSolution(p);

    const starterVis = runVisibleTests(p, starter);
    const starterOracle = runHiddenOracle(p, starter);
    const solVis = runVisibleTests(p, solution);
    const solOracle = runHiddenOracle(p, solution);

    let anchorExtracted = false;
    try {
      const targetPath = join(p.rootDir, "oracle", p.meta.referenceSolutionFile);
      const anchored = await extractLeanAnchor(
        {
          file: targetPath,
          symbol: p.meta.targetSymbol,
          obligations: p.meta.obligations,
          formalSpec: p.meta.formalSpec,
        },
        deps
      );
      anchorExtracted = anchored.anchorId.startsWith("sha256:") && anchored.anchorSource.includes("namespace Anchor");
    } catch {
      anchorExtracted = false;
    }

    const ok =
      starterVis.passed &&
      !starterOracle.passed &&
      solVis.passed &&
      solOracle.passed &&
      anchorExtracted;

    results.push({
      problemId: p.meta.id,
      contextSha256: p.contextSha256,
      starterPassesVisible: starterVis.passed,
      starterFailsOracle: !starterOracle.passed,
      solutionPassesVisible: solVis.passed,
      solutionPassesOracle: solOracle.passed,
      anchorExtracted,
      ok,
    });
  }
  return results;
}

function parseArg(argv: string[], flag: string): string | undefined {
  const idx = argv.indexOf(flag);
  if (idx < 0) return undefined;
  return argv[idx + 1];
}

async function cliMain(): Promise<void> {
  const args = process.argv.slice(2);
  if (args.includes("--validate-oracles")) {
    const res = await validateAllProblemOracles();
    process.stdout.write(JSON.stringify(res, null, 2) + "\n");
    const allOk = res.every((r) => r.ok);
    process.exit(allOk ? 0 : 1);
  }

  const trials = Number(parseArg(args, "--trials") ?? "10");
  const strongTrials = Number(parseArg(args, "--strong-trials") ?? "3");
  const provider = (parseArg(args, "--provider") ?? "cursor-agent") as CliProviderKind;
  const weakModel = parseArg(args, "--weak-model") ?? "";
  const strongModel = parseArg(args, "--strong-model") ?? "";
  const problemArg = parseArg(args, "--problem");
  const outJson = parseArg(args, "--out-json");
  const outMd = parseArg(args, "--out-md");
  const enforceContextHash = !args.includes("--no-enforce-context-hash");

  const report = await runCapabilityFlipBenchmark({
    provider,
    weakModel,
    strongModel,
    trials,
    strongTrials,
    enforceContextHash,
    problemIds: problemArg ? problemArg.split(",") : undefined,
  });

  const md = renderMarkdownReport(report);
  if (outJson) writeFileSync(resolve(outJson), JSON.stringify(report, null, 2) + "\n", "utf8");
  if (outMd) writeFileSync(resolve(outMd), md, "utf8");
  process.stdout.write(md);
}

const isEntrypoint =
  process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));
if (isEntrypoint) {
  cliMain().catch((err) => {
    process.stderr.write(String(err) + "\n");
    process.exit(1);
  });
}
