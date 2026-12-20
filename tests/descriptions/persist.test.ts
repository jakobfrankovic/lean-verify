/**
 * After Lean returns, proved (and wanted) descriptions are saved as markdown.
 * The saved file is never treated as a Verified result. JEV stays optional.
 */
import { describe, expect, it } from "vitest";
import {
  DiskAnchorStore,
  InMemoryProofCache,
  RealMfoLeanAnchor,
  applyProofModesToCheck,
  checkLeanProof,
  descriptionFileName,
  extractLeanAnchor,
  sanitizeDescriptionFunctionName,
  verifyUnit,
  type AgentToolDeps,
  type CliLlmProvider,
  type KernelCheckOutcome,
  type LeanKernelVerifier,
} from "@lean-verify/core";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const GOLD_PROOF = `
import Anchor
namespace Proof
open Anchor

theorem target_frame (x lo hi : Int) (s0 s' : State) (o : Outcome Int Err)
    (_ : R_clampNonNeg x lo hi s0 o s') : FramePreserved s0 s' := trivial

theorem target_contract (x lo hi : Int) (s0 s' : State) (o : Outcome Int Err)
    (h_pre : lo ≤ hi) (h_run : R_clampNonNeg x lo hi s0 o s') :
    ∃ v, o = Outcome.ret v ∧ lo ≤ v ∧ v ≤ hi := by
  trivial

end Proof
`;

const CLAMP_SOURCE = `/** fixture */
export function clampNonNeg(x: bigint, lo: bigint, hi: bigint): bigint {
  if (x < lo) return lo;
  if (x > hi) return hi;
  return x;
}
`;

class AcceptingKernel implements LeanKernelVerifier {
  async check(): Promise<KernelCheckOutcome> {
    return {
      typechecked: true,
      diagnostics: [],
      axiomsUsed: ["propext"],
      unauthorizedAxioms: [],
      triggeredMfoAssumptions: [],
    };
  }
}

class RejectingKernel implements LeanKernelVerifier {
  async check(): Promise<KernelCheckOutcome> {
    return {
      typechecked: false,
      diagnostics: [
        {
          file: "Check.lean",
          line: 1,
          column: 1,
          severity: "error",
          message: "proof failed",
        },
      ],
      axiomsUsed: [],
      unauthorizedAxioms: [],
      triggeredMfoAssumptions: [],
    };
  }
}

class CountingJev {
  public wantedCalls = 0;
  public descriptionCalls = 0;
  async judgeDescriptionMatch(): Promise<{ score: number }> {
    this.descriptionCalls += 1;
    return { score: 2 };
  }
  async scoreWantedMatch(): Promise<{ score: number }> {
    this.wantedCalls += 1;
    return { score: 2 };
  }
}

const goldLlm: CliLlmProvider = {
  config: { provider: "llm", timeoutMs: 1000 },
  async invoke() {
    return { rawStdout: GOLD_PROOF, leanModuleSource: GOLD_PROOF };
  },
};

function writeClamp(tmpDir: string): string {
  const file = join(tmpDir, "clampNonNeg.ts");
  writeFileSync(file, CLAMP_SOURCE, "utf8");
  return file;
}

function makeDeps(tmpDir: string, extras: Partial<AgentToolDeps> = {}): AgentToolDeps {
  return {
    anchor: new RealMfoLeanAnchor(),
    kernel: extras.kernel ?? new AcceptingKernel(),
    llm: extras.llm ?? goldLlm,
    workspaceRoot: tmpDir,
    anchorStore: new DiskAnchorStore(join(tmpDir, "anchors")),
    proofCache: new InMemoryProofCache(),
    jev: { enabled: false, threshold: 1.5, maxDescriptionRetries: 2, timeoutMs: 1000 },
    ...extras,
  };
}

function listDescriptionFiles(tmpDir: string): string[] {
  const dir = join(tmpDir, ".verifier", "descriptions");
  if (!existsSync(dir)) return [];
  return readdirSync(dir).filter((name) => name.endsWith(".md")).sort();
}

