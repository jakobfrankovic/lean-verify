/**
 * Real CLI LLM subprocess provider (`child_process.spawn`, `shell: false`, stdin streaming).
 * Supports cursor-agent (agent), claude-code, codex, gemini, ollama, llm, and custom.
 * Safe Windows .exe/.ps1/.cmd resolution without shell injection.
 * Spec: cli-llm-lean-verification.md §1
 */

import { spawn } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, extname, isAbsolute, join } from "node:path";
import type { CancellationToken } from "../extraction/pluginBoundary.js";

export type CliProviderKind =
  | "cursor-agent"
  | "agent"
  | "claude-code"
  | "codex"
  | "gemini"
  | "ollama"
  | "llm"
  | "custom";

export interface CliLlmConfig {
  readonly provider: CliProviderKind;
  readonly binaryPath?: string;
  readonly modelOverride?: string;
  readonly customArgs?: readonly string[];
  readonly timeoutMs: number;
}

export interface CliLlmProvider {
  readonly config: CliLlmConfig;
  invoke(
    promptStdin: string,
    token: CancellationToken
  ): Promise<{ readonly rawStdout: string; readonly leanModuleSource: string }>;
}

/**
 * Default non-interactive, read-only argv profiles.
 * Model flags are OMITTED by default to inherit the user's CLI configuration.
 */
export const PROVIDER_ARGV_PROFILES: Readonly<
  Record<Exclude<CliProviderKind, "custom" | "ollama">, readonly string[]>
> = {
  "cursor-agent": ["--print", "--output-format", "text", "--mode", "ask", "--trust"],
  agent: ["--print", "--output-format", "text", "--mode", "ask", "--trust"],
  "claude-code": ["-p", "--output-format", "json", "--tools", ""],
  codex: ["exec", "--sandbox", "read-only", "--skip-git-repo-check", "-"],
  gemini: ["-p", "", "--output-format", "json"],
  llm: ["--no-stream"],
};

export const PROVIDER_DEFAULT_BINARIES: Readonly<Record<CliProviderKind, string>> = {
  "cursor-agent": "agent",
  agent: "agent",
  "claude-code": "claude",
  codex: "codex",
  gemini: "gemini",
  ollama: "ollama",
  llm: "llm",
  custom: "",
};

/** Build binary + argv for a given CliLlmConfig, omitting model flags unless modelOverride is set. */
export function buildProviderCommand(config: CliLlmConfig): {
  readonly binary: string;
  readonly args: readonly string[];
} {
  const override = config.modelOverride?.trim();
  const binary = config.binaryPath?.trim() || PROVIDER_DEFAULT_BINARIES[config.provider];

  if (config.provider === "custom") {
    if (!binary) {
      throw new Error("CliLlmConfig: custom provider requires binaryPath");
    }
    const rawArgs = config.customArgs ?? [];
    const args: string[] = [];
    for (const a of rawArgs) {
      if (a.includes("{{model}}")) {
        if (override) args.push(a.replace(/\{\{model\}\}/g, override));
      } else {
        args.push(a);
      }
    }
    return { binary, args };
  }

  if (config.provider === "ollama") {
    const model = override || "qwen2.5-coder";
    return { binary, args: ["run", model, "--nowordwrap"] };
  }

  const baseArgs = [...PROVIDER_ARGV_PROFILES[config.provider]];
  if (override) {
    if (
      config.provider === "cursor-agent" ||
      config.provider === "agent" ||
      config.provider === "claude-code"
    ) {
      baseArgs.push("--model", override);
    } else {
      baseArgs.push("-m", override);
    }
  }
  if (config.customArgs && config.customArgs.length > 0) {
    baseArgs.push(...config.customArgs);
  }
  return { binary, args: baseArgs };
}

