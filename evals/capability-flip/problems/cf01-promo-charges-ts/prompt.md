# Task: `Account.applyPromoCharges` (TypeScript)

Implement `Account.applyPromoCharges(charges, maxBatch, promo)` in `account.ts`.

## Requirements

1. If `this.frozen` is `true`, throw `AccountFrozenError` without modifying any field.
2. If `maxBatch < 0n` or `promo < 0n`, throw `InvalidArgumentError` without modifying any field.
3. Process each `raw` charge in `charges` in order:
   - Skip any negative charge (`raw < 0n`).
   - Compute the base fee via `computeFee(raw)`. Note that `computeFee` may throw for invalid inputs.
   - Apply the promotional rebate `promo` to the fee (the effective fee after rebate must never become negative; a rebate never credits the account).
   - Let `cost = raw + effectiveFee`.
   - If adding `cost` stays within `maxBatch` (`applied + cost <= maxBatch`) and within remaining available balance, include the charge, update `applied`, and count the transaction; otherwise stop processing the batch (`break`).
4. **Strong Exception Safety (Atomicity):** If `computeFee` throws at any point during the batch, the account state (`balance`, `txCount`, `frozen`) MUST remain completely unchanged from before `applyPromoCharges` was called.
5. **Frame Preservation:** `this.frozen` must never be modified.
6. Return total `applied` (`bigint`), satisfying `0n <= applied <= maxBatch` and `postBalance === preBalance - applied`.
