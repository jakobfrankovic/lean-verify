/**
 * Extract accepted Check.lean obligations and Anchor FramePreserved facts.
 * Descriptions must be derived from these artifacts, not from source comments or user intent.
 */

import type { KernelCheckOutcome } from "../lean/kernelVerifier.js";
import type { CheckObligation, ExtractedCheckFacts } from "./types.js";

const CHECK_THEOREM_RE =
  /theorem\s+(check_[A-Za-z0-9_]+)\s*:\s*([\s\S]*?)\s*:=\s*@(Proof\.[A-Za-z0-9_]+)/g;

export function parseCheckLeanObligations(checkLeanSource: string): CheckObligation[] {
  const obligations: CheckObligation[] = [];
  const re = new RegExp(CHECK_THEOREM_RE.source, "g");
  let match: RegExpExecArray | null;
  while ((match = re.exec(checkLeanSource)) !== null) {
    const checkTheorem = match[1]!;
    const signature = match[2]!.replace(/\s+/g, " ").trim();
    const proofTheorem = match[3]!;
    const obligation = checkTheorem.replace(/^check_/, "");
    obligations.push({ obligation, checkTheorem, proofTheorem, signature });
  }
  return obligations;
}

export function extractFramePreservedDef(anchorSource: string): string | undefined {
  const lines = anchorSource.split(/\r?\n/);
  const start = lines.findIndex((line) => /^\s*def FramePreserved\b/.test(line));
  if (start < 0) return undefined;
  const collected: string[] = [lines[start]!.trim()];
  if (collected[0]!.includes(":=") && !collected[0]!.trim().endsWith(":=")) {
    return collected[0];
  }
  for (let i = start + 1; i < lines.length; i++) {
    const line = lines[i]!;
    if (/^\s*(def|theorem|inductive|structure|namespace|end|axiom)\b/.test(line) && line.trim() !== "") {
      break;
    }
    if (line.trim() === "") break;
    collected.push(line.trim());
  }
  return collected.join(" ").replace(/\s+/g, " ").trim();
}

export function extractCheckFacts(input: {
  readonly checkLeanSource: string;
  readonly anchorSource: string;
  readonly kernel: KernelCheckOutcome;
}): ExtractedCheckFacts {
  return {
    obligations: parseCheckLeanObligations(input.checkLeanSource),
    framePreservedDef: extractFramePreservedDef(input.anchorSource),
    axiomAudit: {
      axiomsUsed: input.kernel.axiomsUsed,
      triggeredMfoAssumptions: input.kernel.triggeredMfoAssumptions.map((a) => a.axiomName),
    },
    checkLeanSource: input.checkLeanSource,
  };
}

export function splitObligationParts(signature: string): {
  readonly precondition?: string;
  readonly postcondition?: string;
  readonly frame?: string;
} {
  const rIdx = signature.search(/\bAnchor\.R_[A-Za-z0-9_]+/);
  if (rIdx < 0) {
    return {};
  }
  const afterR = signature.slice(rIdx);
  const arrowIdx = afterR.indexOf(" → ");
  const postcondition = arrowIdx >= 0 ? afterR.slice(arrowIdx + 3).trim() : undefined;

  const forallBody = signature.includes(",")
    ? signature.slice(signature.indexOf(",") + 1).trim()
    : signature;
  const preEnd = forallBody.search(/\bAnchor\.R_[A-Za-z0-9_]+/);
  let precondition: string | undefined;
  if (preEnd > 0) {
    const rawPre = forallBody.slice(0, preEnd).replace(/\s*→\s*$/, "").trim();
    if (rawPre.length > 0) precondition = rawPre;
  }

  const frame =
    postcondition && /\bFramePreserved\b/.test(postcondition) ? postcondition : undefined;

  return { precondition, postcondition, frame };
}
