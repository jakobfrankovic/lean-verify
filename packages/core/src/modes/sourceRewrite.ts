/**
 * Rewrite source so the proved behavior can move toward the wanted description.
 * The rewritten file is never treated as Verified until Lean accepts it.
 */

import type { CliLlmProvider } from "../llm/cliLlmProvider.js";
import { unwrapCliOutput } from "../llm/cliLlmProvider.js";
import type { SourceRewriteRequest, SourceRewriter } from "./types.js";

export function extractRewrittenSource(rawStdout: string, languageId: string): string {
  const unwrapped = unwrapCliOutput(rawStdout);
  const lang =
    languageId === "python"
      ? "python|py"
      : languageId === "javascript"
        ? "javascript|js"
        : "typescript|ts|javascript|js";
  const fence = new RegExp("```(?:" + lang + "|source)?\\s*\\r?\\n([\\s\\S]*?)```", "i");
  const match = fence.exec(unwrapped);
  if (match?.[1]) return match[1]!.replace(/\s+$/, "") + "\n";
  if (unwrapped.trim().length > 0 && !unwrapped.includes("import Anchor")) {
    return unwrapped.trim() + "\n";
  }
  throw new Error("Source rewrite did not return an updated source file");
}

export function buildSourceRewritePrompt(input: SourceRewriteRequest): string {
  return [
    "Rewrite the source so the function's behavior matches the wanted description.",
    "Preserve the signature and all text outside the target function. Do not edit files directly.",
    "Return ONLY the complete updated source file in a single fenced code block.",
    "Do not claim the code is verified. Lean will check the result separately.",
    "",
    `File: ${input.filePath}`,
    `Language: ${input.languageId}`,
    "",
    "Wanted behavior:",
    input.wantedDescription,
    "",
    "Current proved behavior (from accepted Check.lean obligations and the axiom audit):",
    input.provedDescription,
    "",
    "Current function source:",
    "```",
    input.functionSource,
    "```",
    "",
    "Current full file:",
    "```",
    input.currentSource,
    "```",
  ].join("\n");
}

export class LlmSourceRewriter implements SourceRewriter {
  constructor(private readonly llm: CliLlmProvider) {}

  async rewrite(input: SourceRewriteRequest): Promise<string> {
    const prompt = buildSourceRewritePrompt(input);
    const out = await this.llm.invoke(prompt, { isCancellationRequested: false });
    return extractRewrittenSource(out.rawStdout || out.leanModuleSource, input.languageId);
  }
}

export function sliceSourceSpan(
  source: string,
  span: { startLine: number; startColumn: number; endLine: number; endColumn: number }
): string {
  const lines = source.split(/\r?\n/);
  if (span.startLine === span.endLine) {
    const line = lines[span.startLine - 1] ?? "";
    return line.slice(span.startColumn - 1, span.endColumn - 1);
  }
  const collected: string[] = [];
  for (let lineNo = span.startLine; lineNo <= span.endLine; lineNo++) {
    const line = lines[lineNo - 1] ?? "";
    if (lineNo === span.startLine) collected.push(line.slice(span.startColumn - 1));
    else if (lineNo === span.endLine) collected.push(line.slice(0, span.endColumn - 1));
    else collected.push(line);
  }
  return collected.join("\n");
}
