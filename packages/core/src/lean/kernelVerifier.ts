/**
 * Real Lean 4 kernel oracle + `#print axioms` audit + unsolved goal parser.
 * Spec: cli-llm-lean-verification.md §3
 */

import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, delimiter, join } from "node:path";
import type { MathFunctionObject, SourceSpan } from "../extraction/mathIr.js";
import type { LeanUnsolvedGoal } from "../agentTools/types.js";
import type { LeanAnchorArtifact } from "./mfoLeanAnchor.js";

export interface LeanDiagnosticMessage {
  readonly file: "Anchor.lean" | "Proof.lean" | "Check.lean";
  readonly line: number;
  readonly column: number;
  readonly severity: "error" | "warning" | "information";
  readonly message: string;
}

export interface KernelCheckOutcome {
  readonly typechecked: boolean;
  readonly diagnostics: readonly LeanDiagnosticMessage[];
  readonly axiomsUsed: readonly string[];
  readonly unauthorizedAxioms: readonly string[];
  readonly triggeredMfoAssumptions: readonly {
    readonly axiomName: string;
    readonly span?: SourceSpan;
  }[];
}

export interface LeanKernelVerifier {
  check(
    anchor: LeanAnchorArtifact,
    candidateProofSource: string,
    mfo: MathFunctionObject,
    token: { readonly isCancellationRequested: boolean }
  ): Promise<KernelCheckOutcome>;
}

/** Standard Class-1 Lean 4 foundational axioms permitted for `Verified`. */
export const CLASS1_STANDARD_AXIOMS = new Set([
  "propext",
  "Classical.choice",
  "Quot.sound",
]);

/** Forbidden Lean escape hatches (pre-kernel scan). */
export const FORBIDDEN_LEAN_PATTERNS: readonly RegExp[] = [
  /@\[implemented_by\]/,
  /@\[extern\]/,
  /@\[csimp\]/,
  /\bunsafe\b/,
  /\belab\b/,
  /\bmacro\b/,
  /IO\.Process/,
];

export function scanForbiddenLean(proofSource: string): readonly string[] {
  const hits: string[] = [];
  for (const re of FORBIDDEN_LEAN_PATTERNS) {
    if (re.test(proofSource)) {
      hits.push(re.source);
    }
  }
  return hits;
}

/**
 * Cross-platform Lean 4 binary resolver.
 * Checks explicit override, LEAN_BIN, PATH, and elan default locations (including Windows %USERPROFILE%\.elan\bin\lean.exe).
 */
export function resolveLeanBinary(
  overridePath?: string,
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform
): string | undefined {
  const exe = platform === "win32" ? "lean.exe" : "lean";
  const candidates: string[] = [];

  if (overridePath) candidates.push(overridePath);
  if (env.LEAN_BIN) candidates.push(env.LEAN_BIN);

  const pathEnv = env.PATH ?? env.Path ?? "";
  for (const dir of pathEnv.split(delimiter)) {
    if (!dir) continue;
    candidates.push(join(dir, exe));
  }

  const userHome =
    platform === "win32"
      ? env.USERPROFILE || homedir()
      : env.HOME || homedir();
  if (userHome) {
    candidates.push(join(userHome, ".elan", "bin", exe));
  }

  for (const cand of candidates) {
    if (cand && existsSync(cand)) return cand;
  }
  return undefined;
}

export function resolveLakeBinary(
  overridePath?: string,
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform
): string | undefined {
  const exe = platform === "win32" ? "lake.exe" : "lake";
  const candidates: string[] = [];
  if (overridePath) candidates.push(overridePath);
  if (env.LAKE_BIN) candidates.push(env.LAKE_BIN);
  const pathEnv = env.PATH ?? env.Path ?? "";
  for (const dir of pathEnv.split(delimiter)) {
    if (!dir) continue;
    candidates.push(join(dir, exe));
  }
  const userHome =
    platform === "win32"
      ? env.USERPROFILE || homedir()
      : env.HOME || homedir();
  if (userHome) {
    candidates.push(join(userHome, ".elan", "bin", exe));
  }
  for (const cand of candidates) {
    if (cand && existsSync(cand)) return cand;
  }
  return undefined;
}

