import assert from "node:assert/strict";
import { readFileSync, writeFileSync, unlinkSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import ts from "typescript";

const here = dirname(fileURLToPath(import.meta.url));
const targetPath = process.env.TARGET_FILE
  ? resolve(process.env.TARGET_FILE)
  : join(here, "intervalIndex.ts");
const source = readFileSync(targetPath, "utf8");
const js = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
}).outputText;
const tmpMod = join(here, `.tmp_visible_${process.pid}_${Date.now()}.mjs`);
writeFileSync(tmpMod, js, "utf8");

try {
  const { lowerBoundInterval } = await import(pathToFileURL(tmpMod).href);

  // Visible test 1: unique sorted array, target present
  assert.equal(lowerBoundInterval([10n, 20n, 30n, 40n, 50n], 30n, 0, 5), 2);

  // Visible test 2: target between elements
  assert.equal(lowerBoundInterval([10n, 20n, 30n, 40n, 50n], 25n, 0, 5), 2);

  // Visible test 3: target smaller / larger than all
  assert.equal(lowerBoundInterval([10n, 20n, 30n], 5n, 0, 3), 0);
  assert.equal(lowerBoundInterval([10n, 20n, 30n], 99n, 0, 3), 3);

  // Visible test 4: invalid bounds throw RangeError
  assert.throws(() => lowerBoundInterval([1n, 2n], 1n, 2, 1), RangeError);
} finally {
  try {
    unlinkSync(tmpMod);
  } catch {
    // ignore
  }
}
