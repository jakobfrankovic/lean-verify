"""Compare the actual reader and generated Lean scanner with Python's csv module."""
import csv
import io
import json
from pathlib import Path
import random
import subprocess
from tempfile import TemporaryDirectory

HERE = Path(__file__).resolve().parent
CLI = HERE.parents[1] / "packages/agent-cli/dist/cliMain.js"


def cases():
    yield from [
        "zone,mw\nSI,42\n", 'zone,mw\n"SI, West",42\n', '"line\nbreak",42\n',
        'a,"b""c"\r\n', ",a,,\n", "a,b\r\nc,d", "", '"",1', '"unclosed,42',
        '"bad"junk,4', '"a\r\nb",2', "Ž,€\r\n",
    ]
    rng = random.Random(822)
    for _ in range(500):
        buf = io.StringIO(newline="")
        writer = csv.writer(buf)
        for _ in range(rng.randint(1, 6)):
            writer.writerow([
                "".join(rng.choices('ab, "\r\nŽ42', k=rng.randrange(14)))
                for _ in range(rng.randint(1, 5))
            ])
        yield buf.getvalue()


def reference(text):
    try:
        return list(csv.reader(io.StringIO(text, newline=""), strict=True))
    except csv.Error:
        return None


NODE = """
import {readCsv} from './reader.ts';
import {readFileSync, writeFileSync} from 'node:fs';
const result = JSON.parse(readFileSync('input.json', 'utf8')).map(text => {
  writeFileSync('input.csv', text);
  try { return readCsv('input.csv'); } catch (e) {
    if (e.code) throw e;
    return null;
  }
});
writeFileSync('ts.json', JSON.stringify(result));
"""

LEAN = """
open Lean
def main : IO Unit := do
  let data ← IO.FS.readFile "input.json"
  let .ok inputs := Json.parse data >>= (fromJson? (α := List String))
    | throw (IO.userError "bad fixture")
  let mut outputs := #[]
  for text in inputs do
    match Anchor.scan_readCsv "input.csv" text with
    | .ret rows => outputs := outputs.push (toJson rows)
    | .exn _ => outputs := outputs.push Json.null
    | _ => throw (IO.userError "missing outcome")
  IO.FS.writeFile "lean.json" (Json.arr outputs).compress
"""


def main():
    inputs = list(cases())
    expected = [reference(text) for text in inputs]
    with TemporaryDirectory() as tmp:
        root = Path(tmp)
        (root / "input.json").write_text(json.dumps(inputs, ensure_ascii=False), encoding="utf8")
        (root / "reader.ts").write_bytes((HERE / "reader.ts").read_bytes())
        (root / "package.json").write_text('{"type":"module"}')
        subprocess.run(["node", "--input-type=module", "-e", NODE], cwd=root, check=True)
        anchor = json.loads(subprocess.check_output(
            ["node", CLI, "anchor", "reader.ts", "--symbol", "readCsv", "--json"], cwd=root
        ))
        (root / "CheckCsv.lean").write_text(
            "import Lean\n" + anchor["anchorSource"] + LEAN, encoding="utf8"
        )
        subprocess.run(["lean", "--run", "CheckCsv.lean"], cwd=root, check=True)
        for engine in ("ts", "lean"):
            actual = json.loads((root / (engine + ".json")).read_text(encoding="utf8"))
            for i, (got, want) in enumerate(zip(actual, expected, strict=True)):
                if got != want:
                    raise AssertionError((engine, i, inputs[i], got, want))
            print(f"{engine} matched Python on {len(inputs)} cases")


if __name__ == "__main__":
    main()
