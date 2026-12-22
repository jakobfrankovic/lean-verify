import { readFileSync } from "node:fs";

// Strict comma-separated records. CR, LF and CRLF terminate unquoted records.
// The verification model starts at a successful UTF-8 read.
export function readCsv(path: string): string[][] {
  const text = readFileSync(path, "utf8");
  let rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let quoted = false;
  let closed = false;
  let skipLF = false;
  for (const ch of text) {
    if (skipLF && ch === "\n") {
      skipLF = false;
      continue;
    }
    skipLF = false;
    if (quoted) {
      if (ch === '"') {
        quoted = false;
        closed = true;
      } else {
        field += ch;
      }
    } else if (ch === '"') {
      if (closed) {
        field += '"';
        closed = false;
      } else if (field !== "") {
        throw new Error("unexpected quote");
      }
      quoted = true;
    } else if (ch === "," || ch === "\r" || ch === "\n") {
      row.push(field);
      field = "";
      closed = false;
      if (ch !== ",") {
        rows.push([...row]);
        row = [];
        skipLF = ch === "\r";
      }
    } else if (closed) {
      throw new Error("unexpected data");
    } else {
      field += ch;
    }
  }
  if (quoted) throw new Error("unclosed quote");
  if (row.length > 0 || field !== "" || closed) {
    row.push(field);
    rows.push([...row]);
  }
  return rows;
}