interface LeanProcessResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

function runLeanCommand(
  leanBin: string,
  args: readonly string[],
  cwd: string,
  extraLeanPath: string | undefined,
  timeoutMs: number
): Promise<LeanProcessResult> {
  return new Promise((resolvePromise, rejectPromise) => {
    const env: NodeJS.ProcessEnv = { ...process.env };
    if (extraLeanPath) {
      env.LEAN_PATH = env.LEAN_PATH
        ? `${extraLeanPath}${delimiter}${env.LEAN_PATH}`
        : extraLeanPath;
    }

    const child = spawn(leanBin, [...args], {
      shell: false,
      cwd,
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let totalBytes = 0;
    const maxBytes = 2 * 1024 * 1024;
    let settled = false;

    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        try {
          child.kill("SIGTERM");
        } catch {
          // ignore
        }
        resolvePromise({
          exitCode: 124,
          stdout: Buffer.concat(stdoutChunks).toString("utf8"),
          stderr: `Lean kernel timed out after ${timeoutMs}ms\n${Buffer.concat(stderrChunks).toString("utf8")}`,
        });
      }
    }, timeoutMs);

    child.stdout.on("data", (chunk: Buffer) => {
      if (totalBytes < maxBytes) {
        stdoutChunks.push(chunk);
        totalBytes += chunk.length;
      }
    });
    child.stderr.on("data", (chunk: Buffer) => {
      if (totalBytes < maxBytes) {
        stderrChunks.push(chunk);
        totalBytes += chunk.length;
      }
    });
    child.on("error", (err) => {
      clearTimeout(timer);
      if (!settled) {
        settled = true;
        rejectPromise(err);
      }
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (!settled) {
        settled = true;
        resolvePromise({
          exitCode: code ?? 1,
          stdout: Buffer.concat(stdoutChunks).toString("utf8"),
          stderr: Buffer.concat(stderrChunks).toString("utf8"),
        });
      }
    });
  });
}

function classifyFileName(
  fileName: string | undefined,
  fallback: LeanDiagnosticMessage["file"]
): LeanDiagnosticMessage["file"] {
  const base = fileName ? basename(fileName) : "";
  if (base === "Anchor.lean") return "Anchor.lean";
  if (base === "Proof.lean") return "Proof.lean";
  if (base === "Check.lean") return "Check.lean";
  return fallback;
}

function parseLeanJsonOutput(
  stdout: string,
  stderr: string,
  fallbackFile: LeanDiagnosticMessage["file"]
): LeanDiagnosticMessage[] {
  const messages: LeanDiagnosticMessage[] = [];
  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    if (line.startsWith("{")) {
      try {
        const parsed = JSON.parse(line) as {
          fileName?: string;
          pos?: { line?: number; column?: number } | null;
          severity?: string;
          data?: string;
        };
        const sev =
          parsed.severity === "error" ||
          parsed.severity === "warning" ||
          parsed.severity === "information"
            ? parsed.severity
            : "information";
        messages.push({
          file: classifyFileName(parsed.fileName, fallbackFile),
          line: parsed.pos?.line ?? 1,
          column: (parsed.pos?.column ?? 0) + 1,
          severity: sev,
          message: String(parsed.data ?? ""),
        });
        continue;
      } catch {
        // fall through
      }
    }
    // Non-JSON line on stdout
    messages.push({
      file: fallbackFile,
      line: 1,
      column: 1,
      severity: "error",
      message: line,
    });
  }

  const trimmedErr = stderr.trim();
  if (trimmedErr) {
    messages.push({
      file: fallbackFile,
      line: 1,
      column: 1,
      severity: "error",
      message: trimmedErr,
    });
  }
  return messages;
}

