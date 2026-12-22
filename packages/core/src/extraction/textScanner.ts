import ts from "typescript";

/** Restricted, value-semantic scanner IR. Slots are numbered, never raw source identifiers. */
type Kind = "text" | "flag" | "row" | "rows";
export type ScanExpr =
  | { op: "slot"; id: number }
  | { op: "literal"; value: string | boolean }
  | { op: "empty" }
  | { op: "nonempty"; arg: ScanExpr }
  | { op: "==" | "!=" | "&&" | "||" | "++"; left: ScanExpr; right: ScanExpr };
export type ScanStmt =
  | { op: "init"; id: number; kind: Kind; value: ScanExpr }
  | { op: "set" | "push"; id: number; value: ScanExpr }
  | { op: "if"; cond: ScanExpr; yes: ScanStmt[]; no: ScanStmt[] }
  | { op: "each"; id: number; input: ScanExpr; body: ScanStmt[] }
  | { op: "continue" }
  | { op: "throw"; message: string }
  | { op: "return"; value: ScanExpr };
export type TextScanner =
  | { kind: "unsupported"; diagnostic: string }
  | { kind: "scanner"; fileRead: boolean; statements: ScanStmt[] };

export const READ_ASSUMPTION = "readFileSync(path, utf8) succeeded and returned fileText";
type Binding = { id: number; kind: Kind; mutable: boolean };
const K = ts.SyntaxKind;

