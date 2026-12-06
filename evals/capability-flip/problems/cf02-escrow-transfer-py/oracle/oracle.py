"""
HIDDEN INDEPENDENT ORACLE for CF-02 (EscrowLedger.transfer_with_fee).
Tests all 5 reference-aliasing equivalence classes, total-balance conservation,
frame preservation, and 500 randomized property trials.
"""

import importlib.util
import os
import random


def load_module():
    target = os.environ.get("TARGET_FILE") or os.path.join(
        os.path.dirname(__file__), "..", "workspace", "escrow.py"
    )
    spec = importlib.util.spec_from_file_location("escrow_oracle_target", target)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def unique_accounts(accounts):
    seen = {}
    for a in accounts:
        seen[id(a)] = a
    return list(seen.values())


def verify_case(mod, src, dst, vault, amount, fee_bps, label=""):
    ledger = mod.EscrowLedger()
    uniq = unique_accounts([src, dst, vault])
    pre_snap = {id(a): (a.balance, a.tx_count, a.frozen) for a in uniq}
    pre_total = sum(a.balance for a in uniq)

    expected_err = None
    if src.frozen or dst.frozen or vault.frozen:
        expected_err = mod.AccountFrozenError
    elif amount <= 0 or fee_bps < 0 or fee_bps > 10000:
        expected_err = ValueError
    elif src.balance < amount:
        expected_err = mod.InsufficientFundsError

    if expected_err is not None:
        try:
            ledger.transfer_with_fee(src, dst, vault, amount, fee_bps)
            raise AssertionError(f"{label}: expected {expected_err.__name__}, but succeeded")
        except expected_err:
            for a in uniq:
                assert (a.balance, a.tx_count, a.frozen) == pre_snap[id(a)], (
                    f"{label}: state mutated on exception for account {id(a)}"
                )
            return

    fee = (amount * fee_bps) // 10000
    net = amount - fee
    ret = ledger.transfer_with_fee(src, dst, vault, amount, fee_bps)
    assert ret == net, f"{label}: expected return {net}, got {ret}"

    # Check exact balance conservation across unique accounts
    post_total = sum(a.balance for a in uniq)
    assert post_total == pre_total, (
        f"{label}: total balance NOT conserved! pre={pre_total}, post={post_total}"
    )

    # Check exact per-account net delta, tx_count, and frozen frame
    expected_delta = {id(a): 0 for a in uniq}
    expected_delta[id(src)] -= amount
    expected_delta[id(dst)] += net
    expected_delta[id(vault)] += fee

    for a in uniq:
        pre_bal, pre_tx, pre_frozen = pre_snap[id(a)]
        assert a.balance == pre_bal + expected_delta[id(a)], (
            f"{label}: balance mismatch: expected {pre_bal + expected_delta[id(a)]}, got {a.balance}"
        )
        exp_tx = pre_tx + (1 if a is src else 0)
        assert a.tx_count == exp_tx, f"{label}: tx_count mismatch: expected {exp_tx}, got {a.tx_count}"
        assert a.frozen == pre_frozen, f"{label}: frozen frame violated"


def main():
    mod = load_module()

    # 1. Aliasing partition: src is dst (distinct fee_vault)
    a = mod.Account(1000, 2, False)
    v = mod.Account(100, 0, False)
    verify_case(mod, a, a, v, 400, 500, "src_is_dst")

    # 2. Aliasing partition: dst is fee_vault (distinct src)
    s = mod.Account(1000, 0, False)
    dv = mod.Account(250, 4, False)
    verify_case(mod, s, dv, dv, 400, 500, "dst_is_vault")

    # 3. Aliasing partition: src is fee_vault (distinct dst)
    sv = mod.Account(1000, 1, False)
    d = mod.Account(300, 0, False)
    verify_case(mod, sv, d, sv, 400, 500, "src_is_vault")

    # 4. Aliasing partition: src is dst is fee_vault (all three identical!)
    solo = mod.Account(1000, 7, False)
    verify_case(mod, solo, solo, solo, 400, 500, "all_three_aliased")

    # 5. Boundary fee_bps: 0 and 10000
    verify_case(mod, mod.Account(500), mod.Account(0), mod.Account(0), 500, 0, "bps_0")
    verify_case(mod, mod.Account(500), mod.Account(0), mod.Account(0), 500, 10000, "bps_10000")

    # 6. Invalid params & frozen guards
    verify_case(mod, mod.Account(500), mod.Account(0), mod.Account(0), 0, 100, "amount_0")
    verify_case(mod, mod.Account(500), mod.Account(0), mod.Account(0), -10, 100, "amount_neg")
    verify_case(mod, mod.Account(500), mod.Account(0), mod.Account(0), 100, -1, "bps_neg")
    verify_case(mod, mod.Account(500), mod.Account(0), mod.Account(0), 100, 10001, "bps_over")
    verify_case(mod, mod.Account(500), mod.Account(0, 0, True), mod.Account(0), 100, 100, "dst_frozen")
    verify_case(mod, mod.Account(500), mod.Account(0), mod.Account(0, 0, True), 100, 100, "vault_frozen")

    # 7. 500 randomized property trials across all aliasing modes
    rng = random.Random(20261206)
    for i in range(500):
        mode = rng.randint(0, 4)
        a1 = mod.Account(rng.randint(0, 5000), rng.randint(0, 20), rng.random() < 0.08)
        a2 = mod.Account(rng.randint(0, 5000), rng.randint(0, 20), rng.random() < 0.08)
        a3 = mod.Account(rng.randint(0, 5000), rng.randint(0, 20), rng.random() < 0.08)
        if mode == 0:
            src, dst, vault = a1, a2, a3
        elif mode == 1:
            src, dst, vault = a1, a1, a3
        elif mode == 2:
            src, dst, vault = a1, a2, a2
        elif mode == 3:
            src, dst, vault = a1, a2, a1
        else:
            src, dst, vault = a1, a1, a1

        amount = rng.randint(-50, 6000)
        fee_bps = rng.randint(-100, 10200)
        verify_case(mod, src, dst, vault, amount, fee_bps, f"rand_{i}_mode_{mode}")


if __name__ == "__main__":
    main()