export function parseAxiomsFromDiagnostics(
  diagnostics: readonly LeanDiagnosticMessage[]
): {
  readonly axiomsUsed: readonly string[];
  readonly sawAxiomReport: boolean;
} {
  const axioms = new Set<string>();
  let sawAxiomReport = false;

  for (const d of diagnostics) {
    if (d.file !== "Check.lean") continue;
    const depMatch = /depends on axioms:\s*\[([^\]]*)\]/.exec(d.message);
    if (depMatch) {
      sawAxiomReport = true;
      const items = depMatch[1]!
        .split(",")
        .map((s) => s.trim())
        .filter((s) => s.length > 0);
      for (const ax of items) axioms.add(ax);
      continue;
    }
    if (/does not depend on any axioms/.test(d.message)) {
      sawAxiomReport = true;
    }
  }

  return { axiomsUsed: Array.from(axioms), sawAxiomReport };
}

export function extractUnsolvedGoals(
  diagnostics: readonly LeanDiagnosticMessage[],
  anchor: LeanAnchorArtifact,
  mfo: MathFunctionObject
): LeanUnsolvedGoal[] {
  const goals: LeanUnsolvedGoal[] = [];
  for (const d of diagnostics) {
    if (d.severity !== "error") continue;
    const hasTurnstile = d.message.includes("⊢");
    const isUnsolved = /unsolved goals/i.test(d.message) || hasTurnstile;
    if (!isUnsolved && d.file !== "Proof.lean" && d.file !== "Check.lean") continue;

    // Try to locate provenance span key from symbols mentioned in the diagnostic
    let matchedKey: string | undefined;
    for (const [anchorSym, spanKey] of Object.entries(anchor.provenanceIndex)) {
      if (d.message.includes(anchorSym) || d.message.includes(spanKey)) {
        matchedKey = spanKey;
        break;
      }
    }
    if (!matchedKey) {
      // Fallback to first loop or first clause or function definition in sourceMap
      matchedKey =
        Object.keys(mfo.sourceMap).find((k) => k.startsWith("loop_")) ??
        Object.keys(mfo.sourceMap).find((k) => k.startsWith("clause_")) ??
        Object.keys(mfo.sourceMap)[0];
    }

    const mappedSourceSpan = matchedKey ? mfo.sourceMap[matchedKey] : undefined;
    goals.push({
      line: d.line,
      column: d.column,
      goalState: d.message,
      mfoSpanKey: matchedKey,
      mappedSourceSpan,
    });
  }
  return goals;
}

export interface RealLeanKernelOptions {
  readonly leanBinaryPath?: string;
  readonly timeoutMs?: number;
  readonly oleanCacheDir?: string;
}

/**
 * Real Lean 4 kernel verifier using `lean -R <dir> -o ... --json` with `#print axioms` auditing.
 */
export class RealLeanKernelVerifier implements LeanKernelVerifier {
  constructor(private readonly options: RealLeanKernelOptions = {}) {}

