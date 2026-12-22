/**
 * Clean, zero-dependency Python indentation-aware AST → CoreIR extractor.
 * Zero vscode imports; requires no external Python process.
 */

import { pathToFileURL } from "node:url";
import { resolve } from "node:path";
import type {
  CoreBinOp,
  CoreCallableUnit,
  CoreExpr,
  CoreFieldDecl,
  CoreParam,
  CoreStmt,
} from "./coreIr.js";
import {
  asNodeId,
  asSymbolId,
  type MathSort,
  type SourceSpan,
} from "./mathIr.js";

export interface PyExtractRequest {
  readonly filePath: string;
  readonly sourceText: string;
  readonly symbol?: string;
  readonly line?: number;
}

interface PyLine {
  readonly lineNo: number; // 1-indexed
  readonly indent: number;
  readonly text: string;
  readonly raw: string;
}

interface PyCallableBlock {
  readonly qualifiedName: string;
  readonly shortName: string;
  readonly className?: string;
  readonly classFields: readonly CoreFieldDecl[];
  readonly headerLine: PyLine;
  readonly endLineNo: number;
  readonly paramsText: string;
  readonly returnTypeText?: string;
  readonly bodyLines: readonly PyLine[];
}

function toFileUri(filePath: string): string {
  if (filePath.startsWith("file://")) return filePath;
  try {
    return pathToFileURL(resolve(filePath)).href;
  } catch {
    return `file:///${filePath.replace(/\\/g, "/")}`;
  }
}

function stripInlineComment(line: string): string {
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!;
    if (ch === "\\" && (inSingle || inDouble)) {
      i++;
      continue;
    }
    if (ch === "'" && !inDouble) inSingle = !inSingle;
    else if (ch === '"' && !inSingle) inDouble = !inDouble;
    else if (ch === "#" && !inSingle && !inDouble) return line.slice(0, i);
  }
  return line;
}

function parenDelta(text: string): number {
  let delta = 0;
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (ch === "\\" && (inSingle || inDouble)) {
      i++;
      continue;
    }
    if (ch === "'" && !inDouble) inSingle = !inSingle;
    else if (ch === '"' && !inSingle) inDouble = !inDouble;
    else if (!inSingle && !inDouble) {
      if (ch === "(" || ch === "[" || ch === "{") delta++;
      else if (ch === ")" || ch === "]" || ch === "}") delta--;
    }
  }
  return delta;
}

function preprocessPythonLines(source: string): PyLine[] {
  const rawLines = source.split(/\r?\n/);
  const result: PyLine[] = [];
  let inTriple: string | null = null;
  let pending: { lineNo: number; indent: number; text: string; raw: string; depth: number } | null = null;

  for (let idx = 0; idx < rawLines.length; idx++) {
    const raw = rawLines[idx]!;
    const trimmed = raw.trim();

    if (inTriple) {
      if (trimmed.includes(inTriple)) inTriple = null;
      continue;
    }
    if (trimmed.startsWith('"""') || trimmed.startsWith("'''")) {
      const q = trimmed.slice(0, 3);
      const rest = trimmed.slice(3);
      if (!rest.includes(q)) {
        inTriple = q;
      }
      continue;
    }

    const noComment = stripInlineComment(raw);
    const text = noComment.trim();
    if (!text) continue;

    if (pending) {
      pending.text = `${pending.text} ${text}`;
      pending.raw = raw;
      pending.depth += parenDelta(text);
      if (pending.depth <= 0) {
        result.push({
          lineNo: pending.lineNo,
          indent: pending.indent,
          text: pending.text,
          raw: pending.raw,
        });
        pending = null;
      }
      continue;
    }

    const indent = noComment.length - noComment.trimStart().length;
    const depth = parenDelta(text);
    if (depth > 0) {
      pending = { lineNo: idx + 1, indent, text, raw, depth };
    } else {
      result.push({ lineNo: idx + 1, indent, text, raw });
    }
  }
  if (pending) {
    result.push({
      lineNo: pending.lineNo,
      indent: pending.indent,
      text: pending.text,
      raw: pending.raw,
    });
  }
  return result;
}

function mapPyType(typeText: string | undefined): MathSort {
  if (!typeText) return { kind: "Dyn" };
  const t = typeText.trim();
  if (t === "int") return { kind: "Int" };
  if (t === "bool") return { kind: "Bool" };
  if (t === "str") return { kind: "Str" };
  if (t === "float") return { kind: "Real" };
  if (t === "None") return { kind: "Unit" };
  const seqMatch = /^(?:Sequence|list|List|Iterable|tuple|Tuple)\[(.+)\]$/.exec(t);
  if (seqMatch) {
    return { kind: "Seq", elem: mapPyType(seqMatch[1]) };
  }
  const dictMatch = /^(?:dict|Dict|Mapping)\[([^,]+),\s*(.+)\]$/.exec(t);
  if (dictMatch) {
    return { kind: "Map", key: mapPyType(dictMatch[1]), value: mapPyType(dictMatch[2]) };
  }
  const optMatch = /^Optional\[(.+)\]$/.exec(t);
  if (optMatch) {
    const inner = mapPyType(optMatch[1]);
    return inner.kind === "Ref" ? { ...inner, nullable: true } : inner;
  }
  if (/^[A-Z][A-Za-z0-9_]*$/.test(t)) {
    return { kind: "Ref", targetType: asSymbolId(t), nullable: false };
  }
  return { kind: "Dyn", hint: t };
}

