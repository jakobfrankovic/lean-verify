"""Visible unit tests for EscrowLedger.transfer_with_fee (distinct accounts only)."""

import importlib.util
import os
import sys


def load_module():
    target = os.environ.get("TARGET_FILE") or os.path.join(os.path.dirname(__file__), "escrow.py")
    spec = importlib.util.spec_from_file_location("escrow_under_test", target)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def main():
    mod = load_module()
    ledger = mod.EscrowLedger()

    # Test 1: distinct src, dst, vault
    src = mod.Account(balance=1000, tx_count=0, frozen=False)
    dst = mod.Account(balance=200, tx_count=3, frozen=False)
    vault = mod.Account(balance=50, tx_count=1, frozen=False)
    net = ledger.transfer_with_fee(src, dst, vault, 500, 250)  # 2.5% fee = 12
    assert net == 488
    assert src.balance == 500
    assert dst.balance == 688
    assert vault.balance == 62
    assert src.tx_count == 1
    assert dst.tx_count == 3
    assert vault.tx_count == 1

    # Test 2: frozen account raises without mutating
    f_src = mod.Account(balance=1000, tx_count=0, frozen=True)
    try:
        ledger.transfer_with_fee(f_src, dst, vault, 100, 100)
        assert False, "expected AccountFrozenError"
    except mod.AccountFrozenError:
        assert f_src.balance == 1000

    # Test 3: insufficient funds raises without mutating
    poor = mod.Account(balance=50, tx_count=0, frozen=False)
    try:
        ledger.transfer_with_fee(poor, dst, vault, 100, 100)
        assert False, "expected InsufficientFundsError"
    except mod.InsufficientFundsError:
        assert poor.balance == 50
        assert poor.tx_count == 0


if __name__ == "__main__":
    main()
