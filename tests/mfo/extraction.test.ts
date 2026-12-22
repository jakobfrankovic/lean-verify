/**
 * Tier 1: Real MFO extraction tests (TypeScript + Python, cross-language isomorphism,
 * sourceMap spans, loops, split-store frames, and OpaqueHavoc).
 */
import { describe, expect, it } from "vitest";
import {
  extractMfoFromFile,
  extractMfoFromSource,
  normalizeMfoForEquivalence,
  RealMfoLeanAnchor,
} from "@lean-verify/core";
import { resolve } from "node:path";

const FIXTURES = resolve(__dirname, "../fixtures/mfo");

describe("real MFO extraction (TS & Python)", () => {
  it("extracts clampNonNeg.ts as pure Exact MFO with 3 disjoint clauses & sourceMap", async () => {
    const mfo = await extractMfoFromFile(resolve(FIXTURES, "clampNonNeg.ts"), {
      symbol: "clampNonNeg",
    });

    expect(mfo.schemaVersion).toBe("1.0");
    expect(mfo.displayName).toBe("clampNonNeg");
    expect(mfo.inputs.receiver).toBeUndefined();
    expect(mfo.inputs.params.map((p) => p.originalName)).toEqual(["x", "lo", "hi"]);
    expect(mfo.frame.reads).toEqual([]);
    expect(mfo.frame.writes).toEqual([]);
    expect(mfo.behavior.loops).toHaveLength(0);
    expect(mfo.behavior.transitions).toHaveLength(3);
    expect(mfo.soundness.grade).toBe("Exact");
    expect(mfo.sourceMap["clause_C1"]).toBeDefined();
    expect(mfo.sourceMap["clause_C1"]!.startLine).toBeGreaterThanOrEqual(2);
  });

  it("extracts structurally isomorphic MFOs for Account.applyCharges (TS) and Account.apply_charges (Py)", async () => {
    const tsMfo = await extractMfoFromFile(resolve(FIXTURES, "account.ts"), {
      symbol: "Account.applyCharges",
    });
    const pyMfo = await extractMfoFromFile(resolve(FIXTURES, "account.py"), {
      symbol: "Account.apply_charges",
    });

    expect(tsMfo.soundness.grade).toBe("Exact");
    expect(pyMfo.soundness.grade).toBe("PartialAssumed");
    expect(pyMfo.soundness.explicitAssumptions).toContain("NoMonkeyPatching(Account)");

    // Structural equivalence across languages (normalized identifiers)
    expect(normalizeMfoForEquivalence(tsMfo)).toEqual(normalizeMfoForEquivalence(pyMfo));

    // Both preserve read-only `frozen` outside write frame
    expect(tsMfo.frame.reads.some((r) => r.kind === "FieldRegion" && String(r.field) === "frozen")).toBe(true);
    expect(tsMfo.frame.writes.some((w) => w.kind === "FieldRegion" && String(w.field) === "frozen")).toBe(false);
    expect(tsMfo.behavior.loops).toHaveLength(1);
    expect(tsMfo.behavior.calls).toHaveLength(1);
    expect(tsMfo.behavior.transitions).toHaveLength(3);
  });

  it("supports line-number fallback selection when symbol is omitted", async () => {
    const mfo = await extractMfoFromFile(resolve(FIXTURES, "account.ts"), { line: 16 });
    expect(mfo.displayName).toBe("Account.applyCharges");
  });

  it("emits OpaqueHavoc and SoundOverApprox for dynamic eval() constructs", async () => {
    const mfo = await extractMfoFromSource({
      filePath: "dynamic.ts",
      languageId: "typescript",
      symbol: "risky",
      sourceText: `
export function risky(x: bigint): bigint {
  eval("globalThis.mutated = 1");
  return x + 1n;
}
`,
    });
    expect(mfo.soundness.grade).toBe("SoundOverApprox");
    expect(mfo.soundness.havocNodes).toHaveLength(1);
    expect(mfo.soundness.havocNodes[0]!.reason).toBe("DynamicCodeExec");

    const anchor = new RealMfoLeanAnchor().emit({ mfo, calleeSummaries: new Map() }, ["contract"]);
    expect(anchor.anchorSource).toContain("namespace MfoAssumptions");
    expect(anchor.anchorSource).toContain("axiom havoc_");
  });

  it("links provenanceIndex entries cleanly to MFO.sourceMap spans", async () => {
    const mfo = await extractMfoFromFile(resolve(FIXTURES, "account.ts"), {
      symbol: "Account.applyCharges",
    });
    const artifact = new RealMfoLeanAnchor().emit({ mfo, calleeSummaries: new Map() }, [
      "frame",
      "contract",
    ]);
    expect(artifact.anchorSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(artifact.provenanceIndex["Step_L0"]).toBe("loop_L0");
    expect(mfo.sourceMap["loop_L0"]).toBeDefined();
    expect(artifact.provenanceIndex["clause_C1"]).toBe("clause_C1");
    expect(mfo.sourceMap["clause_C1"]).toBeDefined();
  });
});
