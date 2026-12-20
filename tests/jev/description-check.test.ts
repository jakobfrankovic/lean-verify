/**
 * Optional JEV description check: default off, description tied to Check.lean,
 * bounded description-only retries, and a clear error when JEV is unreachable.
 */
import { describe, expect, it } from "vitest";
import {
  DiskAnchorStore,
  InMemoryProofCache,
  RealMfoLeanAnchor,
  StubCliLlmProvider,
  checkLeanProof,
  extractLeanAnchor,
  extractCheckFacts,
  generateProofDescription,
  jevConfigFromEnv,
  parseCheckLeanObligations,
  runJevDescriptionCheck,
  verifyUnit,
  type AgentToolDeps,
  type JevClient,
  type KernelCheckOutcome,
  type LeanKernelVerifier,
} from "@lean-verify/core";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const FIXTURES = resolve(__dirname, "../fixtures/mfo");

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

class AcceptingKernel implements LeanKernelVerifier {
  public lastProof = "";
  constructor(private readonly axiomsUsed: readonly string[] = ["propext"]) {}

  async check(
    _anchor: unknown,
    candidateProofSource: string
  ): Promise<KernelCheckOutcome> {
    this.lastProof = candidateProofSource;
    return {
      typechecked: true,
      diagnostics: [],
      axiomsUsed: this.axiomsUsed,
      unauthorizedAxioms: [],
      triggeredMfoAssumptions: [],
    };
  }
}

class SequenceJevClient implements JevClient {
  public readonly descriptions: string[] = [];
  public readonly proofs: string[] = [];
  constructor(private readonly scores: readonly number[]) {}

  async judgeDescriptionMatch(input: {
    readonly description: string;
    readonly proofLean: string;
  }): Promise<{ score: number }> {
    this.descriptions.push(input.description);
    this.proofs.push(input.proofLean);
    const score = this.scores[Math.min(this.descriptions.length - 1, this.scores.length - 1)]!;
    return { score };
  }
}

function makeDeps(
  tmpDir: string,
  extras: Partial<AgentToolDeps> = {}
): AgentToolDeps {
  return {
    anchor: new RealMfoLeanAnchor(),
    kernel: extras.kernel ?? new AcceptingKernel(),
    llm: new StubCliLlmProvider({ provider: "llm", timeoutMs: 1000 }),
    workspaceRoot: tmpDir,
    anchorStore: new DiskAnchorStore(join(tmpDir, "anchors")),
    proofCache: new InMemoryProofCache(),
    ...extras,
  };
}

async function anchorClamp(deps: AgentToolDeps) {
  return extractLeanAnchor(
    {
      file: resolve(FIXTURES, "clampNonNeg.ts"),
      symbol: "clampNonNeg",
      obligations: ["frame", "contract"],
      formalSpec: {
        pre: "lo ≤ hi",
        post: "∃ v, o = Anchor.Outcome.ret v ∧ lo ≤ v ∧ v ≤ hi",
      },
    },
    deps
  );
}

