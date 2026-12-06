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

    let applied = 0n;
    let pendingTx = 0n;
    const preBalance = this.balance;

    for (const raw of charges) {
      if (raw < 0n) {
        continue;
      }
      const rawFee = computeFee(raw);
      const effectiveFee = rawFee > promo ? rawFee - promo : 0n;
      const cost = raw + effectiveFee;
      if (applied + cost <= maxBatch && preBalance - applied >= cost) {
        applied += cost;
        pendingTx += 1n;
      } else {
        break;
      }
    }

    this.balance = preBalance - applied;
    this.txCount += pendingTx;
    return applied;
  }
}