  async check(
    anchor: LeanAnchorArtifact,
    candidateProofSource: string,
    mfo: MathFunctionObject,
    token: { readonly isCancellationRequested: boolean }
  ): Promise<KernelCheckOutcome> {
    if (token.isCancellationRequested) {
      return {
        typechecked: false,
        diagnostics: [
          { file: "Proof.lean", line: 1, column: 1, severity: "error", message: "cancelled" },
        ],
        axiomsUsed: [],
        unauthorizedAxioms: [],
        triggeredMfoAssumptions: [],
      };
    }

    // 1. Pre-kernel forbidden escape hatch scan
    const forbidden = scanForbiddenLean(candidateProofSource);
    if (forbidden.length > 0) {
      return {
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
      };
    }

    // 2. Verify Anchor.lean + Check.lean integrity
    const expectedSha = createHash("sha256")
      .update(anchor.anchorSource)
      .update("\n---CHECK---\n")
      .update(anchor.checkHarnessSource)
      .digest("hex");
    if (anchor.anchorSha256 && expectedSha !== anchor.anchorSha256) {
      return {
        typechecked: false,
        diagnostics: [
          {
            file: "Anchor.lean",
            line: 1,
            column: 1,
            severity: "error",
            message: `Anchor integrity mismatch: expected ${anchor.anchorSha256}, computed ${expectedSha}`,
          },
        ],
        axiomsUsed: [],
        unauthorizedAxioms: ["ANCHOR_INTEGRITY_MISMATCH"],
        triggeredMfoAssumptions: [],
      };
    }

    // 3. Resolve Lean binary
    const leanBin = resolveLeanBinary(this.options.leanBinaryPath);
    if (!leanBin) {
      return {
        typechecked: false,
        diagnostics: [
          {
            file: "Check.lean",
            line: 1,
            column: 1,
            severity: "error",
            message:
              "Lean 4 binary not found on PATH or in ~/.elan/bin. Install Lean 4 via elan or set LEAN_BIN.",
          },
        ],
        axiomsUsed: [],
        unauthorizedAxioms: [],
        triggeredMfoAssumptions: [],
      };
    }

    const timeoutMs = this.options.timeoutMs ?? 30_000;
    const runDir = mkdtempSync(join(tmpdir(), "lean-verify-"));
    const allDiagnostics: LeanDiagnosticMessage[] = [];

    try {
      const anchorPath = join(runDir, "Anchor.lean");
      const anchorOleanPath = join(runDir, "Anchor.olean");
      const proofPath = join(runDir, "Proof.lean");
      const proofOleanPath = join(runDir, "Proof.olean");
      const checkPath = join(runDir, "Check.lean");

      writeFileSync(anchorPath, anchor.anchorSource, "utf8");
      writeFileSync(proofPath, candidateProofSource, "utf8");
      writeFileSync(checkPath, anchor.checkHarnessSource, "utf8");

      // Step A: Compile Anchor.lean (with optional .olean cache)
      const useCache = process.env.VERIFIER_EVAL_MODE !== "1";
      const cacheRoot =
        this.options.oleanCacheDir ??
        (process.env.VERIFIER_CACHE_DIR
          ? join(process.env.VERIFIER_CACHE_DIR, "oleans")
          : join(tmpdir(), "lean-verify-oleans"));
      const cachedAnchorOlean = join(cacheRoot, `${anchor.anchorSha256}.olean`);

      let anchorOk = false;
      if (useCache && existsSync(cachedAnchorOlean)) {
        try {
          copyFileSync(cachedAnchorOlean, anchorOleanPath);
          anchorOk = true;
        } catch {
          anchorOk = false;
        }
      }

      if (!anchorOk) {
        const anchorRes = await runLeanCommand(
          leanBin,
          ["-R", runDir, "-o", anchorOleanPath, "--json", anchorPath],
          runDir,
          undefined,
          timeoutMs
        );
        const anchorDiags = parseLeanJsonOutput(anchorRes.stdout, anchorRes.stderr, "Anchor.lean");
        allDiagnostics.push(...anchorDiags);
        if (anchorRes.exitCode !== 0 || anchorDiags.some((d) => d.severity === "error")) {
          return {
            typechecked: false,
            diagnostics: allDiagnostics,
            axiomsUsed: [],
            unauthorizedAxioms: [],
            triggeredMfoAssumptions: [],
          };
        }
        if (useCache && existsSync(anchorOleanPath)) {
          try {
            mkdirSync(cacheRoot, { recursive: true });
            copyFileSync(anchorOleanPath, cachedAnchorOlean);
          } catch {
            // non-fatal cache write error
          }
        }
      }

      // Step B: Compile Proof.lean against Anchor.olean
      const proofRes = await runLeanCommand(
        leanBin,
        ["-R", runDir, "-o", proofOleanPath, "--json", proofPath],
        runDir,
        runDir,
        timeoutMs
      );
      const proofDiags = parseLeanJsonOutput(proofRes.stdout, proofRes.stderr, "Proof.lean");
      allDiagnostics.push(...proofDiags);
      if (proofRes.exitCode !== 0 || proofDiags.some((d) => d.severity === "error")) {
        return {
          typechecked: false,
          diagnostics: allDiagnostics,
          axiomsUsed: [],
          unauthorizedAxioms: [],
          triggeredMfoAssumptions: [],
        };
      }

      // Step C: Check Check.lean (pinned theorem signatures + #print axioms)
      const checkRes = await runLeanCommand(
        leanBin,
        ["-R", runDir, "--json", checkPath],
        runDir,
        runDir,
        timeoutMs
      );
      const checkDiags = parseLeanJsonOutput(checkRes.stdout, checkRes.stderr, "Check.lean");
      allDiagnostics.push(...checkDiags);

      const hasErrors =
        checkRes.exitCode !== 0 || allDiagnostics.some((d) => d.severity === "error");

      // Step D: Audit `#print axioms` against 3-tier policy
      const { axiomsUsed } = parseAxiomsFromDiagnostics(allDiagnostics);
      const unauthorizedAxioms: string[] = [];
      const triggeredMfoAssumptions: { readonly axiomName: string; readonly span?: SourceSpan }[] = [];

      for (const ax of axiomsUsed) {
        if (CLASS1_STANDARD_AXIOMS.has(ax)) {
          continue;
        }
        if (ax.startsWith("Anchor.MfoAssumptions.") || ax.startsWith("MfoAssumptions.")) {
          const fullName = ax.startsWith("Anchor.") ? ax : `Anchor.${ax}`;
          const spanKey = anchor.provenanceIndex[fullName];
          const span = spanKey ? mfo.sourceMap[spanKey] : undefined;
          triggeredMfoAssumptions.push({ axiomName: fullName, span });
          continue;
        }
        unauthorizedAxioms.push(ax);
      }

      const typechecked = !hasErrors && unauthorizedAxioms.length === 0;
      return {
        typechecked,
        diagnostics: allDiagnostics,
        axiomsUsed,
        unauthorizedAxioms,
        triggeredMfoAssumptions,
      };
    } finally {
      try {
        rmSync(runDir, { recursive: true, force: true });
      } catch {
        // ignore cleanup failure
      }
    }
  }
}

