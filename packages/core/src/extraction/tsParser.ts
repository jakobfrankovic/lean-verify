/**
 * TypeScript / JavaScript AST → CoreIR extractor using the TypeScript compiler API.
 * Zero vscode imports; works on any Node >= 20 runtime.
 */

import ts from "typescript";
import { extractTextScanner, READ_ASSUMPTION } from "./textScanner.js";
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

export interface TsExtractRequest {
  readonly filePath: string;
  readonly sourceText: string;
  readonly symbol?: string;
  readonly line?: number;
}

interface CallableCandidate {
  readonly qualifiedName: string;
  readonly shortName: string;
  readonly className?: string;
  readonly classFields: readonly CoreFieldDecl[];
  readonly node:
    | ts.FunctionDeclaration
    | ts.MethodDeclaration
    | ts.ArrowFunction
    | ts.FunctionExpression;
  readonly span: SourceSpan;
  readonly isConstructor: boolean;
}

function toFileUri(filePath: string): string {
  if (filePath.startsWith("file://")) return filePath;
  try {
    return pathToFileURL(resolve(filePath)).href;
  } catch {
    return `file:///${filePath.replace(/\\/g, "/")}`;
  }
}

function nodeSpan(sf: ts.SourceFile, node: ts.Node, uri: string): SourceSpan {
  const start = sf.getLineAndCharacterOfPosition(node.getStart(sf));
  const end = sf.getLineAndCharacterOfPosition(node.getEnd());
  return {
    uri,
    startLine: start.line + 1,
    startColumn: start.character + 1,
    endLine: end.line + 1,
    endColumn: end.character + 1,
  };
}

function mapTsTypeNode(typeNode: ts.TypeNode | undefined): MathSort {
  if (!typeNode) return { kind: "Dyn" };
  if (ts.isTypeOperatorNode(typeNode) && typeNode.operator === ts.SyntaxKind.ReadonlyKeyword) {
    return mapTsTypeNode(typeNode.type);
  }
  switch (typeNode.kind) {
    case ts.SyntaxKind.BigIntKeyword:
    case ts.SyntaxKind.NumberKeyword:
      return { kind: "Int" };
    case ts.SyntaxKind.BooleanKeyword:
      return { kind: "Bool" };
    case ts.SyntaxKind.StringKeyword:
      return { kind: "Str" };
    case ts.SyntaxKind.VoidKeyword:
    case ts.SyntaxKind.UndefinedKeyword:
      return { kind: "Unit" };
    default:
      break;
  }
  if (ts.isArrayTypeNode(typeNode)) {
    return { kind: "Seq", elem: mapTsTypeNode(typeNode.elementType) };
  }
  if (ts.isTypeReferenceNode(typeNode)) {
    const name = typeNode.typeName.getText();
    if (name === "Array" || name === "ReadonlyArray") {
      const elem = typeNode.typeArguments?.[0];
      return { kind: "Seq", elem: mapTsTypeNode(elem) };
    }
    if (name === "bigint" || name === "number") return { kind: "Int" };
    if (name === "boolean") return { kind: "Bool" };
    if (name === "string") return { kind: "Str" };
    if (name === "Map" || name === "Record") {
      const k = mapTsTypeNode(typeNode.typeArguments?.[0]);
      const v = mapTsTypeNode(typeNode.typeArguments?.[1]);
      return { kind: "Map", key: k, value: v };
    }
    return { kind: "Ref", targetType: asSymbolId(name), nullable: false };
  }
  if (ts.isUnionTypeNode(typeNode)) {
    const nonNull = typeNode.types.filter(
      (t) =>
        t.kind !== ts.SyntaxKind.NullKeyword &&
        t.kind !== ts.SyntaxKind.UndefinedKeyword
    );
    if (nonNull.length === 1) {
      const inner = mapTsTypeNode(nonNull[0]);
      if (inner.kind === "Ref") {
        return { ...inner, nullable: true };
      }
      return inner;
    }
  }
  return { kind: "Dyn", hint: typeNode.getText() };
}

