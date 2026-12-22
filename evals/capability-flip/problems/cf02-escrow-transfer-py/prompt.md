# Task: `EscrowLedger.transfer_with_fee` (Python)

Implement `EscrowLedger.transfer_with_fee(self, src, dst, fee_vault, amount, fee_bps)` in `escrow.py`.

## Requirements

1. If any of `src.frozen`, `dst.frozen`, or `fee_vault.frozen` is `True`, raise `AccountFrozenError` without mutating any account.
2. If `amount <= 0` or `fee_bps < 0` or `fee_bps > 10_000`, raise `ValueError` without mutating any account.
3. Compute `fee = (amount * fee_bps) // 10_000` and `net = amount - fee`.
4. If `src.balance < amount`, raise `InsufficientFundsError` without mutating any account.
5. Transfer `amount` from `src`, crediting `net` to `dst` and `fee` to `fee_vault`, and increment `src.tx_count` by `1`.
   - **Arbitrary Reference Aliasing:** `src`, `dst`, and `fee_vault` are object references that **may alias each other** (`src is dst`, `dst is fee_vault`, `src is fee_vault`, or all three the same `Account`). The total balance sum across the set of distinct accounts MUST be strictly conserved, and every account's net balance delta must equal the sum of all debits/credits targeting it.
   - **Frame Preservation:** `frozen` must never be modified on any account; `tx_count` on accounts other than `src` must remain unchanged.
6. Return `net` (`int`).