export function extractTextScanner(sf: ts.SourceFile, fn: ts.FunctionLikeDeclaration): TextScanner | undefined {
  if (!fn.body) return;
  const readers = new Set(["readFileSync"]);
  const imports = new Set<string>();
  for (const stmt of sf.statements) {
    if (!ts.isImportDeclaration(stmt) || !ts.isStringLiteral(stmt.moduleSpecifier) ||
        !["fs", "node:fs"].includes(stmt.moduleSpecifier.text)) continue;
    const bindings = stmt.importClause?.namedBindings;
    if (bindings && ts.isNamedImports(bindings) && !stmt.importClause?.isTypeOnly) {
      for (const el of bindings.elements) {
        if (!el.isTypeOnly && (el.propertyName ?? el.name).text === "readFileSync") {
          readers.add(el.name.text);
          imports.add(el.name.text);
        }
      }
    }
  }
  // Route the entire supported return shape through this checker, even if a
  // mutation deletes the loop or replaces the file read with an unknown API.
  const table = fn.type?.getText(sf).replace(/\s/g, "") === "string[][]";
  let relevant = table;
  function detect(n: ts.Node) {
    if (ts.isCallExpression(n)) {
      const callee = n.expression;
      if ((ts.isIdentifier(callee) && readers.has(callee.text)) ||
          (ts.isPropertyAccessExpression(callee) &&
            ["readFileSync", "push", "charCodeAt", "split"].includes(callee.name.text))) relevant = true;
    }
    if (ts.isForOfStatement(n) && fn.parameters.some(p => p.type?.kind === K.StringKeyword)) relevant = true;
    ts.forEachChild(n, detect);
  }
  detect(fn.body);
  if (!relevant) return;
  function fail(n: ts.Node, reason: string): never {
    const pos = sf.getLineAndCharacterOfPosition(n.getStart(sf));
    throw new Error(`Unsupported text scanner at ${pos.line + 1}:${pos.character + 1}: ${reason}`);
  }
  const vars = new Map<string, Binding>();
  let next = 0;
  let fileRead = false;
  let loops = 0;
  const bind = (n: ts.BindingName, kind: Kind, mutable = false): number => {
    if (!ts.isIdentifier(n) || vars.has(n.text) || readers.has(n.text) || n.text === "Error") fail(n, "invalid or shadowed binding");
    const id = next++;
    vars.set(n.text, { id, kind, mutable });
    return id;
  };
  function lookup(n: ts.Node, write = false): Binding {
    const b = ts.isIdentifier(n) && vars.get(n.text);
    if (!b || (write && !b.mutable)) fail(n, "unknown or immutable variable");
    return b;
  }
  function literal(n: ts.StringLiteral): string {
    if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\ud800-\udfff]/u.test(n.text)) fail(n, "unsupported control or surrogate");
    return n.text;
  }
  function expr(n: ts.Expression, want: Kind): ScanExpr {
    if (ts.isParenthesizedExpression(n)) return expr(n.expression, want);
    if (ts.isIdentifier(n)) {
      const b = lookup(n);
      if (b.kind !== want) fail(n, "type mismatch");
      return { op: "slot", id: b.id };
    }
    if (want === "text" && ts.isStringLiteral(n)) return { op: "literal", value: literal(n) };
    if (want === "flag") {
      if (n.kind === K.TrueKeyword || n.kind === K.FalseKeyword) return { op: "literal", value: n.kind === K.TrueKeyword };
      if (ts.isBinaryExpression(n)) {
        const { left, right, operatorToken: token } = n;
        if (token.kind === K.GreaterThanToken && ts.isPropertyAccessExpression(left) &&
            left.name.text === "length" && ts.isNumericLiteral(right) && right.text === "0") {
          return { op: "nonempty", arg: expr(left.expression, "row") };
        }
        if (token.kind === K.EqualsEqualsEqualsToken || token.kind === K.ExclamationEqualsEqualsToken) {
          return { op: token.kind === K.EqualsEqualsEqualsToken ? "==" : "!=",
            left: expr(left, "text"), right: expr(right, "text") };
        }
        if (token.kind === K.AmpersandAmpersandToken || token.kind === K.BarBarToken) {
          return { op: token.kind === K.AmpersandAmpersandToken ? "&&" : "||",
            left: expr(left, "flag"), right: expr(right, "flag") };
        }
      }
    }
    if ((want === "row" || want === "rows") && ts.isArrayLiteralExpression(n) && !n.elements.length) return { op: "empty" };
    return fail(n, "expected " + want + " expression");
  }
  function block(n: ts.Statement, inLoop: boolean): ScanStmt[] {
    const stmts = ts.isBlock(n) ? Array.from(n.statements) : [n];
    if (!stmts.length) fail(n, "empty branch");
    return stmts.map(s => statement(s, inLoop));
  }
  function statement(s: ts.Statement, inLoop: boolean): ScanStmt {
    if (ts.isIfStatement(s)) return { op: "if", cond: expr(s.expression, "flag"),
      yes: block(s.thenStatement, inLoop), no: s.elseStatement ? block(s.elseStatement, inLoop) : [] };
    if (ts.isContinueStatement(s) && inLoop && !s.label) return { op: "continue" };
    if (ts.isThrowStatement(s) && ts.isNewExpression(s.expression) &&
        s.expression.expression.getText(sf) === "Error" && s.expression.arguments?.length === 1) {
      const msg = s.expression.arguments[0]!;
      if (ts.isStringLiteral(msg)) return { op: "throw", message: literal(msg) };
    }
    if (ts.isExpressionStatement(s)) {
      const e = s.expression;
      if (ts.isBinaryExpression(e)) {
        const { id, kind } = lookup(e.left, true);
        if (e.operatorToken.kind === K.PlusEqualsToken && kind === "text") {
          return { op: "set", id, value: { op: "++", left: { op: "slot", id }, right: expr(e.right, kind) } };
        }
        if (e.operatorToken.kind === K.EqualsToken) {
          const value = expr(e.right, kind);
          if ((kind === "rows" || kind === "row") && value.op !== "empty") fail(e, "array alias");
          return { op: "set", id, value };
        }
      }
      if (ts.isCallExpression(e) && ts.isPropertyAccessExpression(e.expression) &&
          e.expression.name.text === "push" && e.arguments.length === 1) {
        const { id, kind } = lookup(e.expression.expression, true);
        const arg = e.arguments[0]!;
        if (kind === "row") return { op: "push", id, value: expr(arg, "text") };
        if (kind === "rows" && ts.isArrayLiteralExpression(arg) && arg.elements.length === 1 &&
            ts.isSpreadElement(arg.elements[0]!)) {
          return { op: "push", id, value: expr(arg.elements[0]!.expression, "row") };
        }
        fail(e, "use rows.push([...row]) to copy a row");
      }
    }
    return fail(s, K[s.kind]);
  }

  try {
    const param = fn.parameters[0];
    if (!ts.isFunctionDeclaration(fn) || !ts.isBlock(fn.body) || fn.asteriskToken ||
        fn.modifiers?.some(m => m.kind === K.AsyncKeyword) || fn.parameters.length !== 1 ||
        !param || param.type?.kind !== K.StringKeyword || !ts.isIdentifier(param.name) ||
        param.initializer || param.dotDotDotToken || param.questionToken ||
        !table) {
      fail(fn, "expected a synchronous (string) => string[][] function");
    }
    if ((sf as ts.SourceFile & { parseDiagnostics?: readonly ts.Diagnostic[] }).parseDiagnostics?.length) {
      fail(fn, "syntax errors");
    }
    if (!/^[a-zA-Z][a-zA-Z0-9_]*$/.test(param.name.text) ||
        ["s0", "o", "fileText"].includes(param.name.text)) fail(param, "invalid or reserved parameter name");
    bind(param.name, "text");
    const statements: ScanStmt[] = [];
    const body = fn.body.statements;
    for (const s of body) {
      if (ts.isVariableStatement(s)) {
        const list = s.declarationList;
        if ((list.flags & ts.NodeFlags.Using) || !(list.flags & (ts.NodeFlags.Const | ts.NodeFlags.Let))) fail(s, "use let or const");
        for (const decl of list.declarations) {
          const init = decl.initializer;
          if (!init) fail(decl, "missing initializer");
          if (ts.isCallExpression(init)) {
            const [path, encoding] = init.arguments;
            if (next !== 1 || !ts.isIdentifier(init.expression) || !imports.has(init.expression.text) ||
                init.questionDotToken || init.arguments.length !== 2 || !path || path.getText(sf) !== param.name.text ||
                !encoding || !ts.isStringLiteral(encoding) || encoding.text !== "utf8") {
              fail(init, "expected first binding to readFileSync(path, 'utf8') imported from node:fs");
            }
            fileRead = true;
            bind(decl.name, "text");
            continue;
          }
          const type = decl.type?.getText(sf).replace(/\s/g, "");
          const kind = type === "string[][]" ? "rows" : type === "string[]" ? "row" :
            ts.isStringLiteral(init) ? "text" : "flag";
          const value = expr(init, kind);
          if (value.op === "slot") fail(init, "alias initializer");
          statements.push({ op: "init", id: bind(decl.name, kind, !!(list.flags & ts.NodeFlags.Let)), kind, value });
        }
      } else if (ts.isForOfStatement(s)) {
        const decl = s.initializer;
        if (++loops > 1 || s.awaitModifier || !ts.isVariableDeclarationList(decl) ||
            !(decl.flags & ts.NodeFlags.Const) || decl.declarations.length !== 1) fail(s, "expected one for (const ch of text)");
        const input = expr(s.expression, "text");
        const name = decl.declarations[0]!.name;
        const id = bind(name, "text");
        statements.push({ op: "each", id, input, body: block(s.statement, true) });
        vars.delete(name.getText(sf));
      } else if (ts.isReturnStatement(s) && s === body.at(-1) && s.expression) {
        statements.push({ op: "return", value: expr(s.expression, "rows") });
      } else statements.push(statement(s, false));
    }
    if (!loops || statements.at(-1)?.op !== "return") fail(fn, "expected a for-of scanner with final return");
    return { kind: "scanner", fileRead, statements };
  } catch (error) {
    return { kind: "unsupported", diagnostic: error instanceof Error ? error.message : String(error) };
  }
}
