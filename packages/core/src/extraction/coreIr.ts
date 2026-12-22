/**
 * Normalized language-independent Core calculus (CoreIR).
 * Spec: Project docs/mathematical-function-model.md §4.3
 */

import type {
  ArithmeticProfile,
  EffectChannel,
  HavocReason,
  MathSort,
  NodeId,
  SourceSpan,
  SymbolId,
} from "./mathIr.js";

export type CoreBinOp =
  | "add"
  | "sub"
  | "mul"
  | "div"
  | "mod"
  | "eq"
  | "ne"
  | "lt"
  | "le"
  | "gt"
  | "ge"
  | "and"
  | "or"
  | "bitand"
  | "bitor"
  | "bitxor"
  | "shl"
  | "shr";

export type CoreExpr =
  | {
      readonly kind: "Lit";
      readonly value: string | number | bigint | boolean | null;
      readonly sort: MathSort;
    }
  | { readonly kind: "Var"; readonly name: string; readonly sort: MathSort }
  | {
      readonly kind: "Unary";
      readonly op: "not" | "neg" | "bitnot" | "len";
      readonly arg: CoreExpr;
      readonly sort: MathSort;
    }
  | {
      readonly kind: "Binary";
      readonly op: CoreBinOp;
      readonly left: CoreExpr;
      readonly right: CoreExpr;
      readonly sort: MathSort;
    }
  | {
      readonly kind: "FieldRead";
      readonly base: CoreExpr;
      readonly field: SymbolId;
      readonly sort: MathSort;
    }
  | {
      readonly kind: "SeqIndex";
      readonly seq: CoreExpr;
      readonly index: CoreExpr;
      readonly sort: MathSort;
    }
  | {
      readonly kind: "Alloc";
      readonly typeId: SymbolId;
      readonly fields: Readonly<Record<string, CoreExpr>>;
      readonly sort: MathSort;
    }
  | {
      readonly kind: "Ite";
      readonly cond: CoreExpr;
      readonly thenExpr: CoreExpr;
      readonly elseExpr: CoreExpr;
      readonly sort: MathSort;
    }
  | {
      readonly kind: "CallExpr";
      readonly callee: SymbolId;
      readonly args: readonly CoreExpr[];
      readonly sort: MathSort;
    };

export type CoreStmt =
  | {
      readonly id: NodeId;
      readonly span: SourceSpan;
      readonly kind: "Let";
      readonly name: string;
      readonly sort: MathSort;
      readonly init: CoreExpr;
    }
  | {
      readonly id: NodeId;
      readonly span: SourceSpan;
      readonly kind: "Assign";
      readonly target: string;
      readonly value: CoreExpr;
    }
  | {
      readonly id: NodeId;
      readonly span: SourceSpan;
      readonly kind: "FieldWrite";
      readonly base: CoreExpr;
      readonly field: SymbolId;
      readonly value: CoreExpr;
    }
  | {
      readonly id: NodeId;
      readonly span: SourceSpan;
      readonly kind: "If";
      readonly cond: CoreExpr;
      readonly thenBody: readonly CoreStmt[];
      readonly elseBody: readonly CoreStmt[];
    }
  | {
      readonly id: NodeId;
      readonly span: SourceSpan;
      readonly kind: "Loop";
      readonly loopKind?: "while" | "forOf" | "for";
      readonly cond?: CoreExpr;
      readonly iterVar?: string;
      readonly iterSeq?: CoreExpr;
      readonly iterElemSort?: MathSort;
      readonly init?: readonly CoreStmt[];
      readonly update?: readonly CoreStmt[];
      readonly body: readonly CoreStmt[];
    }
  | { readonly id: NodeId; readonly span: SourceSpan; readonly kind: "Break" }
  | { readonly id: NodeId; readonly span: SourceSpan; readonly kind: "Continue" }
  | {
      readonly id: NodeId;
      readonly span: SourceSpan;
      readonly kind: "Return";
      readonly value: CoreExpr;
    }
  | {
      readonly id: NodeId;
      readonly span: SourceSpan;
      readonly kind: "Raise";
      readonly error: CoreExpr;
    }
  | {
      readonly id: NodeId;
      readonly span: SourceSpan;
      readonly kind: "TryCatch";
      readonly body: readonly CoreStmt[];
      readonly errVar: string;
      readonly errSort: MathSort;
      readonly handler: readonly CoreStmt[];
    }
  | {
      readonly id: NodeId;
      readonly span: SourceSpan;
      readonly kind: "Call";
      readonly lhs?: string;
      readonly callee: SymbolId | CoreExpr;
      readonly args: readonly CoreExpr[];
      readonly effectHint?: EffectChannel[];
    }
  | {
      readonly id: NodeId;
      readonly span: SourceSpan;
      readonly kind: "OpaqueHavoc";
      readonly reason: HavocReason;
      readonly rawText: string;
      readonly havocVars: readonly string[];
      readonly havocHeap: "none" | "receiver" | "all";
      readonly mayRaise: boolean;
    };

export interface CoreParam {
  readonly name: string;
  readonly sort: MathSort;
}

export interface CoreFieldDecl {
  readonly name: string;
  readonly sort: MathSort;
  readonly isReadonly?: boolean;
}

/** A callable unit lowered to CoreIR before GSSA/MFO math lowering. */
export interface CoreCallableUnit {
  readonly textScanner?: import("./textScanner.js").TextScanner;
  readonly symbolId: SymbolId;
  readonly displayName: string;
  readonly languageId: string;
  readonly span: SourceSpan;
  readonly receiver?: CoreParam;
  readonly params?: readonly CoreParam[];
  readonly returnSort?: MathSort;
  readonly arithmeticProfile?: ArithmeticProfile;
  readonly classFields?: readonly CoreFieldDecl[];
  readonly explicitAssumptions?: readonly string[];
  readonly body: readonly CoreStmt[];
}