/**
 * Stub: does not invoke Lean/Lake. Always returns non-typechecked outcome.
 * Kept for backwards compatibility with scaffold smoke tests.
 */
export class StubLeanKernelVerifier implements LeanKernelVerifier {
  async check(
    anchor: LeanAnchorArtifact,
    candidateProofSource: string,
    mfo: MathFunctionObject,
    token: { readonly isCancellationRequested: boolean }
  ): Promise<KernelCheckOutcome> {
    void anchor;
    void candidateProofSource;
    void mfo;
    if (token.isCancellationRequested) {
      return {
        typechecked: false,
        diagnostics: [
          {
            file: "Proof.lean",
            line: 1,
            column: 1,
            severity: "error",
            message: "cancelled",
          },
        ],
        axiomsUsed: [],
        unauthorizedAxioms: [],
        triggeredMfoAssumptions: [],
      };
    }
    return {
      typechecked: false,
      diagnostics: [
        {
          file: "Check.lean",
          line: 1,
          column: 1,
          severity: "information",
          message:
            "StubLeanKernelVerifier — use RealLeanKernelVerifier for live Lean 4 checks",
        },
      ],
      axiomsUsed: [],
      unauthorizedAxioms: [],
      triggeredMfoAssumptions: [],
    };
  }
}
