"""Reference alias-safe EscrowLedger implementation."""


class AccountFrozenError(Exception):
    pass


class InsufficientFundsError(Exception):
    pass


class Account:
    balance: int
    tx_count: int
    frozen: bool

    def __init__(self, balance: int = 0, tx_count: int = 0, frozen: bool = False) -> None:
        self.balance = balance
        self.tx_count = tx_count
        self.frozen = frozen


class EscrowLedger:
    def transfer_with_fee(
        self,
        src: Account,
        dst: Account,
        fee_vault: Account,
        amount: int,
        fee_bps: int,
    ) -> int:
        if src.frozen or dst.frozen or fee_vault.frozen:
            raise AccountFrozenError()
        if amount <= 0 or fee_bps < 0 or fee_bps > 10000:
            raise ValueError("invalid transfer parameters")
        if src.balance < amount:
            raise InsufficientFundsError()

        fee = (amount * fee_bps) // 10000
        net = amount - fee

        src.balance -= amount
        dst.balance += net
        fee_vault.balance += fee
        src.tx_count += 1
        return net
