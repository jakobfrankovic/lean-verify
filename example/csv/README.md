# Verify a TypeScript CSV reader

The example reads UTF-8 files, including quoted commas, embedded newlines, doubled quotes, empty fields and CR/LF/CRLF records. Its dialect treats an empty file as zero records, a blank line as a record with one empty field and stray quotes as errors. It keeps the header and accepts variable row widths.

## Replay the proof without an AI provider

From the repository root, install dependencies and build core and the CLI. The example was tested with Lean 4.22.0 on PATH.

```bash
pnpm install
pnpm --filter @lean-verify/core build
pnpm --filter @lean-verify/agent-cli build
cli=packages/agent-cli/dist/cliMain.js
id=$(node "$cli" anchor example/csv/reader.ts --symbol readCsv \
  --formal-spec-post "$(cat example/csv/contract.lean.txt)")
node "$cli" check --anchor-id "$id" --proof-file example/csv/Proof.lean --json
```

Expect `kernel.typechecked = true`, status `SoundnessLimited` and exit code 2. The model assumes a successful read and quantifies over the decoded string `fileText`. It never opens the path during proof checking. It makes no claim about permissions, missing files, decoding failures, or which bytes a filesystem provides. Cached checks preserve this limitation.

The independent postcondition fixes three concrete outcomes for any path and initial state.

| Input as a JSON string | Expected result |
| --- | --- |
| `"\"SI, West\",42\r\n"` | One row with fields `SI, West` and `42` |
| `"\"a\"\"b\nq\",\n"` | An escaped quote, embedded newline and trailing empty field |
| `"\"oops"` | An unclosed-quote error |

Lean checks these cases by reducing the scanner generated from TypeScript. This is a finite contract. The default contract alone expresses consistency with the extracted model. An independent postcondition is necessary to test a specific CSV requirement. Natural-language translation is still limited to integer functions.

## Run the regression checks

```bash
pnpm exec vitest run tests/kernel/csv.test.ts
python3 example/csv/differential.py
```

The test changes the scanner to split commas inside quotes and requires the original proof to fail. The differential check needs Python 3.10+, Node 24, Lean and the built CLI. It compares the TypeScript reader on real files and the generated Lean scanner on their decoded contents with Python's strict CSV reader on 12 fixed and 500 seeded inputs. This is a runtime comparison, separate from the kernel proof.

## Supported subset

The scanner extractor accepts a synchronous TypeScript function with one string parameter and a declared `string[][]` return. A pure scanner can take text directly. A file reader starts with a named import of `readFileSync` from `node:fs` or `fs` and a UTF-8 read as the first binding.

Use one `for (const ch of text)` loop, string and boolean locals, string equality, boolean conditions, string concatenation, empty typed arrays, field pushes, row copies via `rows.push([...row])`, and a final return. The generated Lean model uses immutable lists and loops over Unicode scalar values. It assumes well-formed Unicode and ordinary JavaScript built-ins. Indexed loops, shared mutable row references, arbitrary calls and unsupported scanner syntax stop extraction before proof synthesis. This subset does not cover arbitrary TypeScript or Python readers.