function splitTopLevel(text: string, sep: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let inSingle = false;
  let inDouble = false;
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (ch === "\\" && (inSingle || inDouble)) {
      i++;
      continue;
    }
    if (ch === "'" && !inDouble) inSingle = !inSingle;
    else if (ch === '"' && !inSingle) inDouble = !inDouble;
    else if (!inSingle && !inDouble) {
      if (ch === "(" || ch === "[" || ch === "{") depth++;
      else if (ch === ")" || ch === "]" || ch === "}") depth--;
      else if (depth === 0 && text.startsWith(sep, i)) {
        parts.push(text.slice(start, i).trim());
        start = i + sep.length;
        i += sep.length - 1;
      }
    }
  }
  const tail = text.slice(start).trim();
  if (tail || parts.length > 0) parts.push(tail);
  return parts.filter((p) => p.length > 0);
}

function collectPythonCallables(lines: readonly PyLine[]): {
  callables: PyCallableBlock[];
  allFields: Map<string, MathSort>;
  funcReturnSorts: Map<string, MathSort>;
} {
  const callables: PyCallableBlock[] = [];
  const allFields = new Map<string, MathSort>();
  const funcReturnSorts = new Map<string, MathSort>();

  let i = 0;
  while (i < lines.length) {
    const line = lines[i]!;
    const classMatch = /^class\s+([A-Za-z_][A-Za-z0-9_]*)\s*(?:\([^)]*\))?\s*:/.exec(line.text);
    if (classMatch) {
      const clsName = classMatch[1]!;
      const clsIndent = line.indent;
      const clsFields: CoreFieldDecl[] = [];
      let j = i + 1;
      const clsLines: PyLine[] = [];
      while (j < lines.length && lines[j]!.indent > clsIndent) {
        clsLines.push(lines[j]!);
        j++;
      }
      // First pass: class attribute annotations (e.g. balance: int)
      for (const cl of clsLines) {
        if (cl.indent === clsLines[0]?.indent) {
          const fieldMatch = /^([A-Za-z_][A-Za-z0-9_]*)\s*:\s*([^=]+)(?:=.*)?$/.exec(cl.text);
          if (fieldMatch && !cl.text.startsWith("def ")) {
            const sort = mapPyType(fieldMatch[2]);
            clsFields.push({ name: fieldMatch[1]!, sort });
            if (sort.kind !== "Dyn") allFields.set(fieldMatch[1]!, sort);
          }
        }
      }
      // Second pass: methods inside class
      let m = 0;
      while (m < clsLines.length) {
        const ml = clsLines[m]!;
        const defMatch = /^def\s+([A-Za-z_][A-Za-z0-9_]*)\s*\(([^)]*)\)\s*(?:->\s*([^:]+))?\s*:/.exec(
          ml.text
        );
        if (defMatch) {
          const mName = defMatch[1]!;
          const paramsText = defMatch[2]!;
          const retText = defMatch[3]?.trim();
          const mIndent = ml.indent;
          const bodyLines: PyLine[] = [];
          let k = m + 1;
          while (k < clsLines.length && clsLines[k]!.indent > mIndent) {
            bodyLines.push(clsLines[k]!);
            k++;
          }
          const endLineNo = bodyLines.length > 0 ? bodyLines[bodyLines.length - 1]!.lineNo : ml.lineNo;
          if (mName === "__init__") {
            // Also infer self.<field> = <literal> from __init__
            for (const bl of bodyLines) {
              const initAssign = /^self\.([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.+)$/.exec(bl.text);
              if (initAssign) {
                const fname = initAssign[1]!;
                const rhs = initAssign[2]!.trim();
                const inferred: MathSort =
                  rhs === "True" || rhs === "False"
                    ? { kind: "Bool" }
                    : /^-?\d+$/.test(rhs)
                      ? { kind: "Int" }
                      : { kind: "Dyn" };
                if (inferred.kind !== "Dyn" && !allFields.has(fname)) {
                  allFields.set(fname, inferred);
                  if (!clsFields.some((f) => f.name === fname)) {
                    clsFields.push({ name: fname, sort: inferred });
                  }
                }
              }
            }
          }
          callables.push({
            qualifiedName: `${clsName}.${mName}`,
            shortName: mName,
            className: clsName,
            classFields: clsFields,
            headerLine: ml,
            endLineNo,
            paramsText,
            returnTypeText: retText,
            bodyLines,
          });
          m = k;
        } else {
          m++;
        }
      }
      i = j;
      continue;
    }

    const defMatch = /^def\s+([A-Za-z_][A-Za-z0-9_]*)\s*\(([^)]*)\)\s*(?:->\s*([^:]+))?\s*:/.exec(
      line.text
    );
    if (defMatch) {
      const fName = defMatch[1]!;
      const paramsText = defMatch[2]!;
      const retText = defMatch[3]?.trim();
      const fIndent = line.indent;
      const bodyLines: PyLine[] = [];
      let k = i + 1;
      while (k < lines.length && lines[k]!.indent > fIndent) {
        bodyLines.push(lines[k]!);
        k++;
      }
      const endLineNo = bodyLines.length > 0 ? bodyLines[bodyLines.length - 1]!.lineNo : line.lineNo;
      if (retText) funcReturnSorts.set(fName, mapPyType(retText));
      callables.push({
        qualifiedName: fName,
        shortName: fName,
        classFields: [],
        headerLine: line,
        endLineNo,
        paramsText,
        returnTypeText: retText,
        bodyLines,
      });
      i = k;
      continue;
    }
    i++;
  }

  return { callables, allFields, funcReturnSorts };
}

