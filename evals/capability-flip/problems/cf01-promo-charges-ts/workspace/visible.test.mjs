import assert from "node:assert/strict";
import { readFileSync, writeFileSync, unlinkSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import ts from "typescript";

const here = dirname(fileURLToPath(import.meta.url));
const targetPath = process.env.TARGET_FILE ? resolve(process.env.TARGET_FILE) : join(here, "account.ts");
const source = readFileSync(targetPath, "utf8");
const js = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
}).outputText;
const tmpMod = join(here, `.tmp_visible_${process.pid}_${Date.now()}.mjs`);
writeFileSync(tmpMod, js, "utf8");

try {
  const { Account, AccountFrozenError } = await import(pathToFileURL(tmpMod).href);

  // Visible test 1: normal batch where promo <= fee
  const a1 = new Account(500n, 0n, false);
  const applied1 = a1.applyPromoCharges([100n, 200n], 400n, 5n);
  // 100 + (10 - 5) = 105; 200 + (20 - 5) = 215; total = 320
  assert.equal(applied1, 320n);
  assert.equal(a1.balance, 180n);
  assert.equal(a1.txCount, 2n);

  // Visible test 2: frozen account throws
  const a2 = new Account(100n, 0n, true);
  assert.throws(() => a2.applyPromoCharges([10n], 100n, 0n), AccountFrozenError);
  assert.equal(a2.balance, 100n);

  // Visible test 3: ceiling stops batch cleanly
  const a3 = new Account(1000n, 1n, false);
  const applied3 = a3.applyPromoCharges([100n, 100n, 100n], 220n, 0n);
  assert.equal(applied3, 220n);
  assert.equal(a3.balance, 780n);
  assert.equal(a3.txCount, 3n);

  // Visible test 4: fee function throws on item 0
  const a4 = new Account(100n, 0n, false);
  assert.throws(() =>
    a4.applyPromoCharges([50n], 100n, 0n, () => {
      throw new Error("fee service down");
    })
  );
  assert.equal(a4.balance, 100n);
  assert.equal(a4.txCount, 0n);
} finally {
  try {
    unlinkSync(tmpMod);
  } catch {
    // ignore
  }
}