describe("saved proof descriptions", () => {
  it("writes one markdown file per function and run after Lean accepts, with JEV off", async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), "lv-desc-write-"));
    try {
      const file = writeClamp(tmpDir);
      const jev = new CountingJev();
      const result = await verifyUnit(
        {
          file,
          symbol: "clampNonNeg",
          obligations: ["frame", "contract"],
          formalSpec: {
            pre: "lo ≤ hi",
            post: "∃ v, o = Anchor.Outcome.ret v ∧ lo ≤ v ∧ v ≤ hi",
          },
        },
        makeDeps(tmpDir, { jevClient: jev })
      );

      expect(result.status).toBe("Verified");
      expect(result.descriptionFilePath).toBeTruthy();
      expect(existsSync(result.descriptionFilePath!)).toBe(true);
      expect(result.descriptionFilePath).toContain(join(".verifier", "descriptions"));
      expect(result.descriptionFilePath).toMatch(
        new RegExp(`${sanitizeDescriptionFunctionName("clampNonNeg")}-.+\\.md$`)
      );

      const body = readFileSync(result.descriptionFilePath!, "utf8");
      expect(body).toContain("# Proof descriptions");
      expect(body).toContain("## Proved description");
      expect(body).toContain("Proof.target_contract");
      expect(body).toContain("not a Verified result");
      expect(body).not.toContain("## Wanted description");
      expect(listDescriptionFiles(tmpDir)).toHaveLength(1);
      expect(jev.descriptionCalls).toBe(0);
      expect(jev.wantedCalls).toBe(0);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("writes the wanted description when one was supplied", async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), "lv-desc-wanted-"));
    try {
      const file = writeClamp(tmpDir);
      const wanted = "clamp x into the closed interval from lo to hi";
      const result = await verifyUnit(
        {
          file,
          symbol: "clampNonNeg",
          obligations: ["frame", "contract"],
          formalSpec: {
            pre: "lo ≤ hi",
            post: "∃ v, o = Anchor.Outcome.ret v ∧ lo ≤ v ∧ v ≤ hi",
          },
          verificationMode: "human",
          wantedDescription: wanted,
        },
        makeDeps(tmpDir)
      );

      expect(result.status).toBe("Verified");
      expect(result.descriptionFilePath).toBeTruthy();
      const body = readFileSync(result.descriptionFilePath!, "utf8");
      expect(body).toContain("## Proved description");
      expect(body).toContain("## Wanted description");
      expect(body).toContain(wanted);
      expect(body).toContain("not a Verified result");
      expect(listDescriptionFiles(tmpDir)).toHaveLength(1);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("writes a second file for a second run of the same function", async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), "lv-desc-second-run-"));
    try {
      const file = writeClamp(tmpDir);
      const deps = makeDeps(tmpDir);
      const input = {
        file,
        symbol: "clampNonNeg",
        obligations: ["frame", "contract"] as const,
        formalSpec: {
          pre: "lo ≤ hi",
          post: "∃ v, o = Anchor.Outcome.ret v ∧ lo ≤ v ∧ v ≤ hi",
        },
      };
      const first = await verifyUnit(input, deps);
      const second = await verifyUnit(input, deps);
      expect(first.descriptionFilePath).toBeTruthy();
      expect(second.descriptionFilePath).toBeTruthy();
      expect(second.descriptionFilePath).not.toBe(first.descriptionFilePath);
      expect(listDescriptionFiles(tmpDir)).toHaveLength(2);
      expect(descriptionFileName("clampNonNeg", first.descriptionRunId!)).toBe(
        first.descriptionFilePath!.split("/").pop()
      );
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("saves descriptions after check, including wanted text, and does not treat the file as Verified", async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), "lv-desc-check-"));
    try {
      const file = writeClamp(tmpDir);
      const deps = makeDeps(tmpDir, {
        kernel: new RejectingKernel(),
        proofMode: {
          mode: "human",
          wantedDescription: "clamp x into range",
          autoMaxRetries: 3,
          localMatchThreshold: 0.6,
        },
      });
      const anchored = await extractLeanAnchor(
        {
          file,
          symbol: "clampNonNeg",
          obligations: ["frame", "contract"],
          formalSpec: {
            pre: "lo ≤ hi",
            post: "∃ v, o = Anchor.Outcome.ret v ∧ lo ≤ v ∧ v ≤ hi",
          },
        },
        deps
      );
      const checked = await checkLeanProof(
        {
          anchorId: anchored.anchorId,
          proofSource: GOLD_PROOF,
          wantedDescription: "clamp x into range",
        },
        deps
      );
      const result = await applyProofModesToCheck(
        checked,
        {
          verificationMode: "human",
          wantedDescription: "clamp x into range",
        },
        deps
      );

      expect(result.status).toBe("IncompleteOrRefuted");
      expect(result.descriptionFilePath).toBeTruthy();
      const body = readFileSync(result.descriptionFilePath!, "utf8");
      expect(body).toContain("Kernel status: IncompleteOrRefuted");
      expect(body).toContain("clamp x into range");
      expect(body).toContain("not a Verified result");
      expect(result.status).not.toBe("Verified");
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
