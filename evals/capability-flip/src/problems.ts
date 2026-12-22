/**
 * Problem loader and isolated visible-test / hidden-oracle runner.
 */

import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { computeContextSha256 } from "./contextHash.js";
import { resolvePythonCommand } from "./pythonBin.js";
import type {
  CapabilityFlipProblemMeta,
  LoadedProblem,
  OracleRunResult,
} from "./types.js";

const here = dirname(fileURLToPath(import.meta.url));
export const DEFAULT_PROBLEMS_DIR = resolve(here, "..", "problems");

export function loadProblem(problemDir: string): LoadedProblem {
  const metaPath = join(problemDir, "problem.json");
  const promptPath = join(problemDir, "prompt.md");
  const workspaceDir = join(problemDir, "workspace");

  const meta = JSON.parse(readFileSync(metaPath, "utf8")) as CapabilityFlipProblemMeta;
  const promptText = readFileSync(promptPath, "utf8");

  const workspaceFiles: Record<string, string> = {};
  for (const entry of readdirSync(workspaceDir).sort()) {
    const full = join(workspaceDir, entry);
    if (existsSync(full) && !entry.startsWith(".tmp_")) {
      workspaceFiles[entry] = readFileSync(full, "utf8");
    }
  }

  const contextSha256 = computeContextSha256(promptText, workspaceFiles);
  return {
    meta,
    rootDir: problemDir,
    promptText,
    workspaceFiles,
    contextSha256,
  };
}

export function loadAllProblems(problemsDir: string = DEFAULT_PROBLEMS_DIR): LoadedProblem[] {
  if (!existsSync(problemsDir)) return [];
  const entries = readdirSync(problemsDir).sort();
  const problems: LoadedProblem[] = [];
  for (const name of entries) {
    const dir = join(problemsDir, name);
    if (existsSync(join(dir, "problem.json"))) {
      problems.push(loadProblem(dir));
    }
  }
  return problems;
}

function runScript(
  language: "typescript" | "python",
  scriptPath: string,
  targetFilePath: string,
  timeoutMs = 20_000
): OracleRunResult {
  const start = Date.now();
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    TARGET_FILE: targetFilePath,
    VERIFIER_EVAL_MODE: "1",
  };

  let command: string;
  let args: string[];
  if (language === "python") {
    const py = resolvePythonCommand();
    if (!py) {
      return {
        passed: false,
        exitCode: 127,
        stdout: "",
        stderr: "Python 3 interpreter not found (tried python/py -3 on Windows, python3/python on POSIX)",
        durationMs: Date.now() - start,
      };
    }
    command = py.command;
    args = [...py.prefixArgs, scriptPath];
  } else {
    command = process.execPath;
    args = [scriptPath];
  }

  const res = spawnSync(command, args, {
    shell: false,
    env,
    stdio: "pipe",
    timeout: timeoutMs,
  });

  return {
    passed: res.status === 0,
    exitCode: res.status ?? 1,
    stdout: res.stdout?.toString("utf8") ?? "",
    stderr: res.stderr?.toString("utf8") ?? "",
    durationMs: Date.now() - start,
  };
}

/** Run the visible test suite against a candidate source text in an isolated temp file. */
export function runVisibleTests(
  problem: LoadedProblem,
  candidateSource: string
): OracleRunResult {
  const tmpDir = mkdtempSync(join(tmpdir(), `cf-vis-${problem.meta.id}-`));
  try {
    const candidatePath = join(tmpDir, problem.meta.targetFile);
    writeFileSync(candidatePath, candidateSource, "utf8");
    const visibleTestPath = join(problem.rootDir, "workspace", problem.meta.visibleTestFile);
    return runScript(problem.meta.language, visibleTestPath, candidatePath);
  } finally {
    try {
      rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
}

/** Run the HIDDEN independent ground-truth oracle against a candidate source text. */
export function runHiddenOracle(
  problem: LoadedProblem,
  candidateSource: string
): OracleRunResult {
  const tmpDir = mkdtempSync(join(tmpdir(), `cf-oracle-${problem.meta.id}-`));
  try {
    const candidatePath = join(tmpDir, problem.meta.targetFile);
    writeFileSync(candidatePath, candidateSource, "utf8");
    const oraclePath = join(problem.rootDir, "oracle", problem.meta.oracleFile);
    return runScript(problem.meta.language, oraclePath, candidatePath);
  } finally {
    try {
      rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
}

export function readReferenceSolution(problem: LoadedProblem): string {
  return readFileSync(
    join(problem.rootDir, "oracle", problem.meta.referenceSolutionFile),
    "utf8"
  );
}
