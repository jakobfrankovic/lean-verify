/**
 * Tier 2 smoke: pre-kernel policy scan (no Lean/Lake required).
 * Full lake env lean tests are skipped until LeanKernelVerifier is wired.
 */
import { describe, expect, it } from "vitest";
import { scanForbiddenLean, StubLeanKernelVerifier, StubMfoLeanAnchor } from "@lean-verify/core";
import { asSymbolId, type MathFunctionObject } from "@lean-verify/core";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

function tinyMfo(): MathFunctionObject {
  return {
    schemaVersion: "1.0",
    symbolId: asSymbolId("clampNonNeg"),
    displayName: "clampNonNeg",
    typeParams: [],
    arithmeticProfile: {
      languageId: "typescript",
      intOverflowMode: "unbounded",
      divByZeroMode: "Exn",
    },
    inputs: { params: [], captures: [] },
    frame: { reads: [], writes: [], allocations: [] },
    codomain: {
      returnSort: { kind: "Int" },
      exceptionSort: { kind: "Unit" },
      mayDiverge: false,
    },
    behavior: { ssaBindings: [], loops: [], calls: [], transitions: [] },
    soundness: { grade: "Exact", havocNodes: [], explicitAssumptions: [] },
    sourceMap: {},
  };
}

describe("tier2 kernel policy smoke", () => {
  it("rejects forbidden Lean metaprogramming patterns", () => {
    const samples = [
      "axiom boom : False\n@[implemented_by] def f := 1",
      "unsafe def evil := 1",
      "elab \"x\" : term => pure (← `(1))",
      "IO.Process.spawn {}",
    ];
    for (const src of samples) {
      expect(scanForbiddenLean(src).length).toBeGreaterThan(0);
    }
  });

  it("allows ordinary Proof.lean imports", () => {
    const gold = readFileSync(
      resolve(__dirname, "../fixtures/lean/Proof.placeholder.lean"),
      "utf8"
    );
    expect(scanForbiddenLean(gold)).toEqual([]);
  });

  it("StubLeanKernelVerifier returns non-typechecked without Lake", async () => {
    const anchor = new StubMfoLeanAnchor().emit(
      { mfo: tinyMfo(), calleeSummaries: new Map() },
      ["contract"]
    );
    const kernel = new StubLeanKernelVerifier();
    const outcome = await kernel.check(anchor, "import Anchor\n", tinyMfo(), {
      isCancellationRequested: false,
    });
    expect(outcome.typechecked).toBe(false);
  });

  it.todo("kernel-valid-applyCharges-verified — gold proof → Verified");
  it.todo("kernel-mutation-sorry — sorryAx rejected");
});
