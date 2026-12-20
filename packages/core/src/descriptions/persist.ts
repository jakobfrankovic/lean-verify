/**
 * Persist proved (and wanted) descriptions as reopenable markdown after Lean returns.
 * A saved file is never a Verified result. Lean remains the only source of that status.
 */

import { randomBytes } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export const DESCRIPTION_FILE_NOT_VERIFIED =
  "This file is a saved description. It is not a Verified result. Lean remains the only source of a Verified result.";

export interface PersistDescriptionInput {
  readonly workspaceRoot: string;
  readonly functionName: string;
  readonly runId: string;
  readonly kernelStatus: string;
  readonly provedDescription?: string;
  readonly wantedDescription?: string;
  readonly sourceFile?: string;
  readonly savedAtIso?: string;
}

export interface PersistedDescriptionFile {
  readonly path: string;
  readonly runId: string;
  readonly functionName: string;
}

export function descriptionsDir(workspaceRoot: string): string {
  return join(workspaceRoot, ".verifier", "descriptions");
}

export function sanitizeDescriptionFunctionName(functionName: string): string {
  const cleaned = functionName.trim().replace(/[^A-Za-z0-9._-]+/g, "_").replace(/^_+|_+$/g, "");
  return cleaned || "unit";
}

export function newDescriptionRunId(now: Date = new Date()): string {
  const stamp = now.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}Z$/, "Z");
  return `${stamp}-${randomBytes(3).toString("hex")}`;
}

export function descriptionFileName(functionName: string, runId: string): string {
  return `${sanitizeDescriptionFunctionName(functionName)}-${runId}.md`;
}

export function descriptionFilePath(
  workspaceRoot: string,
  functionName: string,
  runId: string
): string {
  return join(descriptionsDir(workspaceRoot), descriptionFileName(functionName, runId));
}

export function renderDescriptionMarkdown(input: PersistDescriptionInput): string {
  const savedAt = input.savedAtIso ?? new Date().toISOString();
  const lines: string[] = [
    "# Proof descriptions",
    "",
    DESCRIPTION_FILE_NOT_VERIFIED,
    "",
    `- Function: ${input.functionName}`,
    `- Run: ${input.runId}`,
    `- Kernel status: ${input.kernelStatus}`,
    `- Saved at: ${savedAt}`,
  ];
  if (input.sourceFile) {
    lines.push(`- Source: ${input.sourceFile}`);
  }

  lines.push("", "## Proved description", "");
  if (input.provedDescription?.trim()) {
    lines.push(input.provedDescription.trimEnd());
  } else {
    lines.push(
      "Lean did not accept the proof, so there is no proved description from Check.lean and the axiom audit."
    );
  }

  if (input.wantedDescription?.trim()) {
    lines.push("", "## Wanted description", "", input.wantedDescription.trimEnd());
  }

  lines.push(
    "",
    "A saved description file, a local comparison, or a JEV score is never a Verified result.",
    ""
  );
  return lines.join("\n");
}

/**
 * Write one markdown file for this function and run.
 * Overwrites the same path when the same run is updated (for example after a wanted description is known).
 */
export function persistProofDescriptions(
  input: PersistDescriptionInput
): PersistedDescriptionFile {
  const path = descriptionFilePath(input.workspaceRoot, input.functionName, input.runId);
  mkdirSync(descriptionsDir(input.workspaceRoot), { recursive: true });
  writeFileSync(path, renderDescriptionMarkdown(input), "utf8");
  return {
    path,
    runId: input.runId,
    functionName: input.functionName,
  };
}