function collectClassFields(cls: ts.ClassDeclaration): CoreFieldDecl[] {
  const fields: CoreFieldDecl[] = [];
  for (const member of cls.members) {
    if (ts.isPropertyDeclaration(member) && ts.isIdentifier(member.name)) {
      const isReadonly = Boolean(
        member.modifiers?.some((m) => m.kind === ts.SyntaxKind.ReadonlyKeyword)
      );
      let sort = mapTsTypeNode(member.type);
      if (sort.kind === "Dyn" && member.initializer) {
        sort = inferLiteralSort(member.initializer);
      }
      fields.push({ name: member.name.text, sort, isReadonly });
    }
    if (ts.isConstructorDeclaration(member)) {
      for (const param of member.parameters) {
        const hasVisibility = param.modifiers?.some(
          (m) =>
            m.kind === ts.SyntaxKind.PublicKeyword ||
            m.kind === ts.SyntaxKind.PrivateKeyword ||
            m.kind === ts.SyntaxKind.ProtectedKeyword ||
            m.kind === ts.SyntaxKind.ReadonlyKeyword
        );
        if (hasVisibility && ts.isIdentifier(param.name)) {
          const isReadonly = Boolean(
            param.modifiers?.some((m) => m.kind === ts.SyntaxKind.ReadonlyKeyword)
          );
          fields.push({
            name: param.name.text,
            sort: mapTsTypeNode(param.type),
            isReadonly,
          });
        }
      }
    }
  }
  return fields;
}

function inferLiteralSort(expr: ts.Expression): MathSort {
  if (ts.isNumericLiteral(expr) || ts.isBigIntLiteral(expr)) return { kind: "Int" };
  if (expr.kind === ts.SyntaxKind.TrueKeyword || expr.kind === ts.SyntaxKind.FalseKeyword) {
    return { kind: "Bool" };
  }
  if (ts.isStringLiteral(expr) || ts.isNoSubstitutionTemplateLiteral(expr)) {
    return { kind: "Str" };
  }
  if (ts.isPrefixUnaryExpression(expr) && expr.operator === ts.SyntaxKind.MinusToken) {
    return inferLiteralSort(expr.operand);
  }
  return { kind: "Dyn" };
}

