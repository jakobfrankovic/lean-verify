/**
 * Tier 1 smoke: MFO / SoundnessEnvelope / CoreIR shape checks.
 * Full extraction tests (mfo-iso-*) are skipped until tree-sitter lands.
 */
import { describe, expect, it } from "vitest";
import {
  asNodeId,
  asSymbolId,
  type MathFunctionObject,
  type SoundnessEnvelope,
} from "@lean-verify/core";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

function minimalMfo(displayName: string): MathFunctionObject {
  return {
    schemaVersion: "1.0",
    symbolId: asSymbolId(displayName),
    displayName,
    typeParams: [],
    arithmeticProfile: {
      languageId: "typescript",
      intOverflowMode: "unbounded",
      divByZeroMode: "Exn",
    },
    inputs: {
      params: [
        { sym: "x0", originalName: "x", sort: { kind: "Int" } },
        { sym: "x1", originalName: "lo", sort: { kind: "Int" } },
        { sym: "x2", originalName: "hi", sort: { kind: "Int" } },
      ],
      captures: [],
    },
    frame: { reads: [], writes: [], allocations: [] },
    codomain: {
      returnSort: { kind: "Int" },
      exceptionSort: { kind: "Unit" },
      mayDiverge: false,
    },
    behavior: {
      ssaBindings: [],
      loops: [],
      calls: [],
      transitions: [
        {
          clauseId: "C1",
          pathCondition: {
            kind: "App",
            op: "lt",
            args: [
              { kind: "Sym", symbol: "x0", sort: { kind: "Int" } },
              { kind: "Sym", symbol: "x1", sort: { kind: "Int" } },
            ],
            sort: { kind: "Bool" },
          },
          outcome: {
            channel: "Ret",
            value: { kind: "Sym", symbol: "x1", sort: { kind: "Int" } },
          },
          postStateUpdates: {},
          effects: [],
          contributingSpans: [],
        },
      ],
    },
    soundness: { grade: "Exact", havocNodes: [], explicitAssumptions: [] },
    sourceMap: {},
  };
}

describe("tier1 mfo shape smoke", () => {
  it("constructs a schemaVersion 1.0 MathFunctionObject", () => {
    const mfo = minimalMfo("clampNonNeg");
    expect(mfo.schemaVersion).toBe("1.0");
    expect(mfo.frame.writes).toEqual([]);
    expect(mfo.codomain.mayDiverge).toBe(false);
    expect(mfo.behavior.transitions).toHaveLength(1);
    expect(mfo.soundness.grade).toBe("Exact");
  });

  it("SoundnessEnvelope grades are closed", () => {
    const grades: SoundnessEnvelope["grade"][] = [
      "Exact",
      "SoundOverApprox",
      "PartialAssumed",
    ];
    for (const grade of grades) {
      const env: SoundnessEnvelope = {
        grade,
        havocNodes:
          grade === "Exact"
            ? []
            : [
                {
                  nodeId: asNodeId("n1"),
                  reason: "DynamicCodeExec",
                  span: {
                    uri: "file:///x.ts",
                    startLine: 1,
                    startColumn: 1,
                    endLine: 1,
                    endColumn: 2,
                  },
                },
              ],
        explicitAssumptions: grade === "PartialAssumed" ? ["NoMonkeyPatching"] : [],
      };
      expect(env.grade).toBe(grade);
    }
  });

  it("fixture sources exist for applyCharges twins", () => {
    const ts = resolve(__dirname, "../fixtures/mfo/account.ts");
    const py = resolve(__dirname, "../fixtures/mfo/account.py");
    expect(readFileSync(ts, "utf8")).toContain("applyCharges");
    expect(readFileSync(py, "utf8")).toContain("apply_charges");
  });

  it.todo("mfo-iso-applyCharges-ts-py — extract + deep-equal normalized MFO");
  it.todo("mfo-iso-pure-clamp-multi — cross-language MFO hash");
  it.todo("anchor-sourceMap-clause-spans — provenanceIndex alignment");
});
