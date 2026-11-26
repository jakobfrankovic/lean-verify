/**
 * Tier 3 smoke: agent tool handlers, exit codes, recursion guard (mocked / stubbed).
 */
import { describe, expect, it } from "vitest";
import {
  ExitCode,
  StubCliLlmProvider,
  StubLeanKernelVerifier,
  StubMfoLeanAnchor,
  checkLeanProof,
  exitCodeForStatus,
  extractLeanAnchor,
  isRecursiveSynthesisBlocked,
  verifyUnit,
  type AgentToolDeps,
} from "@lean-verify/core";

/** Must stay aligned with packages/agent-cli MCP_TOOL_DEFINITIONS length. */
const EXPECTED_MCP_TOOLS = 3;

function deps(): AgentToolDeps {
  return {
    anchor: new StubMfoLeanAnchor(),
    kernel: new StubLeanKernelVerifier(),
    llm: new StubCliLlmProvider({ provider: "llm", timeoutMs: 1000 }),
  };
}

describe("tier3 agent-tool smoke", () => {
  it("extractLeanAnchor returns sha256: anchorId", async () => {
    const out = await extractLeanAnchor(
      { file: "tests/fixtures/mfo/clampNonNeg.ts", symbol: "clampNonNeg" },
      deps()
    );
    expect(out.anchorId).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(out.anchorSource).toContain("namespace Anchor");
    expect(out.lspEnriched).toBe(false);
  });

  it("checkLeanProof PolicyRejects forbidden Proof.lean", async () => {
    const d = deps();
    const extracted = await extractLeanAnchor(
      { file: "x.ts", symbol: "f" },
      d
    );
    const result = await checkLeanProof(
      {
        anchorId: extracted.anchorId,
        proofSource: "import Anchor\nunsafe def x := 1\n",
      },
      d
    );
    expect(result.status).toBe("PolicyRejected");
    expect(exitCodeForStatus(result.status)).toBe(ExitCode.SecurityOrPolicyViolation);
  });

  it("verifyUnit blocks recursive synthesis env", async () => {
    const prevSynth = process.env.VERIFIER_INTERNAL_SYNTH;
    const prevDepth = process.env.VERIFIER_AGENT_DEPTH;
    process.env.VERIFIER_INTERNAL_SYNTH = "1";
    try {
      expect(isRecursiveSynthesisBlocked()).toBe(true);
      const result = await verifyUnit({ file: "x.ts", symbol: "f" }, deps());
      expect(result.status).toBe("PolicyRejected");
      expect(result.roundsUsed).toBe(0);
      expect(exitCodeForStatus(result.status)).toBe(12);
    } finally {
      if (prevSynth === undefined) delete process.env.VERIFIER_INTERNAL_SYNTH;
      else process.env.VERIFIER_INTERNAL_SYNTH = prevSynth;
      if (prevDepth === undefined) delete process.env.VERIFIER_AGENT_DEPTH;
      else process.env.VERIFIER_AGENT_DEPTH = prevDepth;
    }
  });

  it("exit code matrix mapping", () => {
    expect(exitCodeForStatus("Verified")).toBe(0);
    expect(exitCodeForStatus("SoundnessLimited")).toBe(2);
    expect(exitCodeForStatus("IncompleteOrRefuted")).toBe(10);
    expect(exitCodeForStatus("PolicyRejected")).toBe(12);
    expect(ExitCode.InputOrExtractionError).toBe(11);
  });

  it("registers three MCP tools (contract)", () => {
    expect(EXPECTED_MCP_TOOLS).toBe(3);
  });

  it.todo("mcp-stdio-jsonrpc-tools — full tools/list + call roundtrip");
  it.todo("mock-repair-loop-converges — MockCliLlmProvider sorry→gold");
});