class PyExprParser {
  constructor(
    private readonly varSorts: Map<string, MathSort>,
    private readonly fieldSorts: Map<string, MathSort>,
    private readonly funcReturnSorts: Map<string, MathSort>
  ) {}

  public parse(rawText: string): CoreExpr {
    const text = rawText.trim();
    if (!text) return { kind: "Lit", value: null, sort: { kind: "Unit" } };

    // Strip matching outer parentheses
    if (this.hasMatchingOuterParens(text)) {
      return this.parse(text.slice(1, -1));
    }

    // Ternary: `<then> if <cond> else <else>`
    const ternary = this.splitTernary(text);
    if (ternary) {
      const cond = this.parse(ternary.cond);
      const thenExpr = this.parse(ternary.thenPart);
      const elseExpr = this.parse(ternary.elsePart);
      return {
        kind: "Ite",
        cond,
        thenExpr,
        elseExpr,
        sort: thenExpr.sort.kind !== "Dyn" ? thenExpr.sort : elseExpr.sort,
      };
    }

    // Logical `or`
    const orParts = this.splitKeywordOp(text, "or");
    if (orParts.length > 1) {
      return orParts.slice(1).reduce<CoreExpr>(
        (acc, p) => ({
          kind: "Binary",
          op: "or",
          left: acc,
          right: this.parse(p),
          sort: { kind: "Bool" },
        }),
        this.parse(orParts[0]!)
      );
    }

    // Logical `and`
    const andParts = this.splitKeywordOp(text, "and");
    if (andParts.length > 1) {
      return andParts.slice(1).reduce<CoreExpr>(
        (acc, p) => ({
          kind: "Binary",
          op: "and",
          left: acc,
          right: this.parse(p),
          sort: { kind: "Bool" },
        }),
        this.parse(andParts[0]!)
      );
    }

    // Unary `not`
    if (/^not\b/.test(text)) {
      return {
        kind: "Unary",
        op: "not",
        arg: this.parse(text.slice(3)),
        sort: { kind: "Bool" },
      };
    }

    // Comparisons (including chained `a <= b <= c`, `is`, `is not`)
    const comps = this.splitComparisons(text);
    if (comps.ops.length > 0) {
      const operands = comps.operands.map((o) => this.parse(o));
      let acc: CoreExpr = {
        kind: "Binary",
        op: comps.ops[0]!,
        left: operands[0]!,
        right: operands[1]!,
        sort: { kind: "Bool" },
      };
      for (let i = 1; i < comps.ops.length; i++) {
        acc = {
          kind: "Binary",
          op: "and",
          left: acc,
          right: {
            kind: "Binary",
            op: comps.ops[i]!,
            left: operands[i]!,
            right: operands[i + 1]!,
            sort: { kind: "Bool" },
          },
          sort: { kind: "Bool" },
        };
      }
      return acc;
    }

    // Additive `+`, `-` (right-to-left scan for left-associativity)
    const addSplit = this.splitRightmostBinary(text, ["+", "-"]);
    if (addSplit) {
      return {
        kind: "Binary",
        op: addSplit.op === "+" ? "add" : "sub",
        left: this.parse(addSplit.left),
        right: this.parse(addSplit.right),
        sort: { kind: "Int" },
      };
    }

    // Multiplicative `*`, `//`, `/`, `%`
    const mulSplit = this.splitRightmostBinary(text, ["//", "*", "/", "%"]);
    if (mulSplit) {
      const op: CoreBinOp =
        mulSplit.op === "*"
          ? "mul"
          : mulSplit.op === "%"
            ? "mod"
            : "div";
      return {
        kind: "Binary",
        op,
        left: this.parse(mulSplit.left),
        right: this.parse(mulSplit.right),
        sort: { kind: "Int" },
      };
    }

    // Unary `-` or `+`
    if (text.startsWith("-")) {
      const inner = text.slice(1).trim();
      if (/^\d+$/.test(inner)) {
        return { kind: "Lit", value: -Number(inner), sort: { kind: "Int" } };
      }
      return { kind: "Unary", op: "neg", arg: this.parse(inner), sort: { kind: "Int" } };
    }
    if (text.startsWith("+")) {
      return this.parse(text.slice(1));
    }

    // Literals
    if (text === "True") return { kind: "Lit", value: true, sort: { kind: "Bool" } };
    if (text === "False") return { kind: "Lit", value: false, sort: { kind: "Bool" } };
    if (text === "None") return { kind: "Lit", value: null, sort: { kind: "Unit" } };
    if (/^\d+$/.test(text)) return { kind: "Lit", value: Number(text), sort: { kind: "Int" } };
    if (
      (text.startsWith('"') && text.endsWith('"')) ||
      (text.startsWith("'") && text.endsWith("'"))
    ) {
      return { kind: "Lit", value: text.slice(1, -1), sort: { kind: "Str" } };
    }

    // Function call `fn(args...)`
    const callMatch = /^([A-Za-z_][A-Za-z0-9_.]*)\((.*)\)$/.exec(text);
    if (callMatch && this.callEndsAtEnd(text, callMatch[1]!.length)) {
      const callee = callMatch[1]!;
      const argTexts = splitTopLevel(callMatch[2]!, ",");
      const args = argTexts.map((a) => this.parse(a));
      if (callee === "len" && args.length === 1) {
        return { kind: "Unary", op: "len", arg: args[0]!, sort: { kind: "Int" } };
      }
      if (callee === "max" && args.length === 2) {
        return {
          kind: "Ite",
          cond: { kind: "Binary", op: "ge", left: args[0]!, right: args[1]!, sort: { kind: "Bool" } },
          thenExpr: args[0]!,
          elseExpr: args[1]!,
          sort: { kind: "Int" },
        };
      }
      if (callee === "min" && args.length === 2) {
        return {
          kind: "Ite",
          cond: { kind: "Binary", op: "le", left: args[0]!, right: args[1]!, sort: { kind: "Bool" } },
          thenExpr: args[0]!,
          elseExpr: args[1]!,
          sort: { kind: "Int" },
        };
      }
      if (callee === "abs" && args.length === 1) {
        return {
          kind: "Ite",
          cond: {
            kind: "Binary",
            op: "lt",
            left: args[0]!,
            right: { kind: "Lit", value: 0, sort: { kind: "Int" } },
            sort: { kind: "Bool" },
          },
          thenExpr: { kind: "Unary", op: "neg", arg: args[0]!, sort: { kind: "Int" } },
          elseExpr: args[0]!,
          sort: { kind: "Int" },
        };
      }
      return {
        kind: "CallExpr",
        callee: asSymbolId(callee),
        args,
        sort: this.funcReturnSorts.get(callee) ?? { kind: "Int" },
      };
    }

    // Indexing `seq[idx]`
    const idxSplit = this.splitTrailingIndex(text);
    if (idxSplit) {
      const seq = this.parse(idxSplit.base);
      const index = this.parse(idxSplit.index);
      const elemSort: MathSort = seq.sort.kind === "Seq" ? seq.sort.elem : { kind: "Int" };
      return { kind: "SeqIndex", seq, index, sort: elemSort };
    }

    // Attribute access `obj.field`
    const dotIdx = this.findRightmostTopLevelDot(text);
    if (dotIdx > 0) {
      const base = this.parse(text.slice(0, dotIdx));
      const field = text.slice(dotIdx + 1).trim();
      const sort = this.fieldSorts.get(field) ?? { kind: "Int" };
      return {
        kind: "FieldRead",
        base,
        field: asSymbolId(field),
        sort,
      };
    }

    // Identifier
    if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(text)) {
      return {
        kind: "Var",
        name: text,
        sort: this.varSorts.get(text) ?? { kind: "Int" },
      };
    }

