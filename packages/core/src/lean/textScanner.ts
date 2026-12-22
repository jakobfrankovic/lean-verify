import type { ScanExpr, ScanStmt } from "../extraction/textScanner.js";

const types = { text: "String", flag: "Bool", row: "List String", rows: "List (List String)" };
function expr(e: ScanExpr): string {
  switch (e.op) {
    case "literal": return JSON.stringify(e.value);
    case "slot": return "v" + e.id;
    case "empty": return "[]";
    case "nonempty": return `(!${expr(e.arg)}.isEmpty)`;
    default: return `(${expr(e.left)} ${e.op} ${expr(e.right)})`;
  }
}

/** Lean do-notation threads the local variables through the finite character loop. */
export function emitScanner(stmts: readonly ScanStmt[], indent = "  "): string {
  const block = (body: ScanStmt[]) => emitScanner(body, indent + "  ");
  return stmts.map(s => {
    switch (s.op) {
      case "init": return `let mut v${s.id} : ${types[s.kind]} := ${expr(s.value)}`;
      case "set": return `v${s.id} := ${expr(s.value)}`;
      case "push": return `v${s.id} := v${s.id} ++ [${expr(s.value)}]`;
      case "continue": return "continue";
      case "throw": return `return .exn (.generic ${JSON.stringify(s.message)})`;
      case "return": return `return .ret ${expr(s.value)}`;
      case "each": return `for c in ${expr(s.input)}.toList do\n${indent}  let v${s.id} := String.singleton c\n${block(s.body)}`;
      case "if": return `if ${expr(s.cond)} then\n${block(s.yes)}` +
        (s.no.length ? `\n${indent}else\n${block(s.no)}` : "");
    }
  }).map(line => indent + line).join("\n");
}
