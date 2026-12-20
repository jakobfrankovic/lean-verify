/**
 * Verification modes: default current path, proved description with JEV off,
 * human/auto fallback when wanted is missing, and auto-loop stops.
 */
import { describe, expect, it } from "vitest";
import {
  DiskAnchorStore,
  InMemoryProofCache,
  RealMfoLeanAnchor,
  checkLeanProof,
  extractLeanAnchor,
  proofModeConfigFromEnv,
  verifyUnit,
  type AgentToolDeps,
  type CliLlmProvider,
  type KernelCheckOutcome,
  type LeanKernelVerifier,
  type SourceRewriter,
  type WantedMatchClient,
} from "@lean-verify/core";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
  constructor(private readonly failAfter = Number.POSITIVE_INFINITY) {}
  public calls = 0;

  async check(): Promise<KernelCheckOutcome> {
    this.calls += 1;
    if (this.calls > this.failAfter) {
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
    return {
      typechecked: true,
      diagnostics: [],
      axiomsUsed: ["propext"],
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

class SequenceMatcher implements WantedMatchClient {
  public calls = 0;
  constructor(private readonly scores: readonly number[]) {}
  async scoreWantedMatch(): Promise<{ score: number }> {
    const score = this.scores[Math.min(this.calls, this.scores.length - 1)]!;
    this.calls += 1;
    return { score };
  }
}

class Rewriter implements SourceRewriter {
  public calls = 0;
  constructor(private readonly nextSource: string | ((n: number) => string)) {}
  async rewrite(): Promise<string> {
    this.calls += 1;
    return typeof this.nextSource === "function" ? this.nextSource(this.calls) : this.nextSource;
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
    ...extras,
  };
}

describe("verification modes", () => {
  it("defaults to current mode", () => {
    expect(proofModeConfigFromEnv({}).mode).toBe("current");
  });

  it("default path proves, shows the Check.lean description, and stops", async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), "lv-mode-default-"));
    try {
      const file = writeClamp(tmpDir);
      const jev = new CountingJev();
      const deps = makeDeps(tmpDir, {
        jev: { enabled: false, threshold: 1.5, maxDescriptionRetries: 2, timeoutMs: 1000 },
        jevClient: jev,
      });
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
        deps
      );
      expect(result.status).toBe("Verified");
      expect(result.proofMode?.mode).toBe("current");
      expect(result.proofMode?.awaitingUserDecision).toBe(false);
      expect(result.provedDescription).toContain("Proof.target_contract");
      expect(result.provedDescription).toContain("lo ≤ hi");
      expect(result.provedDescription).toContain("propext");
      expect(jev.descriptionCalls).toBe(0);
      expect(jev.wantedCalls).toBe(0);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("shows the proved description when JEV is off and does not call JEV", async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), "lv-mode-jev-off-"));
    try {
      const file = writeClamp(tmpDir);
      const jev = new CountingJev();
      const deps = makeDeps(tmpDir, {
        jev: { enabled: false, threshold: 1.5, maxDescriptionRetries: 2, timeoutMs: 1000 },
        jevClient: jev,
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
      const result = await checkLeanProof(
        { anchorId: anchored.anchorId, proofSource: GOLD_PROOF },
        deps
      );
      expect(result.status).toBe("Verified");
      expect(result.provedDescription).toContain("Check.lean");
      expect(result.provedDescription).toContain("FramePreserved");
      expect(result.jevCheck).toBeUndefined();
      expect(jev.descriptionCalls).toBe(0);
      expect(jev.wantedCalls).toBe(0);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("human and auto fall back when no wanted description is supplied", async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), "lv-mode-wanted-missing-"));
    try {
      const file = writeClamp(tmpDir);
      const deps = makeDeps(tmpDir);
      const human = await verifyUnit(
        {
          file,
          symbol: "clampNonNeg",
          obligations: ["frame", "contract"],
          formalSpec: {
            pre: "lo ≤ hi",
            post: "∃ v, o = Anchor.Outcome.ret v ∧ lo ≤ v ∧ v ≤ hi",
          },
          verificationMode: "human",
        },
        deps
      );
      expect(human.status).toBe("Verified");
      expect(human.proofMode?.wantedMissing).toBe(true);
      expect(human.proofMode?.fallbackToCurrent).toBe(true);
      expect(human.proofMode?.message).toMatch(/No wanted behavior description/);
      expect(human.provedDescription).toContain("Proof.target_frame");

      const auto = await verifyUnit(
        {
          file,
          symbol: "clampNonNeg",
          obligations: ["frame", "contract"],
          formalSpec: {
            pre: "lo ≤ hi",
            post: "∃ v, o = Anchor.Outcome.ret v ∧ lo ≤ v ∧ v ≤ hi",
          },
          verificationMode: "auto",
        },
        deps
      );
      expect(auto.proofMode?.wantedMissing).toBe(true);
      expect(auto.proofMode?.fallbackToCurrent).toBe(true);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("human mode shows both descriptions and stops for the user", async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), "lv-mode-human-"));
    try {
      const file = writeClamp(tmpDir);
      const jev = new CountingJev();
      const deps = makeDeps(tmpDir, {
        jev: { enabled: false, threshold: 1.5, maxDescriptionRetries: 2, timeoutMs: 1000 },
        jevClient: jev,
        wantedMatchClient: new SequenceMatcher([0.2]),
      });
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
          wantedDescription: "clamp x into the closed interval from lo to hi",
        },
        deps
      );
      expect(result.status).toBe("Verified");
      expect(result.proofMode?.awaitingUserDecision).toBe(true);
      expect(result.proofMode?.comparison?.wantedDescription).toContain("clamp x");
      expect(result.proofMode?.comparison?.provedDescription).toContain("lo ≤ hi");
      expect(result.proofMode?.comparison?.jevCalled).toBe(false);
      expect(result.proofMode?.comparison?.isVerificationResult).toBe(false);
      expect(jev.wantedCalls).toBe(0);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("auto loop stops when the proof fails and restores the last proved source", async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), "lv-mode-auto-fail-"));
    try {
      const file = writeClamp(tmpDir);
      const kernel = new AcceptingKernel(1);
      const rewriter = new Rewriter(`/** fixture */
export function clampNonNeg(x: bigint, lo: bigint, hi: bigint): bigint {
  return lo;
}
`);
      const deps = makeDeps(tmpDir, {
        kernel,
        sourceRewriter: rewriter,
        wantedMatchClient: new SequenceMatcher([0.1]),
        proofMode: {
          mode: "auto",
          wantedDescription: "unrelated wanted text about billing invoices",
          autoMaxRetries: 3,
          localMatchThreshold: 0.9,
        },
      });
      const result = await verifyUnit(
        {
          file,
          symbol: "clampNonNeg",
          obligations: ["frame", "contract"],
          formalSpec: {
            pre: "lo ≤ hi",
            post: "∃ v, o = Anchor.Outcome.ret v ∧ lo ≤ v ∧ v ≤ hi",
          },
          verificationMode: "auto",
          wantedDescription: "unrelated wanted text about billing invoices",
        },
        deps
      );
      expect(result.status).toBe("Verified");
      expect(result.proofMode?.autoLoop?.stopReason).toBe("proofFailed");
      expect(result.proofMode?.autoLoop?.lastProvedDescription).toContain("Proof.target_contract");
      expect(readFileSync(file, "utf8")).toBe(CLAMP_SOURCE);
      expect(rewriter.calls).toBe(1);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("auto loop stops when the match does not improve", async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), "lv-mode-auto-flat-"));
    try {
      const file = writeClamp(tmpDir);
      const rewriter = new Rewriter((n) => `${CLAMP_SOURCE}// rewrite ${n}\n`);
      const deps = makeDeps(tmpDir, {
        sourceRewriter: rewriter,
        wantedMatchClient: new SequenceMatcher([0.2, 0.2]),
        proofMode: {
          mode: "auto",
          wantedDescription: "unrelated wanted text about billing invoices",
          autoMaxRetries: 3,
          localMatchThreshold: 0.9,
        },
      });
      const result = await verifyUnit(
        {
          file,
          symbol: "clampNonNeg",
          obligations: ["frame", "contract"],
          formalSpec: {
            pre: "lo ≤ hi",
            post: "∃ v, o = Anchor.Outcome.ret v ∧ lo ≤ v ∧ v ≤ hi",
          },
          verificationMode: "auto",
          wantedDescription: "unrelated wanted text about billing invoices",
          autoMaxRetries: 3,
        },
        deps
      );
      expect(result.status).toBe("Verified");
      expect(result.proofMode?.autoLoop?.stopReason).toBe("matchDidNotImprove");
      expect(result.proofMode?.autoLoop?.roundsUsed).toBe(1);
      expect(result.provedDescription).toContain("Check.lean");
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("auto loop stops when the retry limit is hit", async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), "lv-mode-auto-limit-"));
    try {
      const file = writeClamp(tmpDir);
      const rewriter = new Rewriter((n) => `${CLAMP_SOURCE}// rewrite ${n}\n`);
      const deps = makeDeps(tmpDir, {
        sourceRewriter: rewriter,
        wantedMatchClient: new SequenceMatcher([0.1, 0.2, 0.3]),
        proofMode: {
          mode: "auto",
          wantedDescription: "unrelated wanted text about billing invoices",
          autoMaxRetries: 2,
          localMatchThreshold: 0.9,
        },
      });
      const result = await verifyUnit(
        {
          file,
          symbol: "clampNonNeg",
          obligations: ["frame", "contract"],
          formalSpec: {
            pre: "lo ≤ hi",
            post: "∃ v, o = Anchor.Outcome.ret v ∧ lo ≤ v ∧ v ≤ hi",
          },
          verificationMode: "auto",
          wantedDescription: "unrelated wanted text about billing invoices",
          autoMaxRetries: 2,
        },
        deps
      );
      expect(result.status).toBe("Verified");
      expect(result.proofMode?.autoLoop?.stopReason).toBe("retryLimit");
      expect(result.proofMode?.autoLoop?.roundsUsed).toBe(2);
      expect(rewriter.calls).toBe(2);
      expect(result.proofMode?.autoLoop?.lastProvedDescription).toContain("Proof.target_contract");
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("when JEV is on, a wanted-match score is never treated as Verified", async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), "lv-mode-jev-wanted-"));
    try {
      const file = writeClamp(tmpDir);
      const jev = new CountingJev();
      const deps = makeDeps(tmpDir, {
        kernel: new AcceptingKernel(),
        jev: { enabled: true, threshold: 1.5, maxDescriptionRetries: 0, timeoutMs: 1000 },
        jevClient: jev,
        wantedMatchClient: {
          async scoreWantedMatch() {
            jev.wantedCalls += 1;
            return { score: 0.1 };
          },
        },
      });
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
          wantedDescription: "clamp x into range",
        },
        deps
      );
      expect(result.status).toBe("Verified");
      expect(result.proofMode?.comparison?.isVerificationResult).toBe(false);
      expect(result.proofMode?.comparison?.jevCalled).toBe(true);
      expect(result.proofMode?.comparison?.matchScore).toBe(0.1);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
