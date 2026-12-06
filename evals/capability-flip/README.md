# Stage 0 Capability-Flip Benchmark (`0/10` → Solved)

Implements the Stage 0 capability-flip protocol from `formal-coding-benchmark.md` §4.1.

## Protocol

For each problem:

1. **Freeze Context Bundle & `context_sha256`:** Hash `prompt.md` + sorted `workspace/` files (excluding `oracle/`).
2. **`C0` (Weak Model Baseline):** Run `--trials 10` stateless trials with NO `lean-verify` (`VERIFIER_EVAL_MODE=1`). Problem qualifies when `C0 == 0/10` on the hidden independent oracle.
3. **`R1` (Strong Model Reference):** Run `--strong-trials 3` stateless trials with the exact same `context_sha256` and NO `lean-verify`. Confirms the task is unambiguous and solvable from context alone.
4. **`T1` (Weak Model + `lean-verify`):** Run `--trials 10` stateless trials asserting byte-identical `context_sha256`, adding ONLY `lean-verify` (`extract_lean_anchor` + `check_lean_proof`). Computes exact one-sided & two-sided Fisher's exact p-values and 95% Clopper–Pearson conservative binomial bounds.

## Included Problems

| ID | Language | Target Symbol | Subtle Defect Class (Passes Visible Tests, Caught by Hidden Oracle) |
| :--- | :--- | :--- | :--- |
| `cf01-promo-charges-ts` | TypeScript | `Account.applyPromoCharges` | Unclamped promo rebate credits balance + mid-batch exception leaks partial mutation |
| `cf02-escrow-transfer-py` | Python | `EscrowLedger.transfer_with_fee` | Reference self-aliasing (`src is dst`, `dst is fee_vault`, `src is fee_vault`, all three) breaks balance conservation |
| `cf03-interval-search-ts` | TypeScript | `lowerBoundInterval` | Duplicate cluster leftmost invariant & half-open `[lo, hi)` boundary handling |

## Usage

```bash
# Validate that every problem's starter code passes visible tests & fails hidden oracle,
# while reference solutions pass both + extract clean Lean 4 anchors:
pnpm eval:capability-flip --validate-oracles

# Run live capability-flip benchmark with Cursor `agent` CLI:
pnpm eval:capability-flip \
  --mode capability-flip \
  --trials 10 \
  --provider cursor-agent \
  --weak-model <weak-slug> \
  --strong-model <strong-slug> \
  --enforce-context-hash \
  --out-json evals/capability-flip/report.json \
  --out-md evals/capability-flip/report.md
```
