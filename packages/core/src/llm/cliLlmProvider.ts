/**
 * CLI LLM subprocess provider (stub).
 * Spec: cli-llm-lean-verification.md §1
 *
 * TODO(llm):
 * - Resolve provider binary + argv profiles (cursor-agent, claude-code, codex, …)
 * - spawn(bin, argv, { shell: false, stdio: pipe, detached })
 * - Inject VERIFIER_INTERNAL_SYNTH / VERIFIER_AGENT_DEPTH recursion guards
 * - Strip tools/MCP; bounded stdout; SIGTERM→SIGKILL cancel
 */

import type { CancellationToken } from "../extraction/pluginBoundary.js";

export type CliProviderKind =
  | "cursor-agent"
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

/** Default provider argv sketches (not executed by stub). */
export const PROVIDER_ARGV_PROFILES: Readonly<
  Record<Exclude<CliProviderKind, "custom" | "ollama">, readonly string[]>
> = {
  "cursor-agent": ["-p", "--output-format", "json"],
  "claude-code": ["-p", "--output-format", "json", "--tools", ""],
  codex: ["exec", "--sandbox", "read-only", "--skip-git-repo-check", "-"],
  gemini: ["-p", "", "--output-format", "json"],
  llm: ["--no-stream"],
};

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
    // TODO: real spawn with shell: false
    const leanModuleSource = [
      "import Anchor",
      "namespace Proof",
      "-- TODO: StubCliLlmProvider — no live CLI LLM in scaffold",
      "end Proof",
      "",
    ].join("\n");
    return { rawStdout: leanModuleSource, leanModuleSource };
  }
}

export function isRecursiveSynthesisBlocked(env: NodeJS.ProcessEnv = process.env): boolean {
  if (env.VERIFIER_INTERNAL_SYNTH === "1") return true;
  const depth = Number(env.VERIFIER_AGENT_DEPTH ?? "0");
  return Number.isFinite(depth) && depth >= 1;
}

export const ERR_RECURSIVE_SYNTHESIS_BLOCKED = "ERR_RECURSIVE_SYNTHESIS_BLOCKED";
