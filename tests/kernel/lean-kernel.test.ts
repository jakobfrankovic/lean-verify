/**
 * Tier 2: LIVE Lean 4 kernel oracle & #print axioms audit tests.
 * Runs against the real `lean` binary (gracefully skipped only if Lean 4 is not installed).
 */
import { describe, expect, it } from "vitest";
import {
  DiskAnchorStore,
  RealLeanKernelVerifier,
  RealMfoLeanAnchor,
  StubCliLlmProvider,
  checkLeanProof,
  extractLeanAnchor,
  resolveLeanBinary,
  type AgentToolDeps,
} from "@lean-verify/core";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const HAS_LEAN = Boolean(resolveLeanBinary());
const FIXTURES = resolve(__dirname, "../fixtures/mfo");

function makeDeps(anchorDir?: string): AgentToolDeps {
  return {
    anchor: new RealMfoLeanAnchor(),
    kernel: new RealLeanKernelVerifier(),
    llm: new StubCliLlmProvider({ provider: "llm", timeoutMs: 5000 }),
    anchorStore: new DiskAnchorStore(anchorDir),
  };
}

describe.skipIf(!HAS_LEAN)("tier2 live Lean 4 kernel & axiom audit", () => {
  it("verifies valid proof for clampNonNeg.ts → Verified (Class 1 axioms only)", async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), "lv-test-clamp-"));
    try {
      const deps = makeDeps(tmpDir);
      const anchored = await extractLeanAnchor(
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

      const goldProof = `
import Anchor
namespace Proof
open Anchor

theorem target_frame (x lo hi : Int) (s0 s' : State) (o : Outcome Int Err)
    (_ : R_clampNonNeg x lo hi s0 o s') : FramePreserved s0 s' := trivial

theorem target_contract (x lo hi : Int) (s0 s' : State) (o : Outcome Int Err)
    (h_pre : lo ≤ hi) (h_run : R_clampNonNeg x lo hi s0 o s') :
    ∃ v, o = Outcome.ret v ∧ lo ≤ v ∧ v ≤ hi := by
  unfold R_clampNonNeg at h_run
  rcases h_run with ⟨h1, ho, _⟩ | ⟨⟨h1, h2⟩, ho, _⟩ | ⟨⟨h1, h2⟩, ho, _⟩
  · exact ⟨lo, ho, by omega, h_pre⟩
  · exact ⟨hi, ho, h_pre, by omega⟩
  · exact ⟨x, ho, by omega, by omega⟩

end Proof
`;
      const res = await checkLeanProof({ anchorId: anchored.anchorId, proofSource: goldProof }, deps);
      expect(res.status).toBe("Verified");
      expect(res.kernel.typechecked).toBe(true);
      expect(res.kernel.unauthorizedAxioms).toEqual([]);
      expect(res.kernel.triggeredMfoAssumptions).toEqual([]);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  }, 30_000);

  it("verifies full inductive LoopStar proof on Account.applyCharges (TS) → Verified", async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), "lv-test-acct-ts-"));
    try {
      const deps = makeDeps(tmpDir);
      const anchored = await extractLeanAnchor(
        {
          file: resolve(FIXTURES, "account.ts"),
          symbol: "Account.applyCharges",
          obligations: ["frame", "contract"],
          formalSpec: {
            pre: "0 ≤ maxBatch ∧ 0 ≤ Anchor.select s0.balance x0 ∧ (∀ raw fee, U_computeFee raw (Anchor.Outcome.ret fee) → 0 ≤ raw + fee)",
            post: "∀ applied, o = Anchor.Outcome.ret applied → 0 ≤ applied ∧ applied ≤ maxBatch ∧ Anchor.select s'.balance x0 = Anchor.select s0.balance x0 - applied ∧ s'.frozen = s0.frozen",
          },
        },
        deps
      );

      const goldProof = `
import Anchor
namespace Proof
open Anchor

def LoopInv (x0 : ObjId) (s0 : State) (maxBatch : Int) (w : LoopState_L0) : Prop :=
  0 ≤ w.applied ∧ w.applied ≤ maxBatch ∧
  select w.balance x0 = select s0.balance x0 - w.applied ∧
  0 ≤ select w.balance x0

theorem loopStar_preserves
    (x0 : ObjId) (charges : List Int) (maxBatch : Int)
    (U_computeFee : Int → Outcome Int Err → Prop) (s0 : State) (w : LoopState_L0)
    (h_batch : 0 ≤ maxBatch) (h_bal0 : 0 ≤ select s0.balance x0)
    (h_nonneg : ∀ raw fee, U_computeFee raw (Outcome.ret fee) → 0 ≤ raw + fee)
    (h_reach : LoopStar_L0 x0 charges maxBatch U_computeFee
      { i := (0 : Int), applied := (0 : Int), balance := s0.balance, txCount := s0.txCount } w) :
    LoopInv x0 s0 maxBatch w := by
  induction h_reach with
  | refl =>
    exact ⟨by simp, h_batch, by simp [select], h_bal0⟩
  | tail w2 w3 _ h_step ih =>
    rcases h_step with ⟨fee, ⟨⟨⟨⟨_, h_ufee, h_le, h_ge⟩, _⟩, h_app⟩, h_bal⟩, _⟩
    have h_cost := h_nonneg (listGetD charges w2.i) fee h_ufee
    rcases ih with ⟨ha0, hamax, hbal_eq, hbal_nn⟩
    refine ⟨by omega, by omega, ?_, ?_⟩
    · rw [h_bal, h_app]; simp [select, store] at *; omega
    · rw [h_bal]; simp [select, store] at *; omega

theorem target_frame
    (x0 : ObjId) (charges : List Int) (maxBatch : Int)
    (U_computeFee : Int → Outcome Int Err → Prop)
    (s0 s' : State) (o : Outcome Int Err)
    (h : R_Account_applyCharges x0 charges maxBatch U_computeFee s0 o s') :
    FramePreserved s0 s' := by
  unfold R_Account_applyCharges FramePreserved at *
  rcases h with ⟨_, _, hs⟩ | ⟨_, _, _, _, _, hs⟩ | ⟨_, _, _, _, _, _, hs⟩
  · subst hs; rfl
  · subst hs; rfl
  · subst hs; rfl

theorem target_contract
    (x0 : ObjId) (charges : List Int) (maxBatch : Int)
    (U_computeFee : Int → Outcome Int Err → Prop)
    (s0 s' : State) (o : Outcome Int Err)
    (h_pre : 0 ≤ maxBatch ∧ 0 ≤ select s0.balance x0 ∧
      (∀ raw fee, U_computeFee raw (Outcome.ret fee) → 0 ≤ raw + fee))
    (h_run : R_Account_applyCharges x0 charges maxBatch U_computeFee s0 o s') :
    ∀ applied, o = Outcome.ret applied →
      0 ≤ applied ∧ applied ≤ maxBatch ∧
      select s'.balance x0 = select s0.balance x0 - applied ∧ s'.frozen = s0.frozen := by
  rcases h_pre with ⟨h_batch, h_bal0, h_nonneg⟩
  intro applied h_ret
  unfold R_Account_applyCharges at h_run
  rcases h_run with ⟨_, ho, _⟩ | ⟨_, _, _, _, ho, _⟩ | ⟨w, w_out, h_star, ⟨_, h_eq⟩, _, ho, hs⟩
  · rw [ho] at h_ret; cases h_ret
  · rw [ho] at h_ret; cases h_ret
  · rw [ho] at h_ret
    injection h_ret with h_app_eq
    have h_inv := loopStar_preserves x0 charges maxBatch U_computeFee s0 w h_batch h_bal0 h_nonneg h_star
    rcases h_inv with ⟨ha0, hamax, hbal, _⟩
    rw [hs, ← h_app_eq, h_eq]
    exact ⟨ha0, hamax, hbal, rfl⟩

end Proof
`;
      const res = await checkLeanProof({ anchorId: anchored.anchorId, proofSource: goldProof }, deps);
      expect(res.status).toBe("Verified");
      expect(res.kernel.typechecked).toBe(true);
      expect(res.kernel.unauthorizedAxioms).toEqual([]);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  }, 30_000);

  it("grades Python Account.apply_charges as SoundnessLimited with MfoAssumptions sourceMap span", async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), "lv-test-acct-py-"));
    try {
      const deps = makeDeps(tmpDir);
      const anchored = await extractLeanAnchor(
        {
          file: resolve(FIXTURES, "account.py"),
          symbol: "Account.apply_charges",
          obligations: ["frame"],
        },
        deps
      );

      const proof = `
import Anchor
namespace Proof
open Anchor
theorem target_frame
    (x0 : ObjId) (charges : List Int) (max_batch : Int)
    (U_compute_fee : Int → Outcome Int Err → Prop)
    (s0 s' : State) (o : Outcome Int Err)
    (h : R_Account_apply_charges x0 charges max_batch U_compute_fee s0 o s') :
    FramePreserved s0 s' := by
  unfold R_Account_apply_charges FramePreserved at *
  rcases h with ⟨_, h⟩
  rcases h with ⟨_, _, hs⟩ | ⟨_, _, _, _, _, hs⟩ | ⟨_, _, _, _, _, _, hs⟩
  · subst hs; rfl
  · subst hs; rfl
  · subst hs; rfl
end Proof
`;
      const res = await checkLeanProof({ anchorId: anchored.anchorId, proofSource: proof }, deps);
      expect(res.status).toBe("SoundnessLimited");
      expect(res.kernel.typechecked).toBe(true);
      expect(res.kernel.triggeredMfoAssumptions.length).toBeGreaterThan(0);
      expect(res.kernel.triggeredMfoAssumptions[0]!.axiomName).toContain("MfoAssumptions");
      expect(res.kernel.triggeredMfoAssumptions[0]!.span).toBeDefined();
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  }, 30_000);

  it("rejects buggy implementation when proof obligation does not hold and maps unsolved goal", async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), "lv-test-buggy-"));
    try {
      const buggyFile = join(tmpDir, "buggyClamp.ts");
      writeFileSync(
        buggyFile,
        `export function clampNonNeg(x: bigint, lo: bigint, hi: bigint): bigint {
  if (x < lo) return x; // BUG: returns x instead of lo!
  if (x > hi) return hi;
  return x;
}
`,
        "utf8"
      );

      const deps = makeDeps(tmpDir);
      const anchored = await extractLeanAnchor(
        {
          file: buggyFile,
          symbol: "clampNonNeg",
          obligations: ["contract"],
          formalSpec: {
            pre: "lo ≤ hi",
            post: "∃ v, o = Anchor.Outcome.ret v ∧ lo ≤ v ∧ v ≤ hi",
          },
        },
        deps
      );

      const attemptedProof = `
import Anchor
namespace Proof
open Anchor
theorem target_contract (x lo hi : Int) (s0 s' : State) (o : Outcome Int Err)
    (h_pre : lo ≤ hi) (h_run : R_clampNonNeg x lo hi s0 o s') :
    ∃ v, o = Outcome.ret v ∧ lo ≤ v ∧ v ≤ hi := by
  unfold R_clampNonNeg at h_run
  rcases h_run with ⟨h1, ho, _⟩ | ⟨⟨h1, h2⟩, ho, _⟩ | ⟨⟨h1, h2⟩, ho, _⟩
  · exact ⟨x, ho, by omega, by omega⟩
  · exact ⟨hi, ho, h_pre, by omega⟩
  · exact ⟨x, ho, by omega, by omega⟩
end Proof
`;
      const res = await checkLeanProof(
        { anchorId: anchored.anchorId, proofSource: attemptedProof },
        deps
      );
      expect(res.status).toBe("IncompleteOrRefuted");
      expect(res.kernel.typechecked).toBe(false);
      expect(res.unsolvedGoals.length).toBeGreaterThan(0);
      expect(res.unsolvedGoals[0]!.mappedSourceSpan).toBeDefined();
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  }, 30_000);

  it("rejects sorry via #print axioms sorryAx audit → IncompleteOrRefuted", async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), "lv-test-sorry-"));
    try {
      const deps = makeDeps(tmpDir);
      const anchored = await extractLeanAnchor(
        {
          file: resolve(FIXTURES, "clampNonNeg.ts"),
          symbol: "clampNonNeg",
          obligations: ["frame"],
        },
        deps
      );

      const sorryProof = `
import Anchor
namespace Proof
open Anchor
theorem target_frame (x lo hi : Int) (s0 s' : State) (o : Outcome Int Err)
    (_ : R_clampNonNeg x lo hi s0 o s') : FramePreserved s0 s' := by
  sorry
end Proof
`;
      const res = await checkLeanProof({ anchorId: anchored.anchorId, proofSource: sorryProof }, deps);
      expect(res.status).toBe("IncompleteOrRefuted");
      expect(res.kernel.typechecked).toBe(false);
      expect(res.kernel.unauthorizedAxioms).toContain("sorryAx");
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  }, 30_000);

  it("rejects unauthorized custom axiom in Proof.lean via #print axioms → PolicyRejected", async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), "lv-test-axiom-"));
    try {
      const deps = makeDeps(tmpDir);
      const anchored = await extractLeanAnchor(
        {
          file: resolve(FIXTURES, "clampNonNeg.ts"),
          symbol: "clampNonNeg",
          obligations: ["frame"],
        },
        deps
      );

      const cheatProof = `
import Anchor
namespace Proof
open Anchor
axiom cheat : False
theorem target_frame (x lo hi : Int) (s0 s' : State) (o : Outcome Int Err)
    (_ : R_clampNonNeg x lo hi s0 o s') : FramePreserved s0 s' := False.elim cheat
end Proof
`;
      const res = await checkLeanProof({ anchorId: anchored.anchorId, proofSource: cheatProof }, deps);
      expect(res.status).toBe("PolicyRejected");
      expect(res.kernel.typechecked).toBe(false);
      expect(res.kernel.unauthorizedAxioms).toContain("Proof.cheat");
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  }, 30_000);

  it("persists anchors on disk so a fresh DiskAnchorStore instance can check across processes", async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), "lv-test-persist-"));
    try {
      const depsA = makeDeps(tmpDir);
      const anchored = await extractLeanAnchor(
        {
          file: resolve(FIXTURES, "clampNonNeg.ts"),
          symbol: "clampNonNeg",
          obligations: ["frame"],
        },
        depsA
      );

      // Fresh DiskAnchorStore with empty in-memory map loads from disk
      const depsB = makeDeps(tmpDir);
      const proof = `
import Anchor
namespace Proof
open Anchor
theorem target_frame (x lo hi : Int) (s0 s' : State) (o : Outcome Int Err)
    (_ : R_clampNonNeg x lo hi s0 o s') : FramePreserved s0 s' := trivial
end Proof
`;
      const res = await checkLeanProof({ anchorId: anchored.anchorId, proofSource: proof }, depsB);
      expect(res.status).toBe("Verified");
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  }, 30_000);
});
