/** Tier-1 fixture: Account.applyCharges (architecture worked example). */
export class AccountFrozenError extends Error {}

export function computeFee(raw: bigint): bigint {
  return raw < 0n ? 0n : raw / 10n;
}

export class Account {
  balance: bigint = 0n;
  txCount: bigint = 0n;
  readonly frozen: boolean = false;

  applyCharges(charges: readonly bigint[], maxBatch: bigint): bigint {
    if (this.frozen) {
      throw new AccountFrozenError();
    }
    let applied = 0n;
    for (const raw of charges) {
      const fee = computeFee(raw);
      const cost = raw + fee;
      if (applied + cost <= maxBatch && this.balance >= cost) {
        this.balance -= cost;
        this.txCount += 1n;
        applied += cost;
      } else {
        break;
      }
    }
    return applied;
  }
}