const UNSAFE_WIN_CMD_CHARS = /[\r\n\0&|<>^%!"]/;

/**
 * Resolve executable safely across POSIX and Windows (.exe / .ps1 / .cmd / .bat)
 * without enabling shell interpolation on prompt text (prompt is always piped via stdin).
 */
export function resolveExecutableForSpawn(
  binary: string,
  args: readonly string[],
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env
): { readonly command: string; readonly args: readonly string[] } {
  if (platform !== "win32") {
    return { command: binary, args: [...args] };
  }

  const resolved = findWindowsExecutable(binary, env) ?? binary;
  const ext = extname(resolved).toLowerCase();

  if (ext === ".ps1") {
    return {
      command: "powershell.exe",
      args: ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", resolved, ...args],
    };
  }

  if (ext === ".cmd" || ext === ".bat") {
    for (const a of args) {
      if (UNSAFE_WIN_CMD_CHARS.test(a)) {
        throw new Error(
          `Refusing to pass unsafe argument to Windows batch wrapper "${resolved}": ${JSON.stringify(a)}`
        );
      }
    }
    const comspec = env.ComSpec || env.COMSPEC || "cmd.exe";
    return {
      command: comspec,
      args: ["/d", "/s", "/c", resolved, ...args],
    };
  }

  return { command: resolved, args: [...args] };
}

function findWindowsExecutable(binary: string, env: NodeJS.ProcessEnv): string | undefined {
  // Prefer native .exe, then .ps1 (safe PowerShell -File), then .cmd/.bat
  const preferredExts = [".exe", ".ps1", ".cmd", ".bat"];

  if (isAbsolute(binary) || binary.includes("\\") || binary.includes("/")) {
    if (existsSync(binary)) return binary;
    for (const ext of preferredExts) {
      if (existsSync(binary + ext)) return binary + ext;
    }
    return undefined;
  }

  const pathEnv = env.PATH ?? env.Path ?? "";
  const dirs = pathEnv.split(delimiter).filter((d) => d.length > 0);
  const hasExt = extname(binary).length > 0;

  for (const dir of dirs) {
    if (hasExt) {
      const candidate = join(dir, binary);
      if (existsSync(candidate)) return candidate;
    } else {
      for (const ext of preferredExts) {
        const candidate = join(dir, binary + ext);
        if (existsSync(candidate)) return candidate;
      }
    }
  }
  return undefined;
}

/** Strip ANSI CSI/OSC escape codes from CLI output. */
export function stripAnsi(text: string): string {
  // eslint-disable-next-line no-control-regex
  return text.replace(/\x1B\[[0-?]*[ -/]*[@-~]/g, "").replace(/\x1B\][^\x07]*\x07/g, "");
}

/** Unwrap common CLI JSON envelopes (`{ result }`, `{ response }`, `{ text }`, `{ content }`). */
export function unwrapCliOutput(rawStdout: string): string {
  const cleaned = stripAnsi(rawStdout).trim();
  if (!cleaned) return "";
  if (cleaned.startsWith("{") && cleaned.endsWith("}")) {
    try {
      const parsed = JSON.parse(cleaned) as Record<string, unknown>;
      for (const key of ["result", "response", "text", "output", "message"]) {
        if (typeof parsed[key] === "string") return parsed[key]!;
      }
      if (Array.isArray(parsed.content)) {
        const texts = parsed.content
          .map((c) =>
            typeof c === "object" && c !== null && typeof (c as Record<string, unknown>).text === "string"
              ? String((c as Record<string, unknown>).text)
              : ""
          )
          .filter(Boolean);
        if (texts.length > 0) return texts.join("\n");
      }
    } catch {
      // treat as plain text
    }
  }
  return cleaned;
}

/** Extract Lean 4 module source from a fenced ```lean ... ``` block or raw output. */
export function extractLeanCodeBlock(text: string): string {
  const unwrapped = unwrapCliOutput(text);
  const fenceRegex = /```(?:lean4?|)\s*\r?\n([\s\S]*?)```/gi;
  let lastMatch: string | undefined;
  let m: RegExpExecArray | null;
  while ((m = fenceRegex.exec(unwrapped)) !== null) {
    lastMatch = m[1]!;
  }
  if (lastMatch !== undefined) {
    return lastMatch.trim() + "\n";
  }
  const importIdx = unwrapped.indexOf("import Anchor");
  if (importIdx >= 0) {
    return unwrapped.slice(importIdx).trim() + "\n";
  }
  return unwrapped.trim() + "\n";
}

export function buildChildSynthesisEnv(
  baseEnv: NodeJS.ProcessEnv = process.env
): NodeJS.ProcessEnv {
  const prevDepth = Number(baseEnv.VERIFIER_AGENT_DEPTH ?? "0");
  const nextDepth = Number.isFinite(prevDepth) ? prevDepth + 1 : 1;
  return {
    ...baseEnv,
    VERIFIER_INTERNAL_SYNTH: "1",
    VERIFIER_AGENT_DEPTH: String(nextDepth),
  };
}

/**
 * Real CLI LLM subprocess provider (`shell: false`, stdin prompt streaming, recursion-guarded).
 */
export class RealCliLlmProvider implements CliLlmProvider {
  constructor(public readonly config: CliLlmConfig) {}

  async invoke(
    promptStdin: string,
    token: CancellationToken
  ): Promise<{ readonly rawStdout: string; readonly leanModuleSource: string }> {
    if (token.isCancellationRequested) {
      throw new Error("CliLlmProvider cancelled before spawn");
    }

    const { binary, args } = buildProviderCommand(this.config);
    const { command, args: spawnArgs } = resolveExecutableForSpawn(binary, args);
    const childEnv = buildChildSynthesisEnv(process.env);
    const maxBytes = 2 * 1024 * 1024;
    const timeoutMs = this.config.timeoutMs > 0 ? this.config.timeoutMs : 60_000;

    // Isolated empty scratch directory (0500 on POSIX so agentic CLIs cannot read workspace MCP configs or write files)
    const scratchDir = mkdtempSync(join(tmpdir(), "lean-verify-llm-"));
    if (process.platform !== "win32") {
      try {
        chmodSync(scratchDir, 0o500);
      } catch {
        // non-fatal
      }
    }

    try {
      const rawStdout = await new Promise<string>((resolvePromise, rejectPromise) => {
        const isPosix = process.platform !== "win32";
        const child = spawn(command, [...spawnArgs], {
          shell: false,
          cwd: scratchDir,
          env: childEnv,
          stdio: ["pipe", "pipe", "pipe"],
          detached: isPosix,
        });

        const stdoutChunks: Buffer[] = [];
        const stderrChunks: Buffer[] = [];
        let stdoutBytes = 0;
        let stderrBytes = 0;
        let settled = false;
        let killEscalation: NodeJS.Timeout | undefined;

        const terminateTree = (reason: string): void => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          try {
            if (isPosix && child.pid) {
              process.kill(-child.pid, "SIGTERM");
            } else {
              child.kill("SIGTERM");
            }
          } catch {
            // ignore
          }
          killEscalation = setTimeout(() => {
            try {
              if (isPosix && child.pid) {
                process.kill(-child.pid, "SIGKILL");
              } else {
                child.kill("SIGKILL");
              }
            } catch {
              // ignore
            }
          }, 2000);
          killEscalation.unref();
          rejectPromise(new Error(reason));
        };

        const timer = setTimeout(() => {
          terminateTree(`CLI LLM provider "${this.config.provider}" timed out after ${timeoutMs}ms`);
        }, timeoutMs);

        token.onCancellationRequested?.(() => {
          terminateTree(`CLI LLM provider "${this.config.provider}" cancelled`);
        });

        child.stdout.on("data", (chunk: Buffer) => {
          if (stdoutBytes < maxBytes) {
            stdoutChunks.push(chunk);
            stdoutBytes += chunk.length;
          }
        });
        child.stderr.on("data", (chunk: Buffer) => {
          if (stderrBytes < maxBytes) {
            stderrChunks.push(chunk);
            stderrBytes += chunk.length;
          }
        });

        child.on("error", (err) => {
          clearTimeout(timer);
          if (killEscalation) clearTimeout(killEscalation);
          if (!settled) {
            settled = true;
            const errno = err as NodeJS.ErrnoException;
            if (errno.code === "ENOENT") {
              rejectPromise(new Error(missingCliLlmMessage(command)));
              return;
            }
            rejectPromise(
              new Error(`Failed to spawn CLI LLM "${command}": ${err.message}`)
            );
          }
        });

        child.on("close", (code) => {
          clearTimeout(timer);
          if (killEscalation) clearTimeout(killEscalation);
          if (settled) return;
          settled = true;
          const out = Buffer.concat(stdoutChunks).toString("utf8");
          const errOut = Buffer.concat(stderrChunks).toString("utf8");
          if (code !== 0 && !out.trim()) {
            rejectPromise(
              new Error(
                `CLI LLM "${command}" exited with code ${code ?? -1}: ${errOut.trim()}`
              )
            );
            return;
          }
          resolvePromise(out);
        });

        // Stream prompt exclusively via stdin
        child.stdin.on("error", () => {
          // ignore EPIPE if child closed stdin early
        });
        child.stdin.end(promptStdin, "utf8");
      });

      return {
        rawStdout,
        leanModuleSource: extractLeanCodeBlock(rawStdout),
      };
    } finally {
      if (process.platform !== "win32") {
        try {
          chmodSync(scratchDir, 0o700);
        } catch {
          // ignore
        }
      }
      try {
        rmSync(scratchDir, { recursive: true, force: true });
      } catch {
        // ignore
      }
    }
  }
}

