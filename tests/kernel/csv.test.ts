import { describe, expect, it } from "vitest";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  DiskAnchorStore, InMemoryProofCache, RealLeanKernelVerifier, RealMfoLeanAnchor,
  extractMfoFromSource, resolveLeanBinary, verifyUnit, type AgentToolDeps,
} from "@lean-verify/core";
import { readCsv } from "../../example/csv/reader.js";

const dir = resolve(__dirname, "../../example/csv");
const source = readFileSync(join(dir, "reader.ts"), "utf8");
const proof = readFileSync(join(dir, "Proof.lean"), "utf8");
const post = readFileSync(join(dir, "contract.lean.txt"), "utf8").trim();
const extract = (sourceText: string) => extractMfoFromSource({
  filePath: "reader.ts", languageId: "typescript", symbol: "readCsv", sourceText,
});

describe("CSV reader", () => {
  it("reads actual files, handles quoted fields and rejects invalid records", () => {
    const tmp = mkdtempSync(join(tmpdir(), "lv-csv-"));
    try {
      const file = join(tmp, "input.csv");
      const read = (text: string) => { writeFileSync(file, text); return readCsv(file); };
      expect(read("")).toEqual([]);
      expect(read('zone,mw\r\n"SI, West",42\r\nŽ,')).toEqual([["zone","mw"],["SI, West","42"],["Ž",""]]);
      expect(read('"a""b\nq",\n')).toEqual([['a"b\nq', ""]]);
      expect(read('""')).toEqual([[""]]);
      expect(read('💡,x\ry,z')).toEqual([["💡","x"],["y","z"]]);
      expect(() => read('"oops')).toThrow("unclosed quote");
      expect(() => read('"a"b')).toThrow("unexpected data");
      expect(() => read('a"')).toThrow("unexpected quote");
    } finally { rmSync(tmp, { recursive: true, force: true }); }
  });

  it.each([
    source.replace("rows.push([...row])", "rows.push(row)"),
    source.replace('"utf8"', '"hex"'),
    source.replace("for (const ch of text)", "for (let i=0; i<text.length; i++)"),
    source.replace("field += ch", "field = ch.trim()"),
    source.replace('from "node:fs"', 'from "./unknown"'),
  ])("blocks unsupported scanner variant %# before Lean emission", async text => {
    const mfo = await extract(text);
    expect(mfo.soundness.grade).toBe("Unsupported");
    expect(mfo.textScanner?.kind).toBe("unsupported");
    expect(() => new RealMfoLeanAnchor().emit({ mfo, calleeSummaries: new Map() }, []))
      .toThrow(/Unsupported text scanner at/);
  });

  it("isolates file assumptions from pure text scans", async () => {
    const mfo = await extract(source);
    expect(mfo.soundness.grade).toBe("PartialAssumed");
    expect(mfo.soundness.explicitAssumptions[0]).toContain("fileText");
    const pure = await extract(source.replace("path: string", "text: string")
      .replace('const text = readFileSync(path, "utf8");', ""));
    expect(pure.soundness.grade).toBe("Exact");
    expect(pure.textScanner?.kind).toBe("scanner");
  });

  it.skipIf(!resolveLeanBinary())("checks real CSV contracts and rejects a quoted-comma mutation", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "lv-csv-proof-"));
    try {
      const file = join(tmp, "reader.ts");
      const deps: AgentToolDeps = {
        anchor: new RealMfoLeanAnchor(), kernel: new RealLeanKernelVerifier(),
        anchorStore: new DiskAnchorStore(tmp), proofCache: new InMemoryProofCache(),
        llm: { config: { provider: "llm", timeoutMs: 1000 },
          async invoke() { return { rawStdout: proof, leanModuleSource: proof }; } },
      };
      const run = () => verifyUnit({ file, symbol: "readCsv", maxRepairRounds: 1,
        verificationMode: "current", formalSpec: { post } }, deps);
      writeFileSync(file, source);
      const result = await run();
      expect(result.status, JSON.stringify(result.kernel.diagnostics)).toBe("SoundnessLimited");
      expect(result.provedDescription).toContain("fileText");
      const cached = await run();
      expect(cached.cacheHit).toBe(true);
      expect(cached.status).toBe("SoundnessLimited");
      writeFileSync(file, source.replace("if (quoted) {", 'if (quoted && ch !== ",") {'));
      const broken = await run();
      expect(broken.cacheHit).toBe(false);
      expect(broken.status).toBe("IncompleteOrRefuted");
      expect(broken.kernel.diagnostics.some(d => d.file.endsWith("Proof.lean") && d.severity === "error")).toBe(true);
    } finally { rmSync(tmp, { recursive: true, force: true }); }
  }, 90000);
});
