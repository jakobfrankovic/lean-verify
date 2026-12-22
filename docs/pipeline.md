# Lean Verify Pipeline (summary)

This in-repo summary points at the Project architecture Concepts. Full formal specs live in the Project store docs (not duplicated verbatim here).

## Packages

| Package | Role |
| --- | --- |
| `@lean-verify/core` | Headless engine: MFO / CoreIR types, extraction stubs, Lean anchor/kernel stubs, CLI-LLM stubs, agent tool handlers. **Zero `vscode` imports.** |
| `@lean-verify/agent-cli` | `lean-verify` / `verifier` CLI (`anchor` \| `check` \| `verify` `--json`) + MCP stdio server for the three tools. |
| `@lean-verify/vscode-ext` | Extension Host: commands, language-model tools contribution points, future CodeLens / IPC / LSP enricher. |

## Pipeline (Concept names)

```
Source (TS / Python / Rust / …)
  → Stage 1: Tree-sitter CST + .scm queries          [StubTreeSitterHost]
  → Stage 2: Optional LSP SemanticEnricherPort       [HeadlessNoopEnricher | VscodeLspEnricher]
  → CoreIR → GSSA / InductiveLoopRelation lowering
  → MathFunctionObject (MFO) + SoundnessEnvelope + sourceMap
  → MfoLeanAnchor → Anchor.lean + Check.lean         [trusted, hash-pinned]
  → Proof.lean (CLI-LLM or agent BYOP)               [untrusted]
  → LeanKernelVerifier (lake env lean --json)
  → #print axioms audit → Verified | SoundnessLimited | fail
```

Concepts: **Mathematical Function Object (MFO)**, **CoreIR**, **SoundnessEnvelope**, **OpaqueHavoc**, **VerificationEnginePlugin**, **Anchor / Proof / Check** partition, **CliLlmProvider**, **BYOP** (`extract_lean_anchor` + `check_lean_proof`) vs **Mode A** (`verify_unit`).

## Agent tools

| Tool | Mode |
| --- | --- |
| `extract_lean_anchor` | BYOP step 1 — pin `anchorId = sha256:…` |
| `check_lean_proof` | BYOP step 2 — kernel + axiom audit |
| `verify_unit` | One-shot CLI-LLM repair loop (recursion-guarded) |

CLI exit codes: `0` Verified · `2` SoundnessLimited · `10` IncompleteOrRefuted · `11` Input/extraction · `12` Security/policy.

After a kernel accept, the proved description is always shown and is derived from `Check.lean` plus the axiom audit.

Modes: `--mode current|human|auto` / `verifier.mode` (default `current`). Wanted behavior: `--wanted` / `verifier.wantedBehavior`. With wanted text, human and auto first establish current behavior, then check an independent contract. A trusted formal postcondition overrides translation. Otherwise the agent supplies a restricted integer expression and the verifier constructs the Lean postcondition. The contract is fixed across all attempts. Only a verified candidate can replace the original. The retry budget is `--auto-retries` / `verifier.autoLoop.maxRetries`.

Optional JEV match (default off): `--jev` / `verifier.jev.enabled`. When on, JEV scores whether the proved description matches the wanted description. The score never changes `Verified` / `SoundnessLimited`. When JEV is off, both descriptions are still shown and JEV is not called.

## Test tiers (scaffold)

From **Expanded Verification Test Catalog**:

1. **Deterministic MFO / Anchor** — `tests/mfo` + `tests/fixtures/mfo`
2. **Lean kernel soundness** — `tests/kernel` + `tests/fixtures/lean` (no Lake required yet)
3. **Mock CLI / agent-tools** — `tests/agent-tools`

Run: `pnpm install && pnpm test`

## Spec pointers (Project)

- Language-agnostic Mathematical Deconstruction of Functions and Methods
- CLI-LLM to Lean 4 Verification Pipeline
- Local Agent Tool Architecture for Autonomous Verification
- Differential Model Evaluation Plan
- Expanded Verification Test Catalog