/**
 * Stub provider — never spawns a real CLI.
 * Tests / repair-loop mocks can subclass or replace this.
 */
export class StubCliLlmProvider implements CliLlmProvider {
  constructor(public readonly config: CliLlmConfig) {}

  async invoke(
    promptStdin: string,
    token: CancellationToken
  ): Promise<{ readonly rawStdout: string; readonly leanModuleSource: string }> {
    void promptStdin;
    if (token.isCancellationRequested) {
      throw new Error("CliLlmProvider cancelled");
    }
    const leanModuleSource = [
      "import Anchor",
      "namespace Proof",
      "-- StubCliLlmProvider — no live CLI LLM configured",
      "end Proof",
      "",
    ].join("\n");
    return { rawStdout: leanModuleSource, leanModuleSource };
  }
}

/** User-facing error when the coding CLI needed to write a proof is not installed. */
export function missingCliLlmMessage(program: string): string {
  return (
    `Missing coding CLI "${program}". ` +
    `verify needs ${program} to write the proof. ` +
    `Install ${program}, or pass --provider to use another supported CLI.`
  );
}

export function isRecursiveSynthesisBlocked(env: NodeJS.ProcessEnv = process.env): boolean {
  if (env.VERIFIER_INTERNAL_SYNTH === "1") return true;
  const depth = Number(env.VERIFIER_AGENT_DEPTH ?? "0");
  return Number.isFinite(depth) && depth >= 1;
}

export const ERR_RECURSIVE_SYNTHESIS_BLOCKED = "ERR_RECURSIVE_SYNTHESIS_BLOCKED";
