/**
 * Deterministic plain-language description of the theorem Lean accepted.
 * Every claim is taken from Check.lean obligations, FramePreserved, and the axiom audit.
 */

import type { ExtractedCheckFacts } from "./types.js";
import { splitObligationParts } from "./checkObligations.js";

export function generateProofDescription(
  facts: ExtractedCheckFacts,
  variantIndex = 0
): string {
  const variant = Math.max(0, variantIndex);
  const lines: string[] = [];

  if (variant % 3 === 1) {
    lines.push(
      "This text restates only the Check.lean obligations the Lean kernel accepted, plus the #print axioms audit. It does not add source-comment claims or unstated user intent."
    );
  } else if (variant % 3 === 2) {
    lines.push(
      "Accepted theorem restatement, limited to trusted Check.lean obligations and the axiom-audit assumptions reported by Lean."
    );
  } else {
    lines.push(
      "The Lean kernel accepted the following Check.lean obligations. This description quotes those obligations and the axiom audit only."
    );
  }

  if (facts.obligations.length === 0) {
    lines.push("No Check.lean obligation theorems were found in the accepted harness.");
  }

  for (const ob of facts.obligations) {
    const parts = splitObligationParts(ob.signature);
    lines.push("");
    lines.push(`Obligation ${ob.obligation} (${ob.proofTheorem}, pinned by ${ob.checkTheorem}):`);
    lines.push(`Accepted Check.lean statement: ${ob.signature}`);

    if (parts.precondition) {
      lines.push(`Precondition checked by this obligation: ${parts.precondition}`);
    } else {
      lines.push(
        "Precondition checked by this obligation: the hypotheses written in the accepted Check.lean statement, including that the transition relation holds."
      );
    }

    if (ob.obligation === "frame" || parts.frame) {
      const frameText = parts.frame ?? parts.postcondition ?? "Anchor.FramePreserved s0 s'";
      lines.push(`Frame conclusion checked by this obligation: ${frameText}`);
      if (facts.framePreservedDef) {
        lines.push(`Frame definition from Anchor.lean: ${facts.framePreservedDef}`);
      }
    } else if (parts.postcondition) {
      lines.push(`Postcondition checked by this obligation: ${parts.postcondition}`);
    } else {
      lines.push(
        "Postcondition checked by this obligation: the consequent of the accepted Check.lean statement."
      );
    }
  }

  lines.push("");
  lines.push("Axiom-audit assumptions:");
  if (facts.axiomAudit.axiomsUsed.length === 0) {
    lines.push("The #print axioms audit reported no axioms.");
  } else {
    lines.push(`Axioms reported by #print axioms: ${facts.axiomAudit.axiomsUsed.join(", ")}.`);
  }
  if (facts.axiomAudit.triggeredMfoAssumptions.length === 0) {
    lines.push("No anchored MFO assumptions appeared in the axiom audit.");
  } else {
    lines.push(
      `Anchored MFO assumptions used: ${facts.axiomAudit.triggeredMfoAssumptions.join(", ")}.`
    );
  }

  return lines.join("\n");
}

/** Key fragments that a regenerated description must still contain. */
export function descriptionTiedToCheckedTheorem(
  description: string,
  facts: ExtractedCheckFacts
): boolean {
  if (facts.obligations.length === 0) return false;
  for (const ob of facts.obligations) {
    if (!description.includes(ob.signature)) return false;
    if (!description.includes(ob.proofTheorem)) return false;
  }
  for (const ax of facts.axiomAudit.axiomsUsed) {
    if (!description.includes(ax)) return false;
  }
  for (const ax of facts.axiomAudit.triggeredMfoAssumptions) {
    if (!description.includes(ax)) return false;
  }
  if (facts.framePreservedDef && facts.obligations.some((o) => o.obligation === "frame")) {
    if (!description.includes(facts.framePreservedDef)) return false;
  }
  return true;
}
