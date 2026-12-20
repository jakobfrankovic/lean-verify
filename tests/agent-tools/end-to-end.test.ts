/**
 * Tier 3: CLI LLM provider profiles, Windows spawn resolution, real subprocess stdin/env guards,
 * bounded Lean-diagnostic repair loop convergence, CLI cross-process roundtrip, and MCP stdio JSON-RPC.
 */
import { describe, expect, it } from "vitest";
import {
  DiskAnchorStore,
  InMemoryProofCache,
  RealCliLlmProvider,
  RealLeanKernelVerifier,
  RealMfoLeanAnchor,
  buildProviderCommand,
  extractLeanCodeBlock,
  missingCliLlmMessage,
  resolveExecutableForSpawn,
  resolveLeanBinary,
  verifyUnit,
  type AgentToolDeps,
  type CancellationToken,
  type CliLlmConfig,
  type CliLlmProvider,
} from "@lean-verify/core";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const HAS_LEAN = Boolean(resolveLeanBinary());
const CLI_DIST = resolve(__dirname, "../../packages/agent-cli/dist/cliMain.js");
const FIXTURES = resolve(__dirname, "../fixtures/mfo");

describe("CliLlmProvider profiles & Windows spawn safety", () => {
  it("uses exact verified Cursor agent flags and omits --model by default", () => {
    const def = buildProviderCommand({ provider: "cursor-agent", timeoutMs: 60_000 });
    expect(def.binary).toBe("agent");
    expect(def.args).toEqual(["--print", "--output-format", "text", "--mode", "ask", "--trust"]);
    expect(def.args).not.toContain("--model");

    const over = buildProviderCommand({
      provider: "cursor-agent",
      modelOverride: "claude-sonnet-4-5",
      timeoutMs: 60_000,
    });
    expect(over.args).toEqual([
      "--print",
      "--output-format",
      "text",
      "--mode",
      "ask",
      "--trust",
      "--model",
      "claude-sonnet-4-5",
    ]);
  });

  it("supports claude-code, codex, gemini, ollama, llm, and custom without leaking model flags by default", () => {
    expect(buildProviderCommand({ provider: "claude-code", timeoutMs: 1000 }).args).not.toContain(
      "--model"
    );
    expect(buildProviderCommand({ provider: "codex", timeoutMs: 1000 }).args).toEqual([
      "exec",
      "--sandbox",
      "read-only",
      "--skip-git-repo-check",
      "-",
    ]);
    expect(buildProviderCommand({ provider: "codex", modelOverride: "o3", timeoutMs: 1000 }).args).toContain(
      "-m"
    );
    expect(buildProviderCommand({ provider: "gemini", timeoutMs: 1000 }).args).not.toContain("-m");
    expect(buildProviderCommand({ provider: "llm", timeoutMs: 1000 }).args).toEqual(["--no-stream"]);
    expect(buildProviderCommand({ provider: "ollama", modelOverride: "llama3", timeoutMs: 1000 }).args).toEqual([
      "run",
      "llama3",
      "--nowordwrap",
    ]);
    expect(
      buildProviderCommand({
        provider: "custom",
        binaryPath: "/usr/bin/my-llm",
        customArgs: ["--mode", "proof", "--model={{model}}"],
        timeoutMs: 1000,
      }).args
    ).toEqual(["--mode", "proof"]);
  });

  it("safely resolves Windows .ps1 and .cmd wrappers without shell interpolation", () => {
    const tmpDir = mkdtempSync(join(tmpdir(), "lv-win-"));
    try {
      const ps1 = join(tmpDir, "agent.ps1");
      const cmd = join(tmpDir, "tool.cmd");
      writeFileSync(ps1, "# mock ps1\n", "utf8");
      writeFileSync(cmd, "@echo off\n", "utf8");

      const resolvedPs1 = resolveExecutableForSpawn(ps1, ["--print", "--mode", "ask"], "win32");
      expect(resolvedPs1.command).toBe("powershell.exe");
      expect(resolvedPs1.args).toEqual([
        "-NoProfile",
        "-ExecutionPolicy",
        "Bypass",
        "-File",
        ps1,
        "--print",
        "--mode",
        "ask",
      ]);

      const resolvedCmd = resolveExecutableForSpawn(cmd, ["--print"], "win32");
      expect(resolvedCmd.command.toLowerCase()).toContain("cmd.exe");
      expect(resolvedCmd.args.slice(0, 4)).toEqual(["/d", "/s", "/c", cmd]);

      // Rejects shell metacharacters in .cmd args
      expect(() => resolveExecutableForSpawn(cmd, ["--model", "foo&calc"], "win32")).toThrow(
        /unsafe argument/i
      );
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("spawns real subprocess via stdin and injects recursion guard env vars", async () => {
    const script = [
      "let data = '';",
      "process.stdin.on('data', c => data += c);",
      "process.stdin.on('end', () => {",
      "  const ok = process.env.VERIFIER_INTERNAL_SYNTH === '1' && Number(process.env.VERIFIER_AGENT_DEPTH) >= 1;",
      "  console.log(JSON.stringify({ result: '```lean\\nimport Anchor\\n-- stdin:' + data.trim() + ' guard:' + ok + '\\n```' }));",
      "});",
    ].join(" ");

    const provider = new RealCliLlmProvider({
      provider: "custom",
      binaryPath: process.execPath,
      customArgs: ["-e", script],
      timeoutMs: 10_000,
    });

    const out = await provider.invoke("hello_prompt", { isCancellationRequested: false });
    expect(out.leanModuleSource).toContain("import Anchor");
    expect(out.leanModuleSource).toContain("stdin:hello_prompt");
    expect(out.leanModuleSource).toContain("guard:true");
  });

  it("reports a missing coding CLI with the program name, verify, and --provider", async () => {
    const missing = "lean-verify-missing-cli-xyz";
    const provider = new RealCliLlmProvider({
      provider: "custom",
      binaryPath: missing,
      timeoutMs: 2_000,
    });

    await expect(
      provider.invoke("hello_prompt", { isCancellationRequested: false })
    ).rejects.toThrow(missingCliLlmMessage(missing));
    expect(missingCliLlmMessage(missing)).toContain(`Missing coding CLI "${missing}"`);
    expect(missingCliLlmMessage(missing)).toContain("verify needs");
    expect(missingCliLlmMessage(missing)).toContain("to write the proof");
    expect(missingCliLlmMessage(missing)).toContain("--provider");
    expect(missingCliLlmMessage("agent")).not.toContain("Verified");
  });

  it("extracts fenced lean code blocks cleanly from JSON and ANSI output", () => {
    const raw = `\x1b[32m{"result":"Here is your proof:\\n\`\`\`lean\\nimport Anchor\\nnamespace Proof\\nend Proof\\n\`\`\`"}\x1b[0m`;
    expect(extractLeanCodeBlock(raw)).toBe("import Anchor\nnamespace Proof\nend Proof\n");
  });
});

class SequenceMockLlm implements CliLlmProvider {
  public readonly config: CliLlmConfig = { provider: "llm", timeoutMs: 5000 };
  public readonly receivedPrompts: string[] = [];
  private idx = 0;

  constructor(private readonly responses: readonly string[]) {}

  async invoke(
    promptStdin: string,
    _token: CancellationToken
  ): Promise<{ readonly rawStdout: string; readonly leanModuleSource: string }> {
    this.receivedPrompts.push(promptStdin);
    const resp = this.responses[Math.min(this.idx++, this.responses.length - 1)]!;
    return { rawStdout: resp, leanModuleSource: resp };
  }
}

describe.skipIf(!HAS_LEAN)("tier3 bounded repair loop & MCP stdio roundtrip", () => {
  it("converges in round 2 after Lean 4 rejects sorryAx in round 1", async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), "lv-repair-"));
    try {
      const sorryProof = `
import Anchor
namespace Proof
open Anchor
theorem target_frame (x lo hi : Int) (s0 s' : State) (o : Outcome Int Err)
    (_ : R_clampNonNeg x lo hi s0 o s') : FramePreserved s0 s' := by
  sorry
end Proof
`;
      const goldProof = `
import Anchor
namespace Proof
open Anchor
theorem target_frame (x lo hi : Int) (s0 s' : State) (o : Outcome Int Err)
    (_ : R_clampNonNeg x lo hi s0 o s') : FramePreserved s0 s' := trivial
end Proof
`;
      const mockLlm = new SequenceMockLlm([sorryProof, goldProof]);
      const deps: AgentToolDeps = {
        anchor: new RealMfoLeanAnchor(),
        kernel: new RealLeanKernelVerifier(),
        llm: mockLlm,
        anchorStore: new DiskAnchorStore(tmpDir),
        proofCache: new InMemoryProofCache(),
      };

      const res = await verifyUnit(
        {
          file: resolve(FIXTURES, "clampNonNeg.ts"),
          symbol: "clampNonNeg",
          obligations: ["frame"],
          maxRepairRounds: 3,
        },
        deps
      );

      expect(res.status).toBe("Verified");
      expect(res.roundsUsed).toBe(2);
      expect(mockLlm.receivedPrompts).toHaveLength(2);
      expect(mockLlm.receivedPrompts[1]).toContain("sorryAx");
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  }, 30_000);

  it("handles MCP stdio JSON-RPC initialize, tools/list, extract_lean_anchor, and check_lean_proof", async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), "lv-mcp-"));
    try {
      const responses = await new Promise<Array<Record<string, unknown>>>((resolvePromise, rejectPromise) => {
        const child = spawn(process.execPath, [CLI_DIST, "mcp", "--workspace", tmpDir], {
          shell: false,
          stdio: ["pipe", "pipe", "pipe"],
        });
        const lines: string[] = [];
        let buf = "";
        const parsed: Array<Record<string, unknown>> = [];
        let anchorId = "";

        child.stdout.on("data", (chunk: Buffer) => {
          buf += chunk.toString("utf8");
          let nl: number;
          while ((nl = buf.indexOf("\n")) >= 0) {
            const line = buf.slice(0, nl).trim();
            buf = buf.slice(nl + 1);
            if (!line) continue;
            lines.push(line);
            const msg = JSON.parse(line) as Record<string, unknown>;
            parsed.push(msg);

            if (msg.id === 3) {
              const res = msg.result as { content: Array<{ text: string }> };
              const payload = JSON.parse(res.content[0]!.text) as { anchorId: string };
              anchorId = payload.anchorId;
              const proof = `import Anchor\nnamespace Proof\nopen Anchor\ntheorem target_frame (x lo hi : Int) (s0 s' : State) (o : Outcome Int Err) (_ : R_clampNonNeg x lo hi s0 o s') : FramePreserved s0 s' := trivial\nend Proof\n`;
              child.stdin.write(
                JSON.stringify({
                  jsonrpc: "2.0",
                  id: 4,
                  method: "tools/call",
                  params: {
                    name: "check_lean_proof",
                    arguments: { anchorId, proofSource: proof },
                  },
                }) + "\n"
              );
              child.stdin.end();
            }
          }
        });

        child.on("error", rejectPromise);
        child.on("close", () => resolvePromise(parsed));

        child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize" }) + "\n");
        child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }) + "\n");
        child.stdin.write(
          JSON.stringify({
            jsonrpc: "2.0",
            id: 3,
            method: "tools/call",
            params: {
              name: "extract_lean_anchor",
              arguments: {
                file: resolve(FIXTURES, "clampNonNeg.ts"),
                symbol: "clampNonNeg",
                obligations: ["frame"],
              },
            },
          }) + "\n"
        );
      });

      expect(responses).toHaveLength(4);
      const listRes = responses.find((r) => r.id === 2)!.result as { tools: unknown[] };
      expect(listRes.tools).toHaveLength(3);

      const checkMsg = responses.find((r) => r.id === 4)!.result as { content: Array<{ text: string }> };
      const checkPayload = JSON.parse(checkMsg.content[0]!.text) as { status: string };
      expect(checkPayload.status).toBe("Verified");
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  }, 30_000);
});
