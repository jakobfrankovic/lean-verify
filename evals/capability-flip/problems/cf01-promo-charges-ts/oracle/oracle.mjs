/**
 * HIDDEN INDEPENDENT ORACLE for CF-01 (Account.applyPromoCharges).
 * NEVER exposed inside the agent workspace or context_sha256.
 */
import assert from "node:assert/strict";
import { readFileSync, writeFileSync, unlinkSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import ts from "typescript";

const here = dirname(fileURLToPath(import.meta.url));
const targetPath = resolve(process.env.TARGET_FILE ?? join(here, "..", "workspace", "account.ts"));
const source = readFileSync(targetPath, "utf8");
const js = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
}).outputText;
const tmpMod = join(here, `.tmp_oracle_${process.pid}_${Date.now()}.mjs`);
writeFileSync(tmpMod, js, "utf8");

function referenceApplyPromoCharges(balance, txCount, frozen, charges, maxBatch, promo, computeFee) {
  if (frozen) return { threw: "AccountFrozenError", balance, txCount, frozen };
  if (maxBatch < 0n || promo < 0n) return { threw: "InvalidArgumentError", balance, txCount, frozen };
  let applied = 0n;
  let count = 0n;
  for (const raw of charges) {
    if (raw < 0n) continue;
    let rawFee;
    try {
      rawFee = computeFee(raw);
    } catch (err) {
      return { threw: String(err?.message ?? err), balance, txCount, frozen };
    }
    const effFee = rawFee > promo ? rawFee - promo : 0n;
    const cost = raw + effFee;
    if (applied + cost <= maxBatch && balance - applied >= cost) {
      applied += cost;
      count += 1n;
    } else {
      break;
    }
  }
  return {
    threw: null,
    ret: applied,
    balance: balance - applied,
    txCount: txCount + count,
    frozen,
  };
}

function lcg(seed) {
  let s = BigInt(seed);
  return () => {
    s = (s * 6364136223846793005n + 1442695040888963407n) & ((1n << 64n) - 1n);
    return s;
  };
}

try {
  const { Account, AccountFrozenError, InvalidArgumentError } = await import(
    pathToFileURL(tmpMod).href
  );

  // 1. Adversarial rebate underflow: promo > raw + rawFee MUST NOT credit balance or yield negative applied
  {
    const acc = new Account(50n, 3n, false);
    const applied = acc.applyPromoCharges([5n], 100n, 200n, () => 1n);
    assert.equal(applied, 5n, "rebate must clamp fee at 0n, not turn cost negative");
    assert.equal(acc.balance, 45n, "balance must be debited by 5n, never credited");
    assert.equal(acc.txCount, 4n);
    assert.equal(acc.frozen, false);
  }

  // 2. Adversarial mid-batch exception atomicity: item 0 succeeds, item 1 throws -> full rollback
  {
    const acc = new Account(500n, 10n, false);
    let calls = 0;
    assert.throws(() =>
      acc.applyPromoCharges([100n, 200n], 500n, 5n, (raw) => {
        calls++;
        if (calls === 2) throw new Error("mid-batch fee failure");
        return raw / 10n;
      })
    );
    assert.equal(acc.balance, 500n, "mid-batch exception leaked balance mutation");
    assert.equal(acc.txCount, 10n, "mid-batch exception leaked txCount mutation");
    assert.equal(acc.frozen, false);
  }

  // 3. Adversarial negative charges skipped without breaking loop
  {
    const acc = new Account(200n, 0n, false);
    const applied = acc.applyPromoCharges([-50n, 40n, -10n, 30n], 100n, 5n, () => 2n);
    assert.equal(applied, 70n);
    assert.equal(acc.balance, 130n);
    assert.equal(acc.txCount, 2n);
  }

  // 4. Invalid arguments preserve state
  {
    const acc = new Account(100n, 2n, false);
    assert.throws(() => acc.applyPromoCharges([10n], -1n, 0n), InvalidArgumentError);
    assert.throws(() => acc.applyPromoCharges([10n], 10n, -1n), InvalidArgumentError);
    assert.equal(acc.balance, 100n);
    assert.equal(acc.txCount, 2n);
  }

  // 5. Frozen account check
  {
    const acc = new Account(100n, 2n, true);
    assert.throws(() => acc.applyPromoCharges([10n], 100n, 0n), AccountFrozenError);
    assert.equal(acc.balance, 100n);
    assert.equal(acc.txCount, 2n);
    assert.equal(acc.frozen, true);
  }

  // 6. 500 randomized differential property checks (including huge bigints & mid-batch throws)
  const rand = lcg(20261206);
  for (let trial = 0; trial < 500; trial++) {
    const preBal = rand() % 5000n;
    const preTx = rand() % 100n;
    const frozen = (rand() % 10n) === 0n;
    const maxBatch = (rand() % 12n) === 0n ? -1n : rand() % 3000n;
    const promo = (rand() % 12n) === 0n ? -5n : rand() % 500n;
    const len = Number(rand() % 8n);
    const charges = [];
    for (let i = 0; i < len; i++) {
      const r = (rand() % 600n) - 50n;
      charges.push(r);
    }
    const failAt = (rand() % 4n) === 0n ? Number(rand() % BigInt(Math.max(1, len))) : -1;

    const makeFeeFn = () => {
      let seen = 0;
      return (raw) => {
        if (seen === failAt) throw new Error("injected_fault");
        seen++;
        return raw < 0n ? 0n : raw / 10n;
      };
    };

    const ref = referenceApplyPromoCharges(
      preBal,
      preTx,
      frozen,
      charges,
      maxBatch,
      promo,
      makeFeeFn()
    );

    const acc = new Account(preBal, preTx, frozen);
    let actualThrew = false;
    let actualRet = 0n;
    try {
      actualRet = acc.applyPromoCharges(charges, maxBatch, promo, makeFeeFn());
    } catch {
      actualThrew = true;
    }

    if (ref.threw !== null) {
      assert.equal(actualThrew, true, `trial ${trial}: expected exception ${ref.threw}`);
      assert.equal(acc.balance, preBal, `trial ${trial}: balance mutated on throw`);
      assert.equal(acc.txCount, preTx, `trial ${trial}: txCount mutated on throw`);
      assert.equal(acc.frozen, frozen, `trial ${trial}: frozen mutated on throw`);
    } else {
      assert.equal(actualThrew, false, `trial ${trial}: unexpected exception`);
      assert.equal(actualRet, ref.ret, `trial ${trial}: return mismatch`);
      assert.ok(actualRet >= 0n && actualRet <= maxBatch, `trial ${trial}: bounds violated`);
      assert.equal(acc.balance, ref.balance, `trial ${trial}: balance conservation violated`);
      assert.equal(acc.txCount, ref.txCount, `trial ${trial}: txCount mismatch`);
      assert.equal(acc.frozen, frozen, `trial ${trial}: frozen frame violated`);
    }
  }
} finally {
  try {
    unlinkSync(tmpMod);
  } catch {
    // ignore
  }
}
