/**
 * Mathematical Function Object (MFO) and algebraic IR types.
 * Spec: Project docs/mathematical-function-model.md §4.3
 */

export type SymbolId = string & { readonly __brand: "SymbolId" };
export type NodeId = string & { readonly __brand: "NodeId" };

export function asSymbolId(id: string): SymbolId {
  return id as SymbolId;
}

export function asNodeId(id: string): NodeId {
  return id as NodeId;
}

export interface SourceSpan {
  readonly uri: string;
  readonly startLine: number;
  readonly startColumn: number;
  readonly endLine: number;
  readonly endColumn: number;
}

export type MathSort =
  | { readonly kind: "Unit" }
  | { readonly kind: "Bool" }
  | { readonly kind: "Int" }
  | { readonly kind: "Real" }
  | { readonly kind: "BitVec"; readonly width: number; readonly signed: boolean }
  | { readonly kind: "Float"; readonly expBits: number; readonly sigBits: number }
  | { readonly kind: "Str" }
  | { readonly kind: "Ref"; readonly targetType: SymbolId; readonly nullable: boolean }
  | { readonly kind: "Seq"; readonly elem: MathSort }
  | { readonly kind: "Map"; readonly key: MathSort; readonly value: MathSort }
  | {
      readonly kind: "Prod";
      readonly fields: readonly { readonly name: string; readonly sort: MathSort }[];
    }
  | {
      readonly kind: "Sum";
      readonly variants: readonly { readonly tag: string; readonly sort: MathSort }[];
    }
  | { readonly kind: "TypeParam"; readonly name: string }
  | { readonly kind: "Dyn"; readonly hint?: string };

export interface ArithmeticProfile {
  readonly languageId: string;
  readonly intOverflowMode: "unbounded" | "wrap" | "trap" | "ub";
  readonly divByZeroMode: "Exn" | "IEEE" | "ub";
}

export type HavocReason =
  | "DynamicCodeExec"
  | "Reflection"
  | "RawPointerOrUnsafe"
  | "UnmodeledAsyncYield"
  | "SyntaxErrorNode"
  | "UnsupportedConstruct";

export type StateLocation =
  | { readonly kind: "FieldRegion"; readonly field: SymbolId; readonly baseRef?: string }
  | { readonly kind: "GlobalVar"; readonly symbol: SymbolId }
  | { readonly kind: "CapturedCell"; readonly name: string }
  | { readonly kind: "DynamicHeap" };

export interface StateFrame {
  readonly reads: readonly StateLocation[];
  readonly writes: readonly StateLocation[];
  readonly allocations: readonly SymbolId[];
}

export type EffectChannel = "IO" | "Net" | "FS" | "Clock" | "Rand" | "Sync" | "FFI";

export type SsaTerm =
  | { readonly kind: "Sym"; readonly symbol: string; readonly sort: MathSort }
  | { readonly kind: "Const"; readonly value: string | number | bigint | boolean | null; readonly sort: MathSort }
  | { readonly kind: "App"; readonly op: string; readonly args: readonly SsaTerm[]; readonly sort: MathSort }
  | {
      readonly kind: "Ite";
      readonly cond: SsaTerm;
      readonly thenTerm: SsaTerm;
      readonly elseTerm: SsaTerm;
      readonly sort: MathSort;
    }
  | { readonly kind: "Select"; readonly map: SsaTerm; readonly key: SsaTerm; readonly sort: MathSort }
  | {
      readonly kind: "Store";
      readonly map: SsaTerm;
      readonly key: SsaTerm;
      readonly value: SsaTerm;
      readonly sort: MathSort;
    };

export type OutcomeTerm =
  | { readonly channel: "Ret"; readonly value: SsaTerm }
  | { readonly channel: "Exn"; readonly error: SsaTerm }
  | { readonly channel: "Div" }
  | { readonly channel: "Unk"; readonly reason: HavocReason; readonly nodeId: NodeId };

export interface CallRelationPlaceholder {
  readonly callId: NodeId;
  readonly callee: SymbolId | "DynamicTarget";
  readonly argTerms: readonly SsaTerm[];
  readonly preStateVersion: Readonly<Record<string, SsaTerm>>;
  readonly postStateSymbols: Readonly<Record<string, string>>;
  readonly outcomeSymbol: string;
  readonly provisionalWrites: readonly StateLocation[];
  readonly span: SourceSpan;
}

export interface GuardedTransitionClause {
  readonly clauseId: string;
  readonly pathCondition: SsaTerm;
  readonly outcome: OutcomeTerm;
  readonly postStateUpdates: Readonly<Record<string, SsaTerm>>;
  readonly effects: readonly {
    readonly channel: EffectChannel;
    readonly op: string;
    readonly args: readonly SsaTerm[];
    readonly resultSym: string;
  }[];
  readonly contributingSpans: readonly SourceSpan[];
}

export interface InductiveLoopRelation {
  readonly loopId: NodeId;
  readonly carriedVars: readonly {
    readonly preSym: string;
    readonly postSym: string;
    readonly sort: MathSort;
  }[];
  readonly continuationGuard: SsaTerm;
  readonly stepConstraint: SsaTerm;
  readonly normalExitConstraint: SsaTerm;
  readonly abruptExits: readonly GuardedTransitionClause[];
  readonly callsInBody: readonly CallRelationPlaceholder[];
  readonly invariantSlot?: SsaTerm;
  readonly rankingVariantSlot?: SsaTerm;
  readonly span: SourceSpan;
}

export interface SoundnessEnvelope {
  readonly grade: "Exact" | "SoundOverApprox" | "PartialAssumed" | "Unsupported";
  readonly havocNodes: readonly {
    readonly nodeId: NodeId;
    readonly reason: HavocReason;
    readonly span: SourceSpan;
  }[];
  readonly explicitAssumptions: readonly string[];
}

export interface MathFunctionObject {
  readonly textScanner?: import("./textScanner.js").TextScanner;
  readonly schemaVersion: "1.0";
  readonly symbolId: SymbolId;
  readonly displayName: string;
  readonly typeParams: readonly string[];
  readonly arithmeticProfile: ArithmeticProfile;
  readonly inputs: {
    readonly receiver?: { readonly sym: string; readonly sort: MathSort };
    readonly params: readonly {
      readonly sym: string;
      readonly originalName: string;
      readonly sort: MathSort;
    }[];
    readonly captures: readonly {
      readonly sym: string;
      readonly mutable: boolean;
      readonly sort: MathSort;
    }[];
  };
  readonly frame: StateFrame;
  readonly codomain: {
    readonly returnSort: MathSort;
    readonly exceptionSort: MathSort;
    readonly mayDiverge: boolean;
  };
  readonly behavior: {
    readonly ssaBindings: readonly {
      readonly sym: string;
      readonly expr: SsaTerm;
      readonly span?: SourceSpan;
    }[];
    readonly loops: readonly InductiveLoopRelation[];
    readonly calls: readonly CallRelationPlaceholder[];
    readonly transitions: readonly GuardedTransitionClause[];
  };
  readonly soundness: SoundnessEnvelope;
  readonly sourceMap: Readonly<Record<string, SourceSpan>>;
}