function collectCandidates(sf: ts.SourceFile, uri: string): CallableCandidate[] {
  const out: CallableCandidate[] = [];
  // Also collect interface/class field maps by type name for reference params
  const visit = (node: ts.Node): void => {
    if (ts.isFunctionDeclaration(node) && node.name && node.body) {
      out.push({
        qualifiedName: node.name.text,
        shortName: node.name.text,
        classFields: [],
        node,
        span: nodeSpan(sf, node, uri),
        isConstructor: false,
      });
    } else if (ts.isClassDeclaration(node) && node.name) {
      const clsName = node.name.text;
      const clsFields = collectClassFields(node);
      for (const member of node.members) {
        if (ts.isMethodDeclaration(member) && member.body && ts.isIdentifier(member.name)) {
          const mName = member.name.text;
          out.push({
            qualifiedName: `${clsName}.${mName}`,
            shortName: mName,
            className: clsName,
            classFields: clsFields,
            node: member,
            span: nodeSpan(sf, member, uri),
            isConstructor: false,
          });
        }
      }
    } else if (ts.isVariableStatement(node)) {
      for (const decl of node.declarationList.declarations) {
        if (
          ts.isIdentifier(decl.name) &&
          decl.initializer &&
          (ts.isArrowFunction(decl.initializer) || ts.isFunctionExpression(decl.initializer))
        ) {
          out.push({
            qualifiedName: decl.name.text,
            shortName: decl.name.text,
            classFields: [],
            node: decl.initializer,
            span: nodeSpan(sf, decl, uri),
            isConstructor: false,
          });
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return out;
}

function collectAllDeclaredFields(sf: ts.SourceFile): Map<string, MathSort> {
  const map = new Map<string, MathSort>();
  const visit = (node: ts.Node): void => {
    if (ts.isClassDeclaration(node)) {
      for (const f of collectClassFields(node)) {
        if (f.sort.kind !== "Dyn") map.set(f.name, f.sort);
      }
    } else if (ts.isInterfaceDeclaration(node)) {
      for (const member of node.members) {
        if (ts.isPropertySignature(member) && ts.isIdentifier(member.name)) {
          const s = mapTsTypeNode(member.type);
          if (s.kind !== "Dyn") map.set(member.name.text, s);
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return map;
}

class TsLowerer {
  private nextId = 1;
  private readonly varSorts = new Map<string, MathSort>();
  private readonly fieldSorts = new Map<string, MathSort>();
  private readonly fileFunctions = new Map<string, MathSort>();

  constructor(
    private readonly sf: ts.SourceFile,
    private readonly uri: string,
    allFields: Map<string, MathSort>,
    fileFunctions: Map<string, MathSort>
  ) {
    for (const [k, v] of allFields) this.fieldSorts.set(k, v);
    for (const [k, v] of fileFunctions) this.fileFunctions.set(k, v);
  }

  private freshId(prefix = "n"): ReturnType<typeof asNodeId> {
    return asNodeId(`${prefix}${this.nextId++}`);
  }

  private span(node: ts.Node): SourceSpan {
    return nodeSpan(this.sf, node, this.uri);
  }

  public registerVar(name: string, sort: MathSort): void {
    this.varSorts.set(name, sort);
  }

  public lowerBlock(body: ts.Block | ts.ConciseBody): CoreStmt[] {
    if (!ts.isBlock(body)) {
      return [
        {
          id: this.freshId("ret"),
          span: this.span(body),
          kind: "Return",
          value: this.lowerExpr(body),
        },
      ];
    }
    const out: CoreStmt[] = [];
    for (const stmt of body.statements) {
      out.push(...this.lowerStmt(stmt));
    }
    return out;
  }

  private lowerStmtList(stmts: readonly ts.Statement[]): CoreStmt[] {
    const out: CoreStmt[] = [];
    for (const s of stmts) out.push(...this.lowerStmt(s));
    return out;
  }

  private lowerSingleOrBlock(stmt: ts.Statement): CoreStmt[] {
    if (ts.isBlock(stmt)) return this.lowerStmtList(stmt.statements);
    return this.lowerStmt(stmt);
  }

  private lowerStmt(stmt: ts.Statement): CoreStmt[] {
    const sp = this.span(stmt);

    if (ts.isEmptyStatement(stmt)) return [];

    if (ts.isVariableStatement(stmt)) {
      const out: CoreStmt[] = [];
      for (const decl of stmt.declarationList.declarations) {
        if (!ts.isIdentifier(decl.name)) {
          out.push({
            id: this.freshId("havoc"),
            span: this.span(decl),
            kind: "OpaqueHavoc",
            reason: "UnsupportedConstruct",
            rawText: decl.getText(this.sf),
            havocVars: [],
            havocHeap: "none",
            mayRaise: false,
          });
          continue;
        }
        const varName = decl.name.text;
        const annSort = mapTsTypeNode(decl.type);

        // Detect `const fee = computeFee(raw)` -> CoreStmt.Call!
        if (decl.initializer && ts.isCallExpression(decl.initializer)) {
          const callStmts = this.tryLowerCallStmt(decl.initializer, varName, annSort, this.span(decl));
          if (callStmts) {
            out.push(...callStmts);
            continue;
          }
        }

        const initExpr: CoreExpr = decl.initializer
          ? this.lowerExpr(decl.initializer)
          : { kind: "Lit", value: null, sort: { kind: "Unit" } };
        const sort = annSort.kind !== "Dyn" ? annSort : initExpr.sort;
        this.varSorts.set(varName, sort);
        out.push({
          id: this.freshId("let"),
          span: this.span(decl),
          kind: "Let",
          name: varName,
          sort,
          init: initExpr,
        });
      }
      return out;
    }

    if (ts.isIfStatement(stmt)) {
      const cond = this.lowerExpr(stmt.expression);
      const thenBody = this.lowerSingleOrBlock(stmt.thenStatement);
      const elseBody = stmt.elseStatement ? this.lowerSingleOrBlock(stmt.elseStatement) : [];
      return [
        {
          id: this.freshId("if"),
          span: sp,
          kind: "If",
          cond,
          thenBody,
          elseBody,
        },
      ];
    }

    if (ts.isReturnStatement(stmt)) {
      const value: CoreExpr = stmt.expression
        ? this.lowerExpr(stmt.expression)
        : { kind: "Lit", value: null, sort: { kind: "Unit" } };
      return [
        {
          id: this.freshId("ret"),
          span: sp,
          kind: "Return",
          value,
        },
      ];
    }

    if (ts.isThrowStatement(stmt)) {
      const errExpr = this.lowerThrowExpr(stmt.expression);
      return [
        {
          id: this.freshId("raise"),
          span: sp,
          kind: "Raise",
          error: errExpr,
        },
      ];
    }

    if (ts.isBreakStatement(stmt)) {
      return [{ id: this.freshId("brk"), span: sp, kind: "Break" }];
    }

    if (ts.isContinueStatement(stmt)) {
      return [{ id: this.freshId("cont"), span: sp, kind: "Continue" }];
    }

    if (ts.isForOfStatement(stmt)) {
      const seqExpr = this.lowerExpr(stmt.expression);
      let iterVar = "_item";
      if (ts.isVariableDeclarationList(stmt.initializer)) {
        const d = stmt.initializer.declarations[0];
        if (d && ts.isIdentifier(d.name)) iterVar = d.name.text;
      } else if (ts.isIdentifier(stmt.initializer)) {
        iterVar = stmt.initializer.text;
      }
      const elemSort: MathSort =
        seqExpr.sort.kind === "Seq" ? seqExpr.sort.elem : { kind: "Int" };
      this.varSorts.set(iterVar, elemSort);
      const body = this.lowerSingleOrBlock(stmt.statement);
      return [
        {
          id: this.freshId("loop"),
          span: sp,
          kind: "Loop",
          loopKind: "forOf",
          iterVar,
          iterSeq: seqExpr,
          iterElemSort: elemSort,
          body,
        },
      ];
    }

    if (ts.isWhileStatement(stmt)) {
      const cond = this.lowerExpr(stmt.expression);
      const body = this.lowerSingleOrBlock(stmt.statement);
      return [
        {
          id: this.freshId("loop"),
          span: sp,
          kind: "Loop",
          loopKind: "while",
          cond,
          body,
        },
      ];
    }

    if (ts.isForStatement(stmt)) {
      const initStmts: CoreStmt[] = [];
      if (stmt.initializer) {
        if (ts.isVariableDeclarationList(stmt.initializer)) {
          for (const decl of stmt.initializer.declarations) {
            if (ts.isIdentifier(decl.name)) {
              const initExpr = decl.initializer
                ? this.lowerExpr(decl.initializer)
                : { kind: "Lit" as const, value: 0, sort: { kind: "Int" as const } };
              const sort =
                mapTsTypeNode(decl.type).kind !== "Dyn"
                  ? mapTsTypeNode(decl.type)
                  : initExpr.sort;
              this.varSorts.set(decl.name.text, sort);
              initStmts.push({
                id: this.freshId("let"),
                span: this.span(decl),
                kind: "Let",
                name: decl.name.text,
                sort,
                init: initExpr,
              });
            }
          }
        } else {
          initStmts.push(...this.lowerExpressionAsStmts(stmt.initializer, this.span(stmt.initializer)));
        }
      }
      const cond = stmt.condition
        ? this.lowerExpr(stmt.condition)
        : ({ kind: "Lit", value: true, sort: { kind: "Bool" } } as CoreExpr);
      const update = stmt.incrementor
        ? this.lowerExpressionAsStmts(stmt.incrementor, this.span(stmt.incrementor))
        : [];
      const body = this.lowerSingleOrBlock(stmt.statement);
      return [
        ...initStmts,
        {
          id: this.freshId("loop"),
          span: sp,
          kind: "Loop",
          loopKind: "for",
          cond,
          update,
          body: [...body, ...update],
        },
      ];
    }

    if (ts.isTryStatement(stmt)) {
      const body = this.lowerStmtList(stmt.tryBlock.statements);
      const errVar =
        stmt.catchClause?.variableDeclaration &&
        ts.isIdentifier(stmt.catchClause.variableDeclaration.name)
          ? stmt.catchClause.variableDeclaration.name.text
          : "_err";
      const handler = stmt.catchClause
        ? this.lowerStmtList(stmt.catchClause.block.statements)
        : [];
      const res: CoreStmt[] = [
        {
          id: this.freshId("try"),
          span: sp,
          kind: "TryCatch",
          body,
          errVar,
          errSort: { kind: "Str" },
          handler,
        },
      ];
      if (stmt.finallyBlock) {
        res.push(...this.lowerStmtList(stmt.finallyBlock.statements));
      }
      return res;
    }

    if (ts.isExpressionStatement(stmt)) {
      return this.lowerExpressionAsStmts(stmt.expression, sp);
    }

    if (ts.isBlock(stmt)) {
      return this.lowerStmtList(stmt.statements);
    }

    return [
      {
        id: this.freshId("havoc"),
        span: sp,
        kind: "OpaqueHavoc",
        reason: "UnsupportedConstruct",
        rawText: stmt.getText(this.sf),
        havocVars: [],
        havocHeap: "none",
        mayRaise: true,
      },
    ];
  }

  private tryLowerCallStmt(
    call: ts.CallExpression,
    lhs: string | undefined,
    annSort: MathSort,
    sp: SourceSpan
  ): CoreStmt[] | null {
    const calleeName = call.expression.getText(this.sf);
    if (calleeName === "eval" || calleeName === "Function") {
      return [
        {
          id: this.freshId("havoc"),
          span: sp,
          kind: "OpaqueHavoc",
          reason: "DynamicCodeExec",
          rawText: call.getText(this.sf),
          havocVars: lhs ? [lhs] : [],
          havocHeap: "all",
          mayRaise: true,
        },
      ];
    }
    // Pure builtin helpers stay inline as expressions when assigned to a var
    if (
      lhs &&
      (calleeName === "Math.max" ||
        calleeName === "Math.min" ||
        calleeName === "Math.abs" ||
        calleeName === "Math.floor" ||
        calleeName === "Math.trunc" ||
        calleeName === "BigInt")
    ) {
      return null;
    }
    const args = call.arguments.map((a) => this.lowerExpr(a));
    const retSort =
      annSort.kind !== "Dyn"
        ? annSort
        : this.fileFunctions.get(calleeName) ?? { kind: "Int" };
    if (lhs) {
      this.varSorts.set(lhs, retSort);
    }
    return [
      {
        id: this.freshId("call"),
        span: sp,
        kind: "Call",
        lhs,
        callee: asSymbolId(calleeName),
        args,
      },
    ];
  }

  private lowerExpressionAsStmts(expr: ts.Expression, sp: SourceSpan): CoreStmt[] {
    if (ts.isCallExpression(expr)) {
      const callStmts = this.tryLowerCallStmt(expr, undefined, { kind: "Unit" }, sp);
      if (callStmts) return callStmts;
    }

    if (ts.isBinaryExpression(expr)) {
      const opKind = expr.operatorToken.kind;
      const compoundOp = this.mapCompoundAssignOp(opKind);
      if (opKind === ts.SyntaxKind.EqualsToken || compoundOp) {
        const rhsExpr = this.lowerExpr(expr.right);
        if (ts.isIdentifier(expr.left)) {
          const name = expr.left.text;
          const lhsVar: CoreExpr = {
            kind: "Var",
            name,
            sort: this.varSorts.get(name) ?? rhsExpr.sort,
          };
          const value: CoreExpr = compoundOp
            ? {
                kind: "Binary",
                op: compoundOp,
                left: lhsVar,
                right: rhsExpr,
                sort: lhsVar.sort.kind !== "Dyn" ? lhsVar.sort : rhsExpr.sort,
              }
            : rhsExpr;
          if (!this.varSorts.has(name)) this.varSorts.set(name, value.sort);
          return [
            {
              id: this.freshId("assign"),
              span: sp,
              kind: "Assign",
              target: name,
              value,
            },
          ];
        }
        if (ts.isPropertyAccessExpression(expr.left)) {
          const base = this.lowerExpr(expr.left.expression);
          const fieldName = expr.left.name.text;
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
            ? {
                kind: "Binary",
                op: compoundOp,
                left: curRead,
                right: rhsExpr,
                sort: fieldSort,
              }
            : rhsExpr;
          return [
            {
              id: this.freshId("fwrite"),
              span: sp,
              kind: "FieldWrite",
              base,
              field: asSymbolId(fieldName),
              value,
            },
          ];
        }
      }
    }

    if (
      (ts.isPostfixUnaryExpression(expr) || ts.isPrefixUnaryExpression(expr)) &&
      (expr.operator === ts.SyntaxKind.PlusPlusToken ||
        expr.operator === ts.SyntaxKind.MinusMinusToken) &&
      ts.isIdentifier(expr.operand)
    ) {
      const name = expr.operand.text;
      const op: CoreBinOp =
        expr.operator === ts.SyntaxKind.PlusPlusToken ? "add" : "sub";
      const lhsVar: CoreExpr = {
        kind: "Var",
        name,
        sort: this.varSorts.get(name) ?? { kind: "Int" },
      };
      return [
        {
          id: this.freshId("assign"),
          span: sp,
          kind: "Assign",
          target: name,
          value: {
            kind: "Binary",
            op,
            left: lhsVar,
            right: { kind: "Lit", value: 1, sort: { kind: "Int" } },
            sort: { kind: "Int" },
          },
        },
      ];
    }

    return [];
  }

  private mapCompoundAssignOp(kind: ts.SyntaxKind): CoreBinOp | undefined {
    switch (kind) {
      case ts.SyntaxKind.PlusEqualsToken:
        return "add";
      case ts.SyntaxKind.MinusEqualsToken:
        return "sub";
      case ts.SyntaxKind.AsteriskEqualsToken:
        return "mul";
      case ts.SyntaxKind.SlashEqualsToken:
        return "div";
      case ts.SyntaxKind.PercentEqualsToken:
        return "mod";
      default:
        return undefined;
    }
  }

  private lowerThrowExpr(expr: ts.Expression): CoreExpr {
    if (ts.isNewExpression(expr)) {
      const name = expr.expression.getText(this.sf);
      return { kind: "Lit", value: name, sort: { kind: "Str" } };
    }
    return this.lowerExpr(expr);
  }

  private lowerExpr(expr: ts.Expression): CoreExpr {
    if (ts.isParenthesizedExpression(expr)) {
      return this.lowerExpr(expr.expression);
    }
    if (ts.isAsExpression(expr) || ts.isNonNullExpression(expr) || ts.isSatisfiesExpression(expr)) {
      return this.lowerExpr(expr.expression);
    }
    if (ts.isBigIntLiteral(expr)) {
      const raw = expr.text.replace(/n$/, "");
      const asBig = BigInt(raw);
      const val =
        asBig >= BigInt(Number.MIN_SAFE_INTEGER) && asBig <= BigInt(Number.MAX_SAFE_INTEGER)
          ? Number(asBig)
          : raw;
      return { kind: "Lit", value: val, sort: { kind: "Int" } };
    }
    if (ts.isNumericLiteral(expr)) {
      return { kind: "Lit", value: Number(expr.text), sort: { kind: "Int" } };
    }
    if (expr.kind === ts.SyntaxKind.TrueKeyword) {
      return { kind: "Lit", value: true, sort: { kind: "Bool" } };
    }
    if (expr.kind === ts.SyntaxKind.FalseKeyword) {
      return { kind: "Lit", value: false, sort: { kind: "Bool" } };
    }
    if (ts.isStringLiteral(expr) || ts.isNoSubstitutionTemplateLiteral(expr)) {
      return { kind: "Lit", value: expr.text, sort: { kind: "Str" } };
    }
    if (expr.kind === ts.SyntaxKind.ThisKeyword) {
      return {
        kind: "Var",
        name: "this",
        sort: this.varSorts.get("this") ?? {
          kind: "Ref",
          targetType: asSymbolId("Self"),
          nullable: false,
        },
      };
    }
    if (ts.isIdentifier(expr)) {
      const name = expr.text;
      return {
        kind: "Var",
        name,
        sort: this.varSorts.get(name) ?? { kind: "Int" },
      };
    }
    if (ts.isPrefixUnaryExpression(expr)) {
      const arg = this.lowerExpr(expr.operand);
      if (expr.operator === ts.SyntaxKind.ExclamationToken) {
        return { kind: "Unary", op: "not", arg, sort: { kind: "Bool" } };
      }
      if (expr.operator === ts.SyntaxKind.MinusToken) {
        return { kind: "Unary", op: "neg", arg, sort: { kind: "Int" } };
      }
      if (expr.operator === ts.SyntaxKind.PlusToken) {
        return arg;
      }
      if (expr.operator === ts.SyntaxKind.TildeToken) {
        return { kind: "Unary", op: "bitnot", arg, sort: { kind: "Int" } };
      }
    }
    if (ts.isPropertyAccessExpression(expr)) {
      const base = this.lowerExpr(expr.expression);
      const fieldName = expr.name.text;
      if (fieldName === "length") {
        return { kind: "Unary", op: "len", arg: base, sort: { kind: "Int" } };
      }
      const sort = this.fieldSorts.get(fieldName) ?? { kind: "Int" };
      return {
        kind: "FieldRead",
        base,
        field: asSymbolId(fieldName),
        sort,
      };
    }
    if (ts.isElementAccessExpression(expr)) {
      const seq = this.lowerExpr(expr.expression);
      const index = this.lowerExpr(expr.argumentExpression);
      const elemSort: MathSort = seq.sort.kind === "Seq" ? seq.sort.elem : { kind: "Int" };
      return { kind: "SeqIndex", seq, index, sort: elemSort };
    }
    if (ts.isConditionalExpression(expr)) {
      const cond = this.lowerExpr(expr.condition);
      const thenExpr = this.lowerExpr(expr.whenTrue);
      const elseExpr = this.lowerExpr(expr.whenFalse);
      const sort = thenExpr.sort.kind !== "Dyn" ? thenExpr.sort : elseExpr.sort;
      return { kind: "Ite", cond, thenExpr, elseExpr, sort };
    }
    if (ts.isBinaryExpression(expr)) {
      const left = this.lowerExpr(expr.left);
      const right = this.lowerExpr(expr.right);
      const op = this.mapBinOp(expr.operatorToken.kind);
      const isBoolOp =
        op === "eq" ||
        op === "ne" ||
        op === "lt" ||
        op === "le" ||
        op === "gt" ||
        op === "ge" ||
        op === "and" ||
        op === "or";
      return {
        kind: "Binary",
        op,
        left,
        right,
        sort: isBoolOp ? { kind: "Bool" } : { kind: "Int" },
      };
    }
    if (ts.isCallExpression(expr)) {
      const calleeName = expr.expression.getText(this.sf);
      const args = expr.arguments.map((a) => this.lowerExpr(a));
      if (calleeName === "BigInt" && args[0]) {
        return args[0];
      }
      if ((calleeName === "Math.floor" || calleeName === "Math.trunc") && args[0]) {
        return args[0];
      }
      if (calleeName === "Math.max" && args.length === 2) {
        return {
          kind: "Ite",
          cond: {
            kind: "Binary",
            op: "ge",
            left: args[0]!,
            right: args[1]!,
            sort: { kind: "Bool" },
          },
          thenExpr: args[0]!,
          elseExpr: args[1]!,
          sort: { kind: "Int" },
        };
      }
      if (calleeName === "Math.min" && args.length === 2) {
        return {
          kind: "Ite",
          cond: {
            kind: "Binary",
            op: "le",
            left: args[0]!,
            right: args[1]!,
            sort: { kind: "Bool" },
          },
          thenExpr: args[0]!,
          elseExpr: args[1]!,
          sort: { kind: "Int" },
        };
      }
      if (calleeName === "Math.abs" && args.length === 1) {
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
        callee: asSymbolId(calleeName),
        args,
        sort: this.fileFunctions.get(calleeName) ?? { kind: "Int" },
      };
    }

    return { kind: "Lit", value: expr.getText(this.sf), sort: { kind: "Dyn" } };
  }

  private mapBinOp(kind: ts.SyntaxKind): CoreBinOp {
    switch (kind) {
      case ts.SyntaxKind.PlusToken:
        return "add";
      case ts.SyntaxKind.MinusToken:
        return "sub";
      case ts.SyntaxKind.AsteriskToken:
        return "mul";
      case ts.SyntaxKind.SlashToken:
        return "div";
      case ts.SyntaxKind.PercentToken:
        return "mod";
      case ts.SyntaxKind.EqualsEqualsToken:
      case ts.SyntaxKind.EqualsEqualsEqualsToken:
        return "eq";
      case ts.SyntaxKind.ExclamationEqualsToken:
      case ts.SyntaxKind.ExclamationEqualsEqualsToken:
        return "ne";
      case ts.SyntaxKind.LessThanToken:
        return "lt";
      case ts.SyntaxKind.LessThanEqualsToken:
        return "le";
      case ts.SyntaxKind.GreaterThanToken:
        return "gt";
      case ts.SyntaxKind.GreaterThanEqualsToken:
        return "ge";
      case ts.SyntaxKind.AmpersandAmpersandToken:
        return "and";
      case ts.SyntaxKind.BarBarToken:
        return "or";
      case ts.SyntaxKind.AmpersandToken:
        return "bitand";
      case ts.SyntaxKind.BarToken:
        return "bitor";
      case ts.SyntaxKind.CaretToken:
        return "bitxor";
      case ts.SyntaxKind.LessThanLessThanToken:
        return "shl";
      case ts.SyntaxKind.GreaterThanGreaterThanToken:
      case ts.SyntaxKind.GreaterThanGreaterThanGreaterThanToken:
        return "shr";
      default:
        return "eq";
    }
  }
}

function collectFileFunctionReturnSorts(sf: ts.SourceFile): Map<string, MathSort> {
  const map = new Map<string, MathSort>();
  const visit = (node: ts.Node): void => {
    if (ts.isFunctionDeclaration(node) && node.name) {
      map.set(node.name.text, mapTsTypeNode(node.type));
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return map;
}

export function extractTypeScriptCallable(req: TsExtractRequest): CoreCallableUnit {
  const sf = ts.createSourceFile(
    req.filePath,
    req.sourceText,
    ts.ScriptTarget.Latest,
    true,
    req.filePath.endsWith(".tsx")
      ? ts.ScriptKind.TSX
      : req.filePath.endsWith(".js") || req.filePath.endsWith(".mjs")
        ? ts.ScriptKind.JS
        : ts.ScriptKind.TS
  );
  const uri = toFileUri(req.filePath);
  const candidates = collectCandidates(sf, uri);
  if (candidates.length === 0) {
    throw new Error(`No callable functions or methods found in ${req.filePath}`);
  }

  let selected: CallableCandidate | undefined;
  if (req.symbol) {
    selected =
      candidates.find((c) => c.qualifiedName === req.symbol) ??
      candidates.find((c) => c.shortName === req.symbol);
    if (!selected) {
      throw new Error(
        `Symbol "${req.symbol}" not found in ${req.filePath} (available: ${candidates.map((c) => c.qualifiedName).join(", ")})`
      );
    }
  } else if (req.line !== undefined) {
    selected = candidates.find(
      (c) => req.line! >= c.span.startLine && req.line! <= c.span.endLine
    );
    if (!selected) {
      throw new Error(`No callable found enclosing line ${req.line} in ${req.filePath}`);
    }
  } else {
    selected = candidates[0]!;
  }

  const allFields = collectAllDeclaredFields(sf);
  for (const cf of selected.classFields) {
    if (cf.sort.kind !== "Dyn") allFields.set(cf.name, cf.sort);
  }
  const fileFuncs = collectFileFunctionReturnSorts(sf);
  const lowerer = new TsLowerer(sf, uri, allFields, fileFuncs);

  let receiver: CoreParam | undefined;
  if (selected.className) {
    receiver = {
      name: "this",
      sort: { kind: "Ref", targetType: asSymbolId(selected.className), nullable: false },
    };
    lowerer.registerVar("this", receiver.sort);
  }

  const params: CoreParam[] = [];
  for (const p of selected.node.parameters) {
    if (!ts.isIdentifier(p.name)) continue;
    const pSort = mapTsTypeNode(p.type);
    const resolvedSort: MathSort = pSort.kind !== "Dyn" ? pSort : { kind: "Int" };
    params.push({ name: p.name.text, sort: resolvedSort });
    lowerer.registerVar(p.name.text, resolvedSort);
  }

  const returnSort = mapTsTypeNode(selected.node.type);
  const textScanner = extractTextScanner(sf, selected.node);
  const body = !textScanner && selected.node.body ? lowerer.lowerBlock(selected.node.body) : [];

  return {
    symbolId: asSymbolId(selected.qualifiedName),
    displayName: selected.qualifiedName,
    languageId: "typescript",
    span: selected.span,
    receiver,
    params,
    returnSort: returnSort.kind !== "Dyn" ? returnSort : { kind: "Int" },
    arithmeticProfile: {
      languageId: "typescript",
      intOverflowMode: "unbounded",
      divByZeroMode: "Exn",
    },
    classFields: selected.classFields,
    textScanner,
    explicitAssumptions: textScanner?.kind === "scanner" && textScanner.fileRead ? [READ_ASSUMPTION] : [],
    body,
  };
}
