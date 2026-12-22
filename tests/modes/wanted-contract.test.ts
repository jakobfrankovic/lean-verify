import { expect, it } from "vitest";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DiskAnchorStore, InMemoryProofCache, RealLeanKernelVerifier, RealMfoLeanAnchor,
  resolveLeanBinary, verifyUnit, type AgentToolDeps,
} from "@lean-verify/core";

const wrong = "export function add(a: bigint, b: bigint): bigint { return a - b; }\n";
const right = wrong.replace("a - b", "a + b");

it.skipIf(!resolveLeanBinary())("Lean rejects subtraction and accepts only the repaired sum under one locked contract", async () => {
  const dir = mkdtempSync(join(tmpdir(), "lv-sum-"));
  try {
    const file = join(dir, "add.ts");
    writeFileSync(file, wrong);
    let translations = 0;
    let rewrites = 0;
    const deps: AgentToolDeps = {
      anchor: new RealMfoLeanAnchor(),
      kernel: new RealLeanKernelVerifier(),
      anchorStore: new DiskAnchorStore(dir),
      proofCache: new InMemoryProofCache(),
      wantedMatchClient: { async scoreWantedMatch() { return { score: 1 }; } },
      sourceRewriter: { async rewrite() {
        expect(readFileSync(file, "utf8")).toBe(wrong);
        return ++rewrites === 1 ? wrong.replace("a - b", "a * b") : right;
      } },
      llm: {
        config: { provider: "llm", timeoutMs: 1000 },
        async invoke(prompt) {
          if (prompt.startsWith("Translate")) {
            translations++;
            expect(prompt).not.toContain("a - b");
            return { rawStdout: '["+", "a", "b"]', leanModuleSource: "" };
          }
          // Use exactly the required signatures. Lean must reject h.1 for subtraction.
          const proof = ["import Anchor", "namespace Proof"];
          for (const [, name, sig] of prompt.matchAll(/- `Proof\.(target_\w+)` : `([^`]+)`/g)) {
            const tactic = name === "target_frame" ? "trivial" : sig!.endsWith("∧ s' = s0") ? "exact h" : "exact h.1";
            proof.push(`theorem ${name} : ${sig} := by\n  intro a b s0 s' o h\n  ${tactic}`);
          }
          const src = [...proof, "end Proof"].join("\n");
          return { rawStdout: src, leanModuleSource: src };
        },
      },
    };
    const input = { file, symbol: "add", maxRepairRounds: 1, wantedDescription: "Return the sum" };
    const failed = await verifyUnit({ ...input, verificationMode: "human" }, deps);
    expect(failed.proofMode?.comparison?.provedDescription, JSON.stringify(failed.kernel)).toContain("a - b");
    expect(failed.proofMode?.comparison?.matched).toBe(true);
    expect(failed.status).toBe("IncompleteOrRefuted");
    expect(failed.proofMode?.wantedContract?.post).toContain("a + b");
    expect(readFileSync(file, "utf8")).toBe(wrong);
    const fixed = await verifyUnit({ ...input, verificationMode: "auto" }, deps);
    expect(fixed.status, JSON.stringify(fixed.kernel)).toBe("Verified");
    expect(fixed.provedDescription).toContain("a + b");
    expect(fixed.proofMode?.autoLoop?.stopReason).toBe("contractProved");
    expect(translations).toBe(2); // One per run, never per repair.
    expect(rewrites).toBe(2);
    expect(readFileSync(file, "utf8")).toBe(right);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 90000);