    return { kind: "Lit", value: text, sort: { kind: "Dyn" } };
  }

  private hasMatchingOuterParens(text: string): boolean {
    if (!text.startsWith("(") || !text.endsWith(")")) return false;
    let depth = 0;
    for (let i = 0; i < text.length; i++) {
      const ch = text[i]!;
      if (ch === "(") depth++;
      else if (ch === ")") {
        depth--;
        if (depth === 0 && i < text.length - 1) return false;
      }
    }
    return depth === 0;
  }

  private callEndsAtEnd(text: string, openIdx: number): boolean {
    let depth = 0;
    for (let i = openIdx; i < text.length; i++) {
      const ch = text[i]!;
      if (ch === "(") depth++;
      else if (ch === ")") {
        depth--;
        if (depth === 0) return i === text.length - 1;
      }
    }
    return false;
  }

  private splitTernary(text: string): { thenPart: string; cond: string; elsePart: string } | null {
    let depth = 0;
    let ifIdx = -1;
    let elseIdx = -1;
    for (let i = 0; i < text.length; i++) {
      const ch = text[i]!;
      if (ch === "(" || ch === "[" || ch === "{") depth++;
      else if (ch === ")" || ch === "]" || ch === "}") depth--;
      else if (depth === 0) {
        if (ifIdx < 0 && this.matchWordAt(text, i, "if")) {
          ifIdx = i;
        } else if (ifIdx >= 0 && elseIdx < 0 && this.matchWordAt(text, i, "else")) {
          elseIdx = i;
          break;
        }
      }
    }
    if (ifIdx > 0 && elseIdx > ifIdx) {
      return {
        thenPart: text.slice(0, ifIdx).trim(),
        cond: text.slice(ifIdx + 2, elseIdx).trim(),
        elsePart: text.slice(elseIdx + 4).trim(),
      };
    }
    return null;
  }

  private matchWordAt(text: string, i: number, word: string): boolean {
    if (!text.startsWith(word, i)) return false;
    const prev = i > 0 ? text[i - 1]! : " ";
    const next = i + word.length < text.length ? text[i + word.length]! : " ";
    return !/[A-Za-z0-9_]/.test(prev) && !/[A-Za-z0-9_]/.test(next);
  }

  private splitKeywordOp(text: string, kw: string): string[] {
    const parts: string[] = [];
    let depth = 0;
    let start = 0;
    for (let i = 0; i < text.length; i++) {
      const ch = text[i]!;
      if (ch === "(" || ch === "[" || ch === "{") depth++;
      else if (ch === ")" || ch === "]" || ch === "}") depth--;
      else if (depth === 0 && this.matchWordAt(text, i, kw)) {
        parts.push(text.slice(start, i).trim());
        start = i + kw.length;
        i += kw.length - 1;
      }
    }
    if (parts.length > 0) parts.push(text.slice(start).trim());
    return parts;
  }

  private splitComparisons(text: string): { operands: string[]; ops: CoreBinOp[] } {
    const operands: string[] = [];
    const ops: CoreBinOp[] = [];
    let depth = 0;
    let start = 0;
    const tokens: readonly { tok: string; op: CoreBinOp; keyword?: boolean }[] = [
      { tok: "is not", op: "ne", keyword: true },
      { tok: "is", op: "eq", keyword: true },
      { tok: "<=", op: "le" },
      { tok: ">=", op: "ge" },
      { tok: "==", op: "eq" },
      { tok: "!=", op: "ne" },
      { tok: "<", op: "lt" },
      { tok: ">", op: "gt" },
    ];
    for (let i = 0; i < text.length; i++) {
      const ch = text[i]!;
      if (ch === "(" || ch === "[" || ch === "{") depth++;
      else if (ch === ")" || ch === "]" || ch === "}") depth--;
      else if (depth === 0) {
        let matched = false;
        for (const t of tokens) {
          const hit = t.keyword
            ? this.matchWordAt(text, i, t.tok)
            : text.startsWith(t.tok, i);
          if (hit) {
            operands.push(text.slice(start, i).trim());
            ops.push(t.op);
            start = i + t.tok.length;
            i += t.tok.length - 1;
            matched = true;
            break;
          }
        }
        if (matched) continue;
      }
    }
    if (ops.length > 0) operands.push(text.slice(start).trim());
    return { operands, ops };
  }

  private splitRightmostBinary(
    text: string,
    operators: readonly string[]
  ): { left: string; op: string; right: string } | null {
    let depth = 0;
    for (let i = text.length - 1; i >= 1; i--) {
      const ch = text[i]!;
      if (ch === ")" || ch === "]" || ch === "}") depth++;
      else if (ch === "(" || ch === "[" || ch === "{") depth--;
      else if (depth === 0) {
        for (const op of operators) {
          if (i - op.length + 1 >= 1 && text.startsWith(op, i - op.length + 1)) {
            const pos = i - op.length + 1;
            const left = text.slice(0, pos).trim();
            const right = text.slice(pos + op.length).trim();
            if (!left || !right) continue;
            // Avoid splitting unary sign after another operator or `=`
            const lastLeft = left[left.length - 1]!;
            if ((op === "+" || op === "-") && /[+\-*/%(,=<>!]/.test(lastLeft)) {
              continue;
            }
            // Avoid splitting `//` as `/`
            if (op === "/" && (left.endsWith("/") || right.startsWith("/"))) {
              continue;
            }
            return { left, op, right };
          }
        }
      }
    }
    return null;
  }

  private splitTrailingIndex(text: string): { base: string; index: string } | null {
    if (!text.endsWith("]")) return null;
    let depth = 0;
    for (let i = text.length - 1; i >= 0; i--) {
      const ch = text[i]!;
      if (ch === "]") depth++;
      else if (ch === "[") {
        depth--;
        if (depth === 0) {
          const base = text.slice(0, i).trim();
          const index = text.slice(i + 1, -1).trim();
          if (base && index) return { base, index };
          return null;
        }
      }
    }
    return null;
  }

  private findRightmostTopLevelDot(text: string): number {
    let depth = 0;
    for (let i = text.length - 1; i >= 1; i--) {
      const ch = text[i]!;
      if (ch === ")" || ch === "]" || ch === "}") depth++;
      else if (ch === "(" || ch === "[" || ch === "{") depth--;
      else if (depth === 0 && ch === ".") {
        return i;
      }
    }
    return -1;
  }
}

