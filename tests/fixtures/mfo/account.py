"""Tier-1 fixture: Account.apply_charges (Python twin of account.ts)."""

from typing import Sequence


class AccountFrozenError(Exception):
    pass


def compute_fee(raw: int) -> int:
    return 0 if raw < 0 else raw // 10


class Account:
    balance: int
    tx_count: int
    frozen: bool

    def __init__(self) -> None:
        self.balance = 0
        self.tx_count = 0
        self.frozen = False

    def apply_charges(self, charges: Sequence[int], max_batch: int) -> int:
        if self.frozen:
            raise AccountFrozenError()
        applied = 0
        for raw in charges:
            fee = compute_fee(raw)
            cost = raw + fee
            if applied + cost <= max_batch and self.balance >= cost:
                self.balance -= cost
                self.tx_count += 1
                applied += cost
            else:
                break
        return applied