describe("optional JEV description check", () => {
  it("defaults off: env and explicit config leave JEV disabled", () => {
    expect(jevConfigFromEnv({}).enabled).toBe(false);
    expect(jevConfigFromEnv({ VERIFIER_JEV_ENABLED: "0" }).enabled).toBe(false);
  });

  it("default-off checkLeanProof keeps today's result shape and does not call JEV", async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), "lv-jev-off-"));
    try {
      const jev = new SequenceJevClient([2]);
      const deps = makeDeps(tmpDir, {
        jev: jevConfigFromEnv({}, { enabled: false }),
        jevClient: jev,
      });
      const anchored = await anchorClamp(deps);
      const result = await checkLeanProof(
        { anchorId: anchored.anchorId, proofSource: GOLD_PROOF },
        deps
      );
      expect(result.status).toBe("Verified");
      expect(result.jevCheck).toBeUndefined();
      expect(result.provedDescription).toContain("Check.lean");
      expect(result.provedDescription).toContain("lo ≤ hi");
      expect(jev.descriptions).toHaveLength(0);
      expect(Object.keys(result).sort()).toEqual(
        [
          "anchorId",
          "cacheHit",
          "descriptionFilePath",
          "descriptionFunctionName",
          "descriptionRunId",
          "kernel",
          "provedDescription",
          "status",
          "summaryExported",
          "unsolvedGoals",
        ].sort()
      );
      expect(result.jevCheck).toBeUndefined();
      expect(result.descriptionFilePath).toBeTruthy();
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("description is derived from accepted Check.lean obligations, frame, and axiom audit", async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), "lv-jev-desc-"));
    try {
      const deps = makeDeps(tmpDir);
      const anchored = await anchorClamp(deps);
      const pinned = deps.anchorStore!.load(anchored.anchorId)!;
      const obligations = parseCheckLeanObligations(pinned.artifact.checkHarnessSource);
      expect(obligations.map((o) => o.obligation).sort()).toEqual(["contract", "frame"]);

      const facts = extractCheckFacts({
        checkLeanSource: pinned.artifact.checkHarnessSource,
        anchorSource: pinned.artifact.anchorSource,
        kernel: {
          typechecked: true,
          diagnostics: [],
          axiomsUsed: ["propext"],
          unauthorizedAxioms: [],
          triggeredMfoAssumptions: [],
        },
      });
      const description = generateProofDescription(facts, 0);

      expect(description).toContain("lo ≤ hi");
      expect(description).toContain("∃ v, o = Anchor.Outcome.ret v ∧ lo ≤ v ∧ v ≤ hi");
      expect(description).toContain("FramePreserved");
      expect(description).toContain("propext");
      expect(description).toContain("Proof.target_contract");
      expect(description).toContain("Proof.target_frame");
      for (const ob of obligations) {
        expect(description).toContain(ob.signature);
      }
      expect(description).not.toMatch(/user intent|always succeeds for every caller/i);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("when enabled, shows description and score without changing the Lean verdict", async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), "lv-jev-on-"));
    try {
      const jev = new SequenceJevClient([1.9]);
      const deps = makeDeps(tmpDir, {
        jev: jevConfigFromEnv({}, { enabled: true, threshold: 1.5, maxDescriptionRetries: 2 }),
        jevClient: jev,
      });
      const anchored = await anchorClamp(deps);
      const result = await checkLeanProof(
        { anchorId: anchored.anchorId, proofSource: GOLD_PROOF },
        deps
      );
      expect(result.status).toBe("Verified");
      expect(result.jevCheck?.enabled).toBe(true);
      expect(result.jevCheck?.isVerificationResult).toBe(false);
      expect(result.jevCheck?.description).toContain("lo ≤ hi");
      expect(result.jevCheck?.score).toBe(1.9);
      expect(result.jevCheck?.matched).toBe(true);
      expect(jev.proofs).toEqual([GOLD_PROOF]);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("regenerates only the description when the score is below threshold, and bounds retries", async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), "lv-jev-retry-"));
    try {
      const kernel = new AcceptingKernel();
      const jev = new SequenceJevClient([0.2, 0.4, 0.3]);
      const deps = makeDeps(tmpDir, {
        kernel,
        jev: jevConfigFromEnv({}, { enabled: true, threshold: 1.5, maxDescriptionRetries: 2 }),
        jevClient: jev,
      });
      const anchored = await anchorClamp(deps);
      const result = await checkLeanProof(
        { anchorId: anchored.anchorId, proofSource: GOLD_PROOF },
        deps
      );
      expect(result.status).toBe("Verified");
      expect(result.jevCheck?.attempts).toBe(3);
      expect(result.jevCheck?.matched).toBe(false);
      expect(result.jevCheck?.score).toBe(0.3);
      expect(result.jevCheck?.description.length).toBeGreaterThan(0);
      expect(new Set(jev.descriptions).size).toBeGreaterThan(1);
      expect(jev.proofs.every((p) => p === GOLD_PROOF)).toBe(true);
      expect(kernel.lastProof).toBe(GOLD_PROOF);
      for (const desc of jev.descriptions) {
        expect(desc).toContain("Proof.target_contract");
        expect(desc).toContain("lo ≤ hi");
      }
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("when JEV is enabled but unreachable, still shows the description and a clear error", async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), "lv-jev-down-"));
    try {
      const deps = makeDeps(tmpDir, {
        jev: jevConfigFromEnv(
          { TYPESAFE_API_KEY: "", TYPESAFE_BASE_URL: "" },
          { enabled: true, apiKey: undefined, baseUrl: undefined }
        ),
      });
      const anchored = await anchorClamp(deps);
      const result = await checkLeanProof(
        { anchorId: anchored.anchorId, proofSource: GOLD_PROOF },
        deps
      );
      expect(result.status).toBe("Verified");
      expect(result.jevCheck?.description).toContain("Check.lean");
      expect(result.jevCheck?.score).toBeNull();
      expect(result.jevCheck?.error).toMatch(/JEV check is enabled but JEV is unreachable/);
      expect(result.jevCheck?.isVerificationResult).toBe(false);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("does not run JEV when Lean has not accepted the proof", async () => {
    const jev = new SequenceJevClient([2]);
    const skipped = await runJevDescriptionCheck({
      status: "IncompleteOrRefuted",
      checkLeanSource: "theorem check_frame : True := @Proof.target_frame",
      anchorSource: "def FramePreserved (_s0 _s' : State) : Prop := True",
      proofSource: GOLD_PROOF,
      kernel: {
        typechecked: false,
        diagnostics: [],
        axiomsUsed: [],
        unauthorizedAxioms: [],
        triggeredMfoAssumptions: [],
      },
      config: jevConfigFromEnv({}, { enabled: true }),
      client: jev,
    });
    expect(skipped).toBeUndefined();
    expect(jev.descriptions).toHaveLength(0);
  });

  it("default-off verifyUnit result has no jevCheck field", async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), "lv-jev-verify-off-"));
    try {
      const deps = makeDeps(tmpDir, {
        llm: {
          config: { provider: "llm", timeoutMs: 1000 },
          async invoke() {
            return { rawStdout: GOLD_PROOF, leanModuleSource: GOLD_PROOF };
          },
        },
      });
      const result = await verifyUnit(
        {
          file: resolve(FIXTURES, "clampNonNeg.ts"),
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
      expect(result.jevCheck).toBeUndefined();
      expect(result.provedDescription).toContain("Proof.target_contract");
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
