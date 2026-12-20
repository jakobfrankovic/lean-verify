/**
 * JSON-RPC 2.0 stdio MCP server wired to real @lean-verify/core engine.
 * Spec: local-agent-tool-architecture.md §3.1
 *
 * Tools: extract_lean_anchor | check_lean_proof | verify_unit
 * Logs MUST go to stderr so stdout stays pure JSON-RPC.
 */

import {
  DiskAnchorStore,
  DiskProofCache,
  RealCliLlmProvider,
  RealLeanKernelVerifier,
  RealMfoLeanAnchor,
  applyProofModesToCheck,
  checkLeanProof,
  extractLeanAnchor,
  jevConfigFromEnv,
  proofModeConfigFromEnv,
  verifyUnit,
  type AgentToolDeps,
  type CliProviderKind,
} from "@lean-verify/core";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";

export const MCP_TOOL_DEFINITIONS = [
  {
    name: "extract_lean_anchor",
    description:
      "Deterministically extract a callable unit's Mathematical Function Object (MFO) and immutable Lean 4 Anchor.lean + expected theorem signatures. Prefer pairing with check_lean_proof so you write Proof.lean directly without spawning a nested LLM.",
    annotations: {
      readOnlyHint: true,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputSchema: {
      type: "object",
      required: ["file"],
      properties: {
        file: { type: "string" },
        symbol: { type: "string" },
        line: { type: "integer", minimum: 1 },
        obligations: {
          type: "array",
          items: { enum: ["frame", "noUnhandledExn", "termination", "contract"] },
        },
        formalSpec: {
          type: "object",
          required: ["post"],
          properties: { pre: { type: "string" }, post: { type: "string" } },
        },
      },
    },
  },
  {
    name: "check_lean_proof",
    description:
      "Check a candidate Proof.lean against a pinned anchorId using the trusted Check.lean harness, Lean 4 kernel, and #print axioms audit. Returns Verified/SoundnessLimited or structured unsolved ⊢ tactic goals mapped back to source lines.",
    annotations: {
      readOnlyHint: true,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputSchema: {
      type: "object",
      required: ["anchorId", "proofSource"],
      properties: {
        anchorId: { type: "string", pattern: "^sha256:[0-9a-f]{64}$" },
        proofSource: { type: "string" },
        verificationMode: { enum: ["current", "human", "auto"] },
        wantedDescription: { type: "string" },
      },
    },
  },
  {
    name: "verify_unit",
    description:
      "One-shot verification of a function or method via MFO -> CLI-LLM -> Lean 4 repair loop (blocked inside nested synthesis subprocesses). Modes: current (default), human, auto. A JEV score is never a Verified result.",
    annotations: {
      readOnlyHint: true,
      idempotentHint: false,
      openWorldHint: false,
    },
    inputSchema: {
      type: "object",
      required: ["file"],
      properties: {
        file: { type: "string" },
        symbol: { type: "string" },
        line: { type: "integer", minimum: 1 },
        spec: { type: "string" },
        obligations: {
          type: "array",
          items: { enum: ["frame", "noUnhandledExn", "termination", "contract"] },
        },
        maxRepairRounds: { type: "integer", minimum: 1, maximum: 6, default: 3 },
        verificationMode: { enum: ["current", "human", "auto"], default: "current" },
        wantedDescription: { type: "string" },
        autoMaxRetries: { type: "integer", minimum: 0, maximum: 8, default: 3 },
      },
    },
  },
] as const;

export function createMcpDeps(workspaceRoot: string): AgentToolDeps {
  const provider: CliProviderKind =
    (process.env.VERIFIER_LLM_PROVIDER as CliProviderKind | undefined) || "cursor-agent";
  const modelOverride = process.env.VERIFIER_LLM_MODEL?.trim() || undefined;
  return {
    anchor: new RealMfoLeanAnchor(),
    kernel: new RealLeanKernelVerifier(),
    llm: new RealCliLlmProvider({
      provider,
      modelOverride,
      timeoutMs: Number(process.env.VERIFIER_LLM_TIMEOUT_MS ?? "60000"),
    }),
    workspaceRoot,
    anchorStore: new DiskAnchorStore(join(workspaceRoot, ".verifier", "anchors")),
    proofCache: new DiskProofCache(join(workspaceRoot, ".verifier", "cache")),
    jev: jevConfigFromEnv(),
    proofMode: proofModeConfigFromEnv(),
  };
}

function writeJsonRpc(message: unknown): void {
  process.stdout.write(JSON.stringify(message) + "\n");
}

function logErr(msg: string): void {
  process.stderr.write(`[lean-verify mcp] ${msg}\n`);
}

export async function dispatchMcpTool(
  name: string,
  args: Record<string, unknown>,
  deps: AgentToolDeps
): Promise<unknown> {
  switch (name) {
    case "extract_lean_anchor":
      return extractLeanAnchor(
        {
          file: String(args.file ?? ""),
          symbol: args.symbol !== undefined ? String(args.symbol) : undefined,
          line: args.line !== undefined ? Number(args.line) : undefined,
          obligations: args.obligations as never,
          formalSpec: args.formalSpec as never,
        },
        deps
      );
    case "check_lean_proof": {
      const checked = await checkLeanProof(
        {
          anchorId: String(args.anchorId ?? ""),
          proofSource: String(args.proofSource ?? ""),
          verificationMode:
            args.verificationMode === "human" ||
            args.verificationMode === "auto" ||
            args.verificationMode === "current"
              ? args.verificationMode
              : undefined,
          wantedDescription:
            args.wantedDescription !== undefined ? String(args.wantedDescription) : undefined,
        },
        deps
      );
      return applyProofModesToCheck(
        checked,
        {
          verificationMode:
            args.verificationMode === "human" ||
            args.verificationMode === "auto" ||
            args.verificationMode === "current"
              ? args.verificationMode
              : undefined,
          wantedDescription:
            args.wantedDescription !== undefined ? String(args.wantedDescription) : undefined,
        },
        deps
      );
    }
    case "verify_unit":
      return verifyUnit(
        {
          file: String(args.file ?? ""),
          symbol: args.symbol !== undefined ? String(args.symbol) : undefined,
          line: args.line !== undefined ? Number(args.line) : undefined,
          spec: args.spec !== undefined ? String(args.spec) : undefined,
          formalSpec: args.formalSpec as never,
          obligations: args.obligations as never,
          maxRepairRounds:
            args.maxRepairRounds !== undefined ? Number(args.maxRepairRounds) : undefined,
          verificationMode:
            args.verificationMode === "human" ||
            args.verificationMode === "auto" ||
            args.verificationMode === "current"
              ? args.verificationMode
              : undefined,
          wantedDescription:
            args.wantedDescription !== undefined ? String(args.wantedDescription) : undefined,
          autoMaxRetries:
            args.autoMaxRetries !== undefined ? Number(args.autoMaxRetries) : undefined,
        },
        deps
      );
    default:
      throw new Error(`unknown tool: ${name}`);
  }
}

export async function runMcpServer(workspace?: string): Promise<void> {
  const workspaceRoot = resolve(workspace ?? process.cwd());
  logErr(`starting MCP server (workspace=${workspaceRoot})`);
  const deps = createMcpDeps(workspaceRoot);
  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });

  for await (const line of rl) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let req: { id?: string | number | null; method?: string; params?: Record<string, unknown> };
    try {
      req = JSON.parse(trimmed) as typeof req;
    } catch {
      logErr("invalid JSON on stdin");
      continue;
    }

    // JSON-RPC notifications have no id
    if (req.method === "notifications/initialized") {
      continue;
    }

    const id = req.id ?? null;
    try {
      if (req.method === "tools/list" || req.method === "list_tools") {
        writeJsonRpc({ jsonrpc: "2.0", id, result: { tools: MCP_TOOL_DEFINITIONS } });
        continue;
      }
      if (req.method === "tools/call" || req.method === "call_tool") {
        const name = String(req.params?.name ?? "");
        const args = (req.params?.arguments ?? {}) as Record<string, unknown>;
        const result = await dispatchMcpTool(name, args, deps);
        writeJsonRpc({
          jsonrpc: "2.0",
          id,
          result: { content: [{ type: "text", text: JSON.stringify(result) }] },
        });
        continue;
      }
      if (req.method === "initialize") {
        writeJsonRpc({
          jsonrpc: "2.0",
          id,
          result: {
            protocolVersion: "2024-11-05",
            serverInfo: { name: "lean-verify", version: "0.2.0" },
            capabilities: { tools: {} },
          },
        });
        continue;
      }
      if (req.method === "ping") {
        writeJsonRpc({ jsonrpc: "2.0", id, result: {} });
        continue;
      }
      writeJsonRpc({
        jsonrpc: "2.0",
        id,
        error: { code: -32601, message: `Method not found: ${req.method}` },
      });
    } catch (err) {
      writeJsonRpc({
        jsonrpc: "2.0",
        id,
        error: { code: -32000, message: err instanceof Error ? err.message : String(err) },
      });
    }
  }
}
