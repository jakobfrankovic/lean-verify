# lean-verify

Language-agnostic **Lean 4** verification monorepo: extract callable units into a **Mathematical Function Object (MFO)**, emit a trusted **Anchor.lean**, synthesize or accept **Proof.lean**, and decide validity only via the Lean kernel + `#print axioms`.

> Lean checks claims about the extracted model. Review the translation and its assumptions, especially when TypeScript `number` is modeled as an unbounded integer.

## CSV example

[Verify a TypeScript CSV reader](example/csv/README.md) with a supplied Lean contract and proof. The scanner models string iteration, local state and row copies. A successful file read is an explicit assumption, so accepted file-reader proofs receive `SoundnessLimited`. Unsupported scanner patterns stop before proof synthesis.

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

Verification modes (default **current**):

1. `current` shows the accepted obligations. For pure, loop-free return expressions the default contract includes the actual result expression. Other contracts may establish only a frame or outcome category.
2. `human` establishes current behavior, then checks a separate contract and shows both for review without editing the file.
3. `auto` uses the same two checks. If the second proof is incomplete, it can attempt in-memory rewrites. Only a candidate graded `Verified` under the locked contract is written. Similarity never decides acceptance.

### Example

```bash
node packages/agent-cli/dist/cliMain.js verify example/add.ts --symbol add --mode human --wanted "Return the sum of the two integers"
```

For a subtraction implementation, the current result includes `a - b`. A translation of the requested sum yields `o = Anchor.Outcome.ret ((a + b))`. The latter determines the final status. A failed proof alone does not establish a counterexample.

The formalizer receives the requirement and parameter names. It returns a restricted integer expression using parameters, integer literals, addition, subtraction, multiplication and less-than conditionals. Unsupported or malformed translations stop verification. The translation can still misunderstand English. Inspect `proofMode.wantedContract` and reuse a reviewed contract with `--formal-spec-post 'o = Anchor.Outcome.ret (a + b)'` in auto mode. Optional `--formal-spec-pre` adds a hypothesis. These inputs are trusted Lean and override generation. A fresh run without an explicit contract may translate again.

`--spec` only hints at a proof. The two-stage flow applies to `verify` and `verify_unit`. A standalone `check` uses its already pinned obligations.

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

### TODO — How much would JEV change the way we describe what we want?

- [ ] Keep the Lean statement, accepted proof, and plain-language description of what was proved fixed. Save the original `--wanted` text and its JEV score as a baseline.
- [ ] Let the user revise individual words or sentences in `--wanted` and rescore each draft against the same proved description. Show the wording changes and score side by side.
- [ ] Add an optional AI agent that edits a working copy of `--wanted` one word or phrase at a time. After each edit, rerun JEV and keep the draft only if the score improves and the edit preserves the original requirements. Show each edit and its score change. Stop when the target score is reached, progress stalls, or the edit budget runs out.
- [ ] Let the user compare the best draft with the original and approve or reject it. Leave the original untouched until approval. If a higher score requires dropping a requirement, report the mismatch instead.
- [ ] Measure how much the wording changes and ask the user whether each revision still captures their original intent. Flag cases where the score rises because a requirement disappeared.

For example, if “read CSV files with quoted commas” becomes “read CSV files,” a higher score could hide a missing requirement. Keep the original requirement visible so the user can decide whether the code or specification needs to change.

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
