# lean-verify

Language-agnostic **Lean 4** verification monorepo: extract callable units into a **Mathematical Function Object (MFO)**, emit a trusted **Anchor.lean**, synthesize or accept **Proof.lean**, and decide validity only via the Lean kernel + `#print axioms`.

> **Status:** first implementable scaffold. Extraction, Anchor emission, Lake kernel, and CLI-LLM are **stubs with TODOs**. `pnpm install` / `pnpm test` pass smoke tests without Lean installed.

## Architecture

```
packages/
  core/        # @lean-verify/core — ZERO vscode imports
  agent-cli/   # @lean-verify/agent-cli — MCP stdio + --json CLI (lean-verify / verifier)
  vscode-ext/  # @lean-verify/vscode-ext — Extension Host UI & contribution points
```

Shared pipeline Concepts (see [`docs/pipeline.md`](./docs/pipeline.md)):

1. **Extraction** — Tree-sitter → CoreIR → GSSA/MFO (`MathFunctionObject`, `SoundnessEnvelope`)
2. **Trusted anchor** — deterministic `MfoLeanAnchor` → `Anchor.lean` + `Check.lean`
3. **Untrusted proof** — CLI LLM (`CliLlmProvider`) or agent BYOP `Proof.lean`
4. **Oracle** — `LeanKernelVerifier` (`lake env lean --json`) + axiom class audit
5. **Surfaces** — MCP / `--json` CLI / VS Code `languageModelTools`

After Lean accepts a proof, the tool always shows a plain description of what was proved. The description comes from the accepted `Check.lean` obligations and the axiom audit, even when JEV is off.

After Lean returns, the proved description (and the wanted description when one was supplied) is saved as markdown under `.verifier/descriptions/`, one file per function and run. The CLI and VS Code print the saved path. Reopening that file is not a Verified result.

Verification modes (default **current**):

1. `current` — prove and show the proved description. Stop.
2. `human` — show the proved description next to the wanted description, then stop for the user to decide.
3. `auto` — change the code, prove again, and compare until the match is close or a stop condition hits (proof fails, match does not improve, or retry limit). Always show the last proved behavior.

Wanted behavior is user-supplied: CLI `--wanted`, VS Code setting `verifier.wantedBehavior`. If it is missing, modes `human` and `auto` say so and fall back to current behavior.

Optional **JEV match** (default off): when on, JEV scores whether the proved description matches the wanted description. The JEV score is not a verification result. Enable with CLI `--jev` or VS Code setting `verifier.jev.enabled`. When JEV is off, both descriptions are still shown and JEV is not called.

Dual agent modes:

- **Mode A** `verify_unit` — one-shot nested CLI-LLM repair (recursion-guarded)
- **Mode B** `extract_lean_anchor` + `check_lean_proof` — bring-your-own-proof

## Quick start

```bash
pnpm install
pnpm typecheck
pnpm test
```

CLI stubs (after `pnpm --filter @lean-verify/agent-cli build`):

```bash
pnpm --filter @lean-verify/agent-cli exec lean-verify anchor src/file.ts --symbol Foo.bar --json
pnpm --filter @lean-verify/agent-cli exec lean-verify mcp
```

### Exit codes

| Code | Meaning |
| ---: | --- |
| 0 | Verified |
| 2 | SoundnessLimited |
| 10 | IncompleteOrRefuted |
| 11 | InputOrExtractionError |
| 12 | SecurityOrPolicyViolation |

## Scaffolded vs TODO

| Landed in this PR | Still TODO |
| --- | --- |
| Monorepo + TypeScript interfaces (MFO / CoreIR / plugin boundary / Lean + LLM + agent tools) | Tree-sitter `.scm` adapters + GSSA lowerer |
| Stub modules with clear TODOs | Real `MfoLeanAnchor` emitter |
| `lean-verify` CLI `--json` stubs + MCP tool registration | Lake pool + `lean --json` oracle |
| VS Code `package.json` commands + `languageModelTools` | CodeLens, diagnostics, IPC bridge, installer |
| Tier 1–3 fixture folders + passing smoke / `.todo` tests | Full catalog gates; differential eval harness |

## Specs

Project Concept docs (authoritative; summarized in-repo):

- Mathematical Function Model (MFO)
- CLI-LLM → Lean verification
- Local agent tool architecture
- Differential model eval plan
- Expanded verification tests

See [`docs/pipeline.md`](./docs/pipeline.md).

## License

TBD
