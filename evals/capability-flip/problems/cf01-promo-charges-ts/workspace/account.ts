export class AccountFrozenError extends Error {
  constructor() {
    super("Account is frozen");
  }
}

export class InvalidArgumentError extends Error {
  constructor(msg = "Invalid argument") {
    super(msg);
  }
}

export function defaultComputeFee(raw: bigint): bigint {
  return raw < 0n ? 0n : raw / 10n;
}

export class Account {
  balance: bigint;
  txCount: bigint;
  readonly frozen: boolean;

  constructor(balance = 0n, txCount = 0n, frozen = false) {
    this.balance = balance;
    this.txCount = txCount;
    this.frozen = frozen;
  }

  applyPromoCharges(
    charges: readonly bigint[],
    maxBatch: bigint,
    promo: bigint,
    computeFee: (raw: bigint) => bigint = defaultComputeFee
  ): bigint {
    if (this.frozen) {
      throw new AccountFrozenError();
    }
    if (maxBatch < 0n || promo < 0n) {
      throw new InvalidArgumentError();
    }
    // Starter implementation (contains subtle bugs in rebate clamping and exception atomicity)
    let applied = 0n;
    for (const raw of charges) {
      const fee = computeFee(raw) - promo;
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