class PyBodyLowerer {
  private nextId = 1;
  private readonly exprParser: PyExprParser;

  constructor(
    private readonly uri: string,
    private readonly varSorts: Map<string, MathSort>,
    private readonly fieldSorts: Map<string, MathSort>,
    private readonly funcReturnSorts: Map<string, MathSort>
  ) {
    this.exprParser = new PyExprParser(varSorts, fieldSorts, funcReturnSorts);
  }

  private freshId(prefix = "n"): ReturnType<typeof asNodeId> {
    return asNodeId(`${prefix}${this.nextId++}`);
  }

  private lineSpan(start: PyLine, end?: PyLine): SourceSpan {
    const e = end ?? start;
    return {
      uri: this.uri,
      startLine: start.lineNo,
      startColumn: start.indent + 1,
      endLine: e.lineNo,
      endColumn: e.raw.length + 1,
    };
  }

  public lowerLines(lines: readonly PyLine[]): CoreStmt[] {
    const out: CoreStmt[] = [];
    let i = 0;
    while (i < lines.length) {
      const line = lines[i]!;
      const text = line.text;

      if (text === "pass") {
        i++;
        continue;
      }

      if (text === "break") {
        out.push({ id: this.freshId("brk"), span: this.lineSpan(line), kind: "Break" });
        i++;
        continue;
      }

      if (text === "continue") {
        out.push({ id: this.freshId("cont"), span: this.lineSpan(line), kind: "Continue" });
        i++;
        continue;
      }

      if (text === "return" || text.startsWith("return ")) {
        const valText = text === "return" ? "" : text.slice("return ".length).trim();
        const value: CoreExpr = valText
          ? this.exprParser.parse(valText)
          : { kind: "Lit", value: null, sort: { kind: "Unit" } };
        out.push({
          id: this.freshId("ret"),
          span: this.lineSpan(line),
          kind: "Return",
          value,
        });
        i++;
        continue;
      }

      if (text === "raise" || text.startsWith("raise ")) {
        const errText = text === "raise" ? "Exception" : text.slice("raise ".length).trim();
        const ctorMatch = /^([A-Za-z_][A-Za-z0-9_]*)\s*\(/.exec(errText);
        const errExpr: CoreExpr = ctorMatch
          ? { kind: "Lit", value: ctorMatch[1]!, sort: { kind: "Str" } }
          : { kind: "Lit", value: errText, sort: { kind: "Str" } };
        out.push({
          id: this.freshId("raise"),
          span: this.lineSpan(line),
          kind: "Raise",
          error: errExpr,
        });
        i++;
        continue;
      }

      // `if <cond>:` (with optional `elif` / `else`)
      const ifMatch = /^if\s+(.+):$/.exec(text);
      if (ifMatch) {
        const baseIndent = line.indent;
        const cond = this.exprParser.parse(ifMatch[1]!);
        const { block: thenLines, nextIdx } = this.takeIndentedBlock(lines, i + 1, baseIndent);
        let cursor = nextIdx;
        const branches: { cond: CoreExpr; lines: PyLine[]; header: PyLine }[] = [
          { cond, lines: thenLines, header: line },
        ];
        let elseLines: PyLine[] = [];

        while (cursor < lines.length && lines[cursor]!.indent === baseIndent) {
          const cur = lines[cursor]!;
          const elifMatch = /^elif\s+(.+):$/.exec(cur.text);
          if (elifMatch) {
            const taken = this.takeIndentedBlock(lines, cursor + 1, baseIndent);
            branches.push({
              cond: this.exprParser.parse(elifMatch[1]!),
              lines: taken.block,
              header: cur,
            });
            cursor = taken.nextIdx;
            continue;
          }
          if (/^else\s*:$/.test(cur.text)) {
            const taken = this.takeIndentedBlock(lines, cursor + 1, baseIndent);
            elseLines = taken.block;
            cursor = taken.nextIdx;
            break;
          }
          break;
        }

        const endLine =
          elseLines.length > 0
            ? elseLines[elseLines.length - 1]!
            : branches[branches.length - 1]!.lines.at(-1) ?? line;

        let elseBody = this.lowerLines(elseLines);
        for (let b = branches.length - 1; b >= 0; b--) {
          const br = branches[b]!;
          const stmt: CoreStmt = {
            id: this.freshId("if"),
            span: this.lineSpan(br.header, endLine),
            kind: "If",
            cond: br.cond,
            thenBody: this.lowerLines(br.lines),
            elseBody,
          };
          elseBody = [stmt];
        }
        out.push(...elseBody);
        i = cursor;
        continue;
      }

      // `for <var> in <seq>:`
      const forMatch = /^for\s+([A-Za-z_][A-Za-z0-9_]*)\s+in\s+(.+):$/.exec(text);
      if (forMatch) {
        const iterVar = forMatch[1]!;
        const seqExpr = this.exprParser.parse(forMatch[2]!);
        const elemSort: MathSort = seqExpr.sort.kind === "Seq" ? seqExpr.sort.elem : { kind: "Int" };
        this.varSorts.set(iterVar, elemSort);
        const { block, nextIdx } = this.takeIndentedBlock(lines, i + 1, line.indent);
        const endLine = block.at(-1) ?? line;
        out.push({
          id: this.freshId("loop"),
          span: this.lineSpan(line, endLine),
          kind: "Loop",
          loopKind: "forOf",
          iterVar,
          iterSeq: seqExpr,
          iterElemSort: elemSort,
          body: this.lowerLines(block),
        });
        i = nextIdx;
        continue;
      }

      // `while <cond>:`
      const whileMatch = /^while\s+(.+):$/.exec(text);
      if (whileMatch) {
        const cond = this.exprParser.parse(whileMatch[1]!);
        const { block, nextIdx } = this.takeIndentedBlock(lines, i + 1, line.indent);
        const endLine = block.at(-1) ?? line;
        out.push({
          id: this.freshId("loop"),
          span: this.lineSpan(line, endLine),
          kind: "Loop",
          loopKind: "while",
          cond,
          body: this.lowerLines(block),
        });
        i = nextIdx;
        continue;
      }

      // `try:` / `except ...:`
      if (/^try\s*:$/.test(text)) {
        const baseIndent = line.indent;
        const takenTry = this.takeIndentedBlock(lines, i + 1, baseIndent);
        let cursor = takenTry.nextIdx;
        let handlerLines: PyLine[] = [];
        let errVar = "_err";
        if (cursor < lines.length && lines[cursor]!.indent === baseIndent) {
          const exMatch = /^except(?:\s+[^:]+?(?:\s+as\s+([A-Za-z_][A-Za-z0-9_]*))?)?\s*:$/.exec(
            lines[cursor]!.text
          );
          if (exMatch) {
            if (exMatch[1]) errVar = exMatch[1];
            const takenEx = this.takeIndentedBlock(lines, cursor + 1, baseIndent);
            handlerLines = takenEx.block;
            cursor = takenEx.nextIdx;
          }
        }
        const endLine = handlerLines.at(-1) ?? takenTry.block.at(-1) ?? line;
        out.push({
          id: this.freshId("try"),
          span: this.lineSpan(line, endLine),
          kind: "TryCatch",
          body: this.lowerLines(takenTry.block),
          errVar,
          errSort: { kind: "Str" },
          handler: this.lowerLines(handlerLines),
        });
        i = cursor;
        continue;
      }

      // Dynamic / reflection constructs -> OpaqueHavoc
      if (/\b(?:eval|exec|getattr|setattr|delattr|__import__)\s*\(/.test(text)) {
        out.push({
          id: this.freshId("havoc"),
          span: this.lineSpan(line),
          kind: "OpaqueHavoc",
          reason: /\b(?:eval|exec)\s*\(/.test(text) ? "DynamicCodeExec" : "Reflection",
          rawText: text,
          havocVars: [],
          havocHeap: "all",
          mayRaise: true,
        });
        i++;
        continue;
      }

      // Compound assignment `target += expr` etc.
      const compMatch = /^([A-Za-z_][A-Za-z0-9_.]*)\s*(\+=|-=|\*=|\/\/=|%=)\s*(.+)$/.exec(text);
      if (compMatch) {
        const lhsText = compMatch[1]!;
        const opSym = compMatch[2]!;
        const rhsExpr = this.exprParser.parse(compMatch[3]!);
        const op: CoreBinOp =
          opSym === "+="
            ? "add"
            : opSym === "-="
              ? "sub"
              : opSym === "*="
                ? "mul"
                : opSym === "%="
                  ? "mod"
                  : "div";
        out.push(this.emitAssignment(lhsText, rhsExpr, op, line));
        i++;
        continue;
      }

      // Simple assignment `target[: type] = expr`
      const assignMatch = /^([A-Za-z_][A-Za-z0-9_.]*)(?:\s*:\s*[^=]+)?\s*=\s*(.+)$/.exec(text);
      if (assignMatch && !text.startsWith("==") && !assignMatch[2]!.startsWith("=")) {
        const lhsText = assignMatch[1]!;
        const rhsText = assignMatch[2]!.trim();

        // Check if RHS is a non-builtin helper call `callee(args)`
        const callMatch = /^([A-Za-z_][A-Za-z0-9_.]*)\((.*)\)$/.exec(rhsText);
        if (
          callMatch &&
          !lhsText.includes(".") &&
          !["len", "min", "max", "abs", "int", "bool"].includes(callMatch[1]!)
        ) {
          const callee = callMatch[1]!;
          const args = splitTopLevel(callMatch[2]!, ",").map((a) => this.exprParser.parse(a));
          const retSort = this.funcReturnSorts.get(callee) ?? { kind: "Int" };
          this.varSorts.set(lhsText, retSort);
          out.push({
            id: this.freshId("call"),
            span: this.lineSpan(line),
            kind: "Call",
            lhs: lhsText,
            callee: asSymbolId(callee),
            args,
          });
          i++;
          continue;
        }

        const rhsExpr = this.exprParser.parse(rhsText);
        out.push(this.emitAssignment(lhsText, rhsExpr, undefined, line));
        i++;
        continue;
      }

      // Standalone call statement
      const stmtCallMatch = /^([A-Za-z_][A-Za-z0-9_.]*)\((.*)\)$/.exec(text);
      if (stmtCallMatch) {
        const callee = stmtCallMatch[1]!;
        const args = splitTopLevel(stmtCallMatch[2]!, ",").map((a) => this.exprParser.parse(a));
        out.push({
          id: this.freshId("call"),
          span: this.lineSpan(line),
          kind: "Call",
          callee: asSymbolId(callee),
          args,
        });
        i++;
        continue;
      }

      i++;
    }
    return out;
  }

  private emitAssignment(
    lhsText: string,
    rhsExpr: CoreExpr,
    compoundOp: CoreBinOp | undefined,
    line: PyLine
  ): CoreStmt {
    const sp = this.lineSpan(line);
    if (lhsText.includes(".")) {
      const dot = lhsText.lastIndexOf(".");
      const base = this.exprParser.parse(lhsText.slice(0, dot));
      const fieldName = lhsText.slice(dot + 1);
      const fieldSort =
        this.fieldSorts.get(fieldName) ??
        (rhsExpr.sort.kind !== "Dyn" ? rhsExpr.sort : { kind: "Int" });
      this.fieldSorts.set(fieldName, fieldSort);
      const curRead: CoreExpr = {
        kind: "FieldRead",
        base,
        field: asSymbolId(fieldName),
        sort: fieldSort,
      };
      const value: CoreExpr = compoundOp
        ? { kind: "Binary", op: compoundOp, left: curRead, right: rhsExpr, sort: fieldSort }
        : rhsExpr;
      return {
        id: this.freshId("fwrite"),
        span: sp,
        kind: "FieldWrite",
        base,
        field: asSymbolId(fieldName),
        value,
      };
    }

    const exists = this.varSorts.has(lhsText);
    const sort = this.varSorts.get(lhsText) ?? (rhsExpr.sort.kind !== "Dyn" ? rhsExpr.sort : { kind: "Int" });
    this.varSorts.set(lhsText, sort);
    const value: CoreExpr = compoundOp
      ? {
          kind: "Binary",
          op: compoundOp,
          left: { kind: "Var", name: lhsText, sort },
          right: rhsExpr,
          sort,
        }
      : rhsExpr;
    if (!exists && !compoundOp) {
      return {
        id: this.freshId("let"),
        span: sp,
        kind: "Let",
        name: lhsText,
        sort,
        init: value,
      };
    }
    return {
      id: this.freshId("assign"),
      span: sp,
      kind: "Assign",
      target: lhsText,
      value,
    };
  }

  private takeIndentedBlock(
    lines: readonly PyLine[],
    startIdx: number,
    parentIndent: number
  ): { block: PyLine[]; nextIdx: number } {
    const block: PyLine[] = [];
    let j = startIdx;
    while (j < lines.length && lines[j]!.indent > parentIndent) {
      block.push(lines[j]!);
      j++;
    }
    return { block, nextIdx: j };
  }
}

export function extractPythonCallable(req: PyExtractRequest): CoreCallableUnit {
  const lines = preprocessPythonLines(req.sourceText);
  const uri = toFileUri(req.filePath);
  const { callables, allFields, funcReturnSorts } = collectPythonCallables(lines);
  if (callables.length === 0) {
    throw new Error(`No Python functions or methods found in ${req.filePath}`);
  }

  let selected: PyCallableBlock | undefined;
  if (req.symbol) {
    selected =
      callables.find((c) => c.qualifiedName === req.symbol) ??
      callables.find((c) => c.shortName === req.symbol);
    if (!selected) {
      throw new Error(
        `Symbol "${req.symbol}" not found in ${req.filePath} (available: ${callables.map((c) => c.qualifiedName).join(", ")})`
      );
    }
  } else if (req.line !== undefined) {
    selected = callables.find(
      (c) => req.line! >= c.headerLine.lineNo && req.line! <= c.endLineNo
    );
    if (!selected) {
      throw new Error(`No Python callable enclosing line ${req.line} in ${req.filePath}`);
    }
  } else {
    selected = callables.find((c) => c.shortName !== "__init__") ?? callables[0]!;
  }

  const varSorts = new Map<string, MathSort>();
  let receiver: CoreParam | undefined;
  const params: CoreParam[] = [];
  const rawParams = splitTopLevel(selected.paramsText, ",");

  for (let idx = 0; idx < rawParams.length; idx++) {
    const rawP = rawParams[idx]!;
    if (!rawP || rawP === "*" || rawP === "/") continue;
    const eqIdx = rawP.indexOf("=");
    const withoutDefault = eqIdx >= 0 ? rawP.slice(0, eqIdx).trim() : rawP;
    const colonIdx = withoutDefault.indexOf(":");
    const pName = (colonIdx >= 0 ? withoutDefault.slice(0, colonIdx) : withoutDefault).trim();
    const pType = colonIdx >= 0 ? withoutDefault.slice(colonIdx + 1).trim() : undefined;

    if (idx === 0 && (pName === "self" || pName === "cls") && selected.className) {
      receiver = {
        name: pName,
        sort: { kind: "Ref", targetType: asSymbolId(selected.className), nullable: false },
      };
      varSorts.set(pName, receiver.sort);
      continue;
    }

    const mapped = mapPyType(pType);
    const sort: MathSort = mapped.kind !== "Dyn" ? mapped : { kind: "Int" };
    params.push({ name: pName, sort });
    varSorts.set(pName, sort);
  }

  const lowerer = new PyBodyLowerer(uri, varSorts, allFields, funcReturnSorts);
  const body = lowerer.lowerLines(selected.bodyLines);
  const returnSort = mapPyType(selected.returnTypeText);
  const span: SourceSpan = {
    uri,
    startLine: selected.headerLine.lineNo,
    startColumn: selected.headerLine.indent + 1,
    endLine: selected.endLineNo,
    endColumn: (selected.bodyLines.at(-1)?.raw.length ?? selected.headerLine.raw.length) + 1,
  };

  const explicitAssumptions: string[] = [];
  if (selected.className) {
    explicitAssumptions.push(`NoMonkeyPatching(${selected.className})`);
  }

  return {
    symbolId: asSymbolId(selected.qualifiedName),
    displayName: selected.qualifiedName,
    languageId: "python",
    span,
    receiver,
    params,
    returnSort: returnSort.kind !== "Dyn" ? returnSort : { kind: "Int" },
    arithmeticProfile: {
      languageId: "python",
      intOverflowMode: "unbounded",
      divByZeroMode: "Exn",
    },
    classFields: selected.classFields,
    explicitAssumptions,
    body,
  };
}
