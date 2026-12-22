import { emitScanner } from "./textScanner.js";
/**
 * Deterministic MFO → Anchor.lean / Check.lean emitter & content-addressed disk store.
 * Spec: cli-llm-lean-verification.md §2
 */

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type {
  CallRelationPlaceholder,
  GuardedTransitionClause,
  InductiveLoopRelation,
  MathFunctionObject,
  MathSort,
  SsaTerm,
} from "../extraction/mathIr.js";
import type { DeconstructedUnit } from "../extraction/pluginBoundary.js";

export interface ExpectedTheorem {
  readonly name: string;
  readonly obligation: string;
  readonly signature: string;
}

export interface FormalSpecInput {
  readonly pre?: string;
  readonly post: string;
}

export interface LeanAnchorArtifact {
  readonly anchorSource: string;
  readonly checkHarnessSource: string;
  readonly anchorSha256: string;
  /** Maps Anchor declaration/clause identifiers & MfoAssumptions.* → MFO.sourceMap keys */
  readonly provenanceIndex: Readonly<Record<string, string>>;
  readonly expectedTheorems?: readonly ExpectedTheorem[];
}

export interface MfoLeanAnchor {
  emit(
    unit: DeconstructedUnit,
    targetObligationIds: readonly string[],
    formalSpec?: FormalSpecInput
  ): LeanAnchorArtifact;
}

const LEAN_KEYWORDS = new Set([
  "def",
  "theorem",
  "lemma",
  "in",
  "let",
  "if",
  "then",
  "else",
  "match",
  "with",
  "where",
  "end",
  "structure",
  "inductive",
  "class",
  "instance",
  "by",
  "do",
  "fun",
  "forall",
  "exists",
  "return",
  "open",
  "import",
  "namespace",
  "section",
  "variable",
  "axiom",
  "Prop",
  "Type",
  "Sort",
  "true",
  "false",
  "have",
  "show",
  "from",
]);

export function leanIdent(raw: string): string {
  let clean = raw.replace(/[^A-Za-z0-9_]+/g, "_").replace(/^_+|_+$/g, "");
  if (!clean) clean = "v";
  if (/^[0-9]/.test(clean) || LEAN_KEYWORDS.has(clean)) {
    clean = `v_${clean}`;
  }
  return clean;
}

function sortToLean(sort: MathSort): string {
  switch (sort.kind) {
    case "Unit":
      return "Unit";
    case "Bool":
      return "Bool";
    case "Int":
    case "Real":
      return "Int";
    case "BitVec":
      return `BitVec ${sort.width}`;
    case "Float":
      return "Int";
    case "Str":
      return "String";
    case "Ref":
      return "ObjId";
    case "Seq":
      return `List (${sortToLean(sort.elem)})`;
    case "Map":
      return `(${sortToLean(sort.key)} → ${sortToLean(sort.value)})`;
    case "TypeParam":
      return leanIdent(sort.name);
    case "Dyn":
    default:
      return "Int";
  }
}

interface EmitCtx {
  readonly varMap: ReadonlyMap<string, string>;
  readonly calleeParamNames: ReadonlyMap<string, string>;
  readonly errorTags: ReadonlyMap<string, string>;
}

function collectTermFreeCalls(
  term: SsaTerm,
  retSyms: Map<string, MathSort>,
  exnSyms: Map<string, MathSort>
): void {
  if (term.kind === "App") {
    if (term.op === "call_ret" && term.args.length >= 2) {
      const last = term.args[term.args.length - 1]!;
      if (last.kind === "Sym") retSyms.set(last.symbol, last.sort);
    } else if (term.op === "call_exn" && term.args.length >= 2) {
      const last = term.args[term.args.length - 1]!;
      if (last.kind === "Sym") exnSyms.set(last.symbol, last.sort);
    }
    for (const a of term.args) collectTermFreeCalls(a, retSyms, exnSyms);
  } else if (term.kind === "Ite") {
    collectTermFreeCalls(term.cond, retSyms, exnSyms);
    collectTermFreeCalls(term.thenTerm, retSyms, exnSyms);
    collectTermFreeCalls(term.elseTerm, retSyms, exnSyms);
  } else if (term.kind === "Select") {
    collectTermFreeCalls(term.map, retSyms, exnSyms);
    collectTermFreeCalls(term.key, retSyms, exnSyms);
  } else if (term.kind === "Store") {
    collectTermFreeCalls(term.map, retSyms, exnSyms);
    collectTermFreeCalls(term.key, retSyms, exnSyms);
    collectTermFreeCalls(term.value, retSyms, exnSyms);
  }
}

function emitVal(term: SsaTerm, ctx: EmitCtx): string {
  switch (term.kind) {
    case "Const": {
      const v = term.value;
      if (typeof v === "boolean") return v ? "true" : "false";
      if (typeof v === "bigint") return v < 0n ? `(${v.toString()} : Int)` : `(${v.toString()} : Int)`;
      if (typeof v === "number") {
        const n = Math.trunc(v);
        return n < 0 ? `(${n} : Int)` : `(${n} : Int)`;
      }
      if (typeof v === "string") {
        const escaped = v.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
        return `"${escaped}"`;
      }
      return "()";
    }
    case "Sym": {
      const mapped = ctx.varMap.get(term.symbol);
      if (mapped) return mapped;
      if (term.symbol.includes(".")) {
        const parts = term.symbol.split(".");
        return parts.map((p, idx) => (idx === 0 ? p : leanIdent(p))).join(".");
      }
      return leanIdent(term.symbol);
    }
    case "Select":
      return `(Anchor.select ${emitVal(term.map, ctx)} ${emitVal(term.key, ctx)})`;
    case "Store":
      return `(Anchor.store ${emitVal(term.map, ctx)} ${emitVal(term.key, ctx)} ${emitVal(term.value, ctx)})`;
    case "Ite":
      return `(if ${emitProp(term.cond, ctx)} then ${emitVal(term.thenTerm, ctx)} else ${emitVal(term.elseTerm, ctx)})`;
    case "App": {
      const args = term.args;
      switch (term.op) {
        case "add":
          return `(${emitVal(args[0]!, ctx)} + ${emitVal(args[1]!, ctx)})`;
        case "sub":
          return `(${emitVal(args[0]!, ctx)} - ${emitVal(args[1]!, ctx)})`;
        case "mul":
          return `(${emitVal(args[0]!, ctx)} * ${emitVal(args[1]!, ctx)})`;
        case "div":
          return `(${emitVal(args[0]!, ctx)} / ${emitVal(args[1]!, ctx)})`;
        case "mod":
          return `(${emitVal(args[0]!, ctx)} % ${emitVal(args[1]!, ctx)})`;
        case "neg":
          return `(-${emitVal(args[0]!, ctx)})`;
        case "not":
          return `(!${emitVal(args[0]!, ctx)})`;
        case "len":
          return `((${emitVal(args[0]!, ctx)}.length : Int))`;
        case "seq_get":
          return `(Anchor.listGetD ${emitVal(args[0]!, ctx)} ${emitVal(args[1]!, ctx)})`;
        case "eq":
        case "ne":
        case "lt":
        case "le":
        case "gt":
        case "ge":
        case "and":
        case "or":
          return `(decide (${emitProp(term, ctx)}))`;
        default:
          return "(0 : Int)";
      }
    }
  }
}

function emitErr(term: SsaTerm, ctx: EmitCtx): string {
  if (term.kind === "Const" && typeof term.value === "string") {
    const ctor = ctx.errorTags.get(term.value);
    if (ctor) return `Err.${ctor}`;
    const escaped = term.value.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
    return `(Err.generic "${escaped}")`;
  }
  if (term.kind === "Sym") {
    return leanIdent(term.symbol);
  }
  return `(Err.generic "error")`;
}

function emitProp(term: SsaTerm, ctx: EmitCtx): string {
  if (term.kind === "Const") {
    return term.value === true ? "True" : "False";
  }
  if (term.kind === "App") {
    const args = term.args;
    switch (term.op) {
      case "and": {
        const l = emitProp(args[0]!, ctx);
        const r = emitProp(args[1]!, ctx);
        if (l === "True") return r;
        if (r === "True") return l;
        return `(${l} ∧ ${r})`;
      }
      case "or": {
        const l = emitProp(args[0]!, ctx);
        const r = emitProp(args[1]!, ctx);
        if (l === "False") return r;
        if (r === "False") return l;
        return `(${l} ∨ ${r})`;
      }
      case "not":
        return `(¬ ${emitProp(args[0]!, ctx)})`;
      case "eq":
        return `(${emitVal(args[0]!, ctx)} = ${emitVal(args[1]!, ctx)})`;
      case "ne":
        return `(${emitVal(args[0]!, ctx)} ≠ ${emitVal(args[1]!, ctx)})`;
      case "lt":
        return `(${emitVal(args[0]!, ctx)} < ${emitVal(args[1]!, ctx)})`;
      case "le":
        return `(${emitVal(args[0]!, ctx)} ≤ ${emitVal(args[1]!, ctx)})`;
      case "gt":
        return `(${emitVal(args[0]!, ctx)} > ${emitVal(args[1]!, ctx)})`;
      case "ge":
        return `(${emitVal(args[0]!, ctx)} ≥ ${emitVal(args[1]!, ctx)})`;
      case "call_ret": {
        const calleeRaw = args[0]?.kind === "Const" ? String(args[0].value) : "fn";
        const uName = ctx.calleeParamNames.get(calleeRaw) ?? `U_${leanIdent(calleeRaw)}`;
        const callArgs = args.slice(1, -1).map((a) => emitVal(a, ctx));
        const retTerm = args[args.length - 1]!;
        return `(${uName} ${callArgs.join(" ")} (Outcome.ret ${emitVal(retTerm, ctx)}))`;
      }
      case "call_exn": {
        const calleeRaw = args[0]?.kind === "Const" ? String(args[0].value) : "fn";
        const uName = ctx.calleeParamNames.get(calleeRaw) ?? `U_${leanIdent(calleeRaw)}`;
        const callArgs = args.slice(1, -1).map((a) => emitVal(a, ctx));
        const errTerm = args[args.length - 1]!;
        return `(${uName} ${callArgs.join(" ")} (Outcome.exn ${emitErr(errTerm, ctx)}))`;
      }
      default: {
        if (term.op.startsWith("havoc:")) {
          const nid = leanIdent(term.op.slice("havoc:".length));
          return `MfoAssumptions.havoc_${nid}`;
        }
        return "True";
      }
    }
  }
  return `(${emitVal(term, ctx)} = true)`;
}

function stripLoopMarkers(
  term: SsaTerm
): {
  cleaned: SsaTerm;
  loopStar?: { loopId: string; initArgs: readonly SsaTerm[] };
  loopExit?: { loopId: string; initArgs: readonly SsaTerm[] };
} {
  let loopStar: { loopId: string; initArgs: readonly SsaTerm[] } | undefined;
  let loopExit: { loopId: string; initArgs: readonly SsaTerm[] } | undefined;

  const walk = (t: SsaTerm): SsaTerm => {
    if (t.kind === "App" && t.op === "and") {
      const l = walk(t.args[0]!);
      const r = walk(t.args[1]!);
      if (l.kind === "Const" && l.value === true) return r;
      if (r.kind === "Const" && r.value === true) return l;
      return { kind: "App", op: "and", args: [l, r], sort: { kind: "Bool" } };
    }
    if (t.kind === "App" && t.op.startsWith("loop_star:")) {
      loopStar = { loopId: t.op.slice("loop_star:".length), initArgs: t.args.slice(0, -1) };
      return { kind: "Const", value: true, sort: { kind: "Bool" } };
    }
    if (t.kind === "App" && t.op.startsWith("loop_exit:")) {
      loopExit = { loopId: t.op.slice("loop_exit:".length), initArgs: t.args.slice(0, -1) };
      return { kind: "Const", value: true, sort: { kind: "Bool" } };
    }
    return t;
  };

  return { cleaned: walk(term), loopStar, loopExit };
}

function collectErrorTags(mfo: MathFunctionObject): Map<string, string> {
  const tags = new Map<string, string>();
  const register = (t: SsaTerm): void => {
    if (t.kind === "Const" && typeof t.value === "string") {
      const raw = t.value;
      const ctor = leanIdent(raw.charAt(0).toLowerCase() + raw.slice(1));
      if (!tags.has(raw) && ctor !== "generic" && ctor !== "callErr") {
        tags.set(raw, ctor);
      }
    }
  };
  for (const cl of mfo.behavior.transitions) {
    if (cl.outcome.channel === "Exn") register(cl.outcome.error);
  }
  for (const lp of mfo.behavior.loops) {
    for (const ae of lp.abruptExits) {
      if (ae.outcome.channel === "Exn") register(ae.outcome.error);
    }
  }
  return tags;
}

function collectFieldSorts(mfo: MathFunctionObject): Map<string, MathSort> {
  const map = new Map<string, MathSort>();
  const inspectTerm = (t: SsaTerm): void => {
    if (t.kind === "Select") {
      if (t.map.kind === "Sym" && t.map.symbol.startsWith("s0.")) {
        const fname = t.map.symbol.slice(3);
        if (!map.has(fname) || map.get(fname)?.kind === "Dyn") map.set(fname, t.sort);
      }
      inspectTerm(t.map);
      inspectTerm(t.key);
    } else if (t.kind === "Store") {
      inspectTerm(t.map);
      inspectTerm(t.key);
      inspectTerm(t.value);
    } else if (t.kind === "App") {
      for (const a of t.args) inspectTerm(a);
    } else if (t.kind === "Ite") {
      inspectTerm(t.cond);
      inspectTerm(t.thenTerm);
      inspectTerm(t.elseTerm);
    }
  };

  for (const cl of mfo.behavior.transitions) {
    inspectTerm(cl.pathCondition);
    if (cl.outcome.channel === "Ret") inspectTerm(cl.outcome.value);
    for (const [fname, upd] of Object.entries(cl.postStateUpdates)) {
      if (upd.sort.kind === "Map") {
        if (!map.has(fname) || map.get(fname)?.kind === "Dyn") map.set(fname, upd.sort.value);
      }
      inspectTerm(upd);
    }
  }
  for (const lp of mfo.behavior.loops) {
    inspectTerm(lp.continuationGuard);
    inspectTerm(lp.stepConstraint);
    inspectTerm(lp.normalExitConstraint);
    for (const cv of lp.carriedVars) {
      if (cv.sort.kind === "Map") {
        const fname = cv.preSym.replace(/^w\./, "");
        if (!map.has(fname) || map.get(fname)?.kind === "Dyn") map.set(fname, cv.sort.value);
      }
    }
  }
  for (const loc of [...mfo.frame.reads, ...mfo.frame.writes]) {
    if (loc.kind === "FieldRegion" && !map.has(String(loc.field))) {
      map.set(String(loc.field), { kind: "Int" });
    }
  }
  return map;
}

function buildUniqueCallees(
  calls: readonly CallRelationPlaceholder[]
): readonly { callee: string; uName: string; argSorts: readonly MathSort[]; retSort: MathSort }[] {
  const seen = new Map<
    string,
    { callee: string; uName: string; argSorts: readonly MathSort[]; retSort: MathSort }
  >();
  for (const c of calls) {
    const key = String(c.callee);
    if (!seen.has(key)) {
      seen.set(key, {
        callee: key,
        uName: `U_${leanIdent(key)}`,
        argSorts: c.argTerms.map((a) => a.sort),
        retSort: { kind: "Int" },
      });
    }
  }
  return Array.from(seen.values());
}

/**
 * Deterministic Lean 4 Anchor + Check harness emitter.
 * Produces compiling Lean 4.x code with SHA-256 content addressing.
 */
export class RealMfoLeanAnchor implements MfoLeanAnchor {
  emit(
    unit: DeconstructedUnit,
    targetObligationIds: readonly string[],
    formalSpec?: FormalSpecInput
  ): LeanAnchorArtifact {
    const mfo = unit.mfo;
    const scanner = mfo.textScanner;
    if (scanner?.kind === "unsupported") throw new Error(scanner.diagnostic);
    const symName = leanIdent(mfo.displayName);
    const obligations = new Set(targetObligationIds.length ? targetObligationIds : ["frame", "contract"]);
    // A caller selecting only "frame" must never silently bypass a supplied spec.
    if (formalSpec) obligations.add("contract");

    const provenanceIndex: Record<string, string> = {};
    const defKey = `def_${mfo.displayName.replace(/[^A-Za-z0-9_]/g, "_")}`;
    if (mfo.sourceMap[defKey]) {
      provenanceIndex[`R_${symName}`] = defKey;
    }

    const fieldSorts = collectFieldSorts(mfo);
    const allFields = Array.from(fieldSorts.keys()).sort();
    const writtenFields = new Set(
      mfo.frame.writes
        .filter((w): w is Extract<typeof w, { kind: "FieldRegion" }> => w.kind === "FieldRegion")
        .map((w) => String(w.field))
    );
    const readOnlyFields = allFields.filter((f) => !writtenFields.has(f));

    const errorTags = collectErrorTags(mfo);
    const uniqueCallees = buildUniqueCallees(mfo.behavior.calls);
    const calleeParamNames = new Map<string, string>(
      uniqueCallees.map((c) => [c.callee, c.uName])
    );

    // Input parameters list: receiver + params + callee relations
    const inputParamDecls: string[] = [];
    const inputParamNames: string[] = [];
    const varMap = new Map<string, string>();

    if (mfo.inputs.receiver) {
      const rName = leanIdent(mfo.inputs.receiver.sym);
      inputParamDecls.push(`(${rName} : ${sortToLean(mfo.inputs.receiver.sort)})`);
      inputParamNames.push(rName);
      varMap.set(mfo.inputs.receiver.sym, rName);
    }
    for (const p of mfo.inputs.params) {
      const pName = leanIdent(p.originalName);
      inputParamDecls.push(`(${pName} : ${sortToLean(p.sort)})`);
      inputParamNames.push(pName);
      varMap.set(p.sym, pName);
      varMap.set(p.originalName, pName);
    }

    if (scanner?.fileRead) {
      if (inputParamNames.includes("fileText")) throw new Error("Reserved scanner parameter fileText");
      inputParamDecls.push("(fileText : String)");
      inputParamNames.push("fileText");
    }
    const callParamDecls: string[] = [];
    const callParamNames: string[] = [];
    for (const c of uniqueCallees) {
      const argSig =
        c.argSorts.length > 0
          ? c.argSorts.map((s) => sortToLean(s)).join(" → ") + " → "
          : "";
      callParamDecls.push(
        `(${c.uName} : ${argSig}Outcome ${sortToLean(c.retSort)} Err → Prop)`
      );
      callParamNames.push(c.uName);
    }

    const allParamDecls = [...inputParamDecls, ...callParamDecls];
    const allParamNames = [...inputParamNames, ...callParamNames];
    const rawReturn = sortToLean(mfo.codomain.returnSort);
    const retLeanType = scanner ? `(${rawReturn})` : rawReturn;

    const ctx: EmitCtx = { varMap, calleeParamNames, errorTags };

    const lines: string[] = [];
    lines.push(`-- Auto-generated deterministic MFO Anchor for ${mfo.displayName}`);
    lines.push(`-- Schema version: ${mfo.schemaVersion}, Language: ${mfo.arithmeticProfile.languageId}`);
    lines.push(`namespace Anchor`);
    lines.push(``);
    lines.push(`abbrev ObjId := Nat`);
    lines.push(`def select {α : Type} (h : ObjId → α) (r : ObjId) : α := h r`);
    lines.push(`def store {α : Type} (h : ObjId → α) (r : ObjId) (v : α) (x : ObjId) : α :=`);
    lines.push(`  if x = r then v else h x`);
    lines.push(`def listGetD {α : Type} [Inhabited α] (xs : List α) (i : Int) : α :=`);
    lines.push(`  if 0 ≤ i then xs.getD i.toNat default else default`);
    lines.push(``);

    // Inductive Err
    lines.push(`inductive Err where`);
    lines.push(`  | generic (msg : String)`);
    lines.push(`  | callErr (code : Int)`);
    for (const [, ctor] of errorTags) {
      lines.push(`  | ${ctor}`);
    }
    lines.push(``);

    // Outcome
    lines.push(`inductive Outcome (Y E : Type) where`);
    lines.push(`  | ret (val : Y)`);
    lines.push(`  | exn (err : E)`);
    lines.push(`  | div`);
    lines.push(`  | unk (nodeId : String)`);
    lines.push(``);

    // State structure & FramePreserved
    lines.push(`structure State where`);
    if (allFields.length === 0) {
      lines.push(`  unit : Unit := ()`);
    } else {
      for (const f of allFields) {
        const fs = fieldSorts.get(f) ?? { kind: "Int" as const };
        lines.push(`  ${leanIdent(f)} : ObjId → ${sortToLean(fs)}`);
      }
    }
    lines.push(``);

    if (readOnlyFields.length === 0) {
      lines.push(`def FramePreserved (_s0 _s' : State) : Prop := True`);
    } else {
      const checks = readOnlyFields.map((f) => `s'.${leanIdent(f)} = s0.${leanIdent(f)}`);
      lines.push(`def FramePreserved (s0 s' : State) : Prop :=`);
      lines.push(`  ${checks.join(" ∧ ")}`);
    }
    lines.push(``);

    // MfoAssumptions (Class 2 axioms)
    const assumptionAxioms: string[] = [];
    // File contents are a quantified input. Never add an uninhabited premise to R.
    if (scanner?.fileRead) {
      lines.push("-- Conditional on successful UTF-8 read. fileText denotes the decoded contents.");
    } else if (mfo.soundness.explicitAssumptions.length > 0 || mfo.soundness.havocNodes.length > 0) {
      lines.push(`namespace MfoAssumptions`);
      for (const assumption of mfo.soundness.explicitAssumptions) {
        const axName = `assumed_${leanIdent(assumption)}`;
        lines.push(`-- [mfo_span: "${defKey}"]`);
        lines.push(`axiom ${axName} : Prop`);
        assumptionAxioms.push(`MfoAssumptions.${axName}`);
        provenanceIndex[`Anchor.MfoAssumptions.${axName}`] = defKey;
      }
      for (const h of mfo.soundness.havocNodes) {
        const axName = `havoc_${leanIdent(String(h.nodeId))}`;
        const spanKey = `havoc_${String(h.nodeId)}`;
        lines.push(`-- [mfo_span: "${spanKey}"]`);
        lines.push(`axiom ${axName} : Prop`);
        assumptionAxioms.push(`MfoAssumptions.${axName}`);
        provenanceIndex[`Anchor.MfoAssumptions.${axName}`] = spanKey;
      }
      lines.push(`end MfoAssumptions`);
      lines.push(``);
    }

    // Inductive loop structures & relations
    const loopInfoById = new Map<
      string,
      {
        readonly loop: InductiveLoopRelation;
        readonly stateName: string;
        readonly stepName: string;
        readonly starName: string;
        readonly exitName: string;
        readonly fieldNames: readonly string[];
      }
    >();

    for (const lp of mfo.behavior.loops) {
      const lid = leanIdent(String(lp.loopId));
      const stateName = `LoopState_${lid}`;
      const stepName = `Step_${lid}`;
      const starName = `LoopStar_${lid}`;
      const exitName = `Exit_norm_${lid}`;
      const spanKey = `loop_${String(lp.loopId)}`;
      provenanceIndex[stepName] = spanKey;
      provenanceIndex[starName] = spanKey;
      provenanceIndex[exitName] = spanKey;

      const fieldNames: string[] = [];
      lines.push(`-- [mfo_span: "${spanKey}"]`);
      lines.push(`structure ${stateName} where`);
      if (lp.carriedVars.length === 0) {
        lines.push(`  unit : Unit := ()`);
      } else {
        for (const cv of lp.carriedVars) {
          const fname = leanIdent(cv.preSym.replace(/^w\./, ""));
          fieldNames.push(fname);
          lines.push(`  ${fname} : ${sortToLean(cv.sort)}`);
        }
      }
      lines.push(``);

      // Step_<lid>
      const stepRetSyms = new Map<string, MathSort>();
      const stepExnSyms = new Map<string, MathSort>();
      collectTermFreeCalls(lp.stepConstraint, stepRetSyms, stepExnSyms);
      const stepBinds: string[] = [];
      for (const [sym, s] of stepRetSyms) stepBinds.push(`∃ ${leanIdent(sym)} : ${sortToLean(s)},`);
      for (const [sym] of stepExnSyms) stepBinds.push(`∃ ${leanIdent(sym)} : Err,`);

      const stepBody = `${stepBinds.join(" ")}${stepBinds.length > 0 ? " " : ""}${emitProp(lp.stepConstraint, ctx)}`;
      const declHeader = allParamDecls.length > 0 ? allParamDecls.join(" ") + " " : "";
      const appArgs = allParamNames.length > 0 ? allParamNames.join(" ") + " " : "";

      lines.push(`-- [mfo_span: "${spanKey}"]`);
      lines.push(`def ${stepName} ${declHeader}(w w' : ${stateName}) : Prop :=`);
      lines.push(`  ${stepBody}`);
      lines.push(``);

      // LoopStar_<lid>
      lines.push(`inductive ${starName} ${declHeader}: ${stateName} → ${stateName} → Prop where`);
      lines.push(`  | refl (w : ${stateName}) : ${starName} ${appArgs}w w`);
      lines.push(`  | tail (w1 w2 w3 : ${stateName}) :`);
      lines.push(`      ${starName} ${appArgs}w1 w2 →`);
      lines.push(`      ${stepName} ${appArgs}w2 w3 →`);
      lines.push(`      ${starName} ${appArgs}w1 w3`);
      lines.push(``);

      // Exit_norm_<lid>
      const exitRetSyms = new Map<string, MathSort>();
      const exitExnSyms = new Map<string, MathSort>();
      collectTermFreeCalls(lp.normalExitConstraint, exitRetSyms, exitExnSyms);
      const exitBinds: string[] = [];
      for (const [sym, s] of exitRetSyms) exitBinds.push(`∃ ${leanIdent(sym)} : ${sortToLean(s)},`);
      for (const [sym] of exitExnSyms) exitBinds.push(`∃ ${leanIdent(sym)} : Err,`);
      const exitProp = `${exitBinds.join(" ")}${exitBinds.length > 0 ? " " : ""}${emitProp(lp.normalExitConstraint, ctx)}`;

      lines.push(`def ${exitName} ${declHeader}(w w_out : ${stateName}) : Prop :=`);
      lines.push(`  (${exitProp}) ∧ w_out = w`);
      lines.push(``);

      loopInfoById.set(String(lp.loopId), {
        loop: lp,
        stateName,
        stepName,
        starName,
        exitName,
        fieldNames,
      });
    }

    // Optional pure functional helper for pure loop-free Ret-only functions
    const isPureFunc =
      allFields.length === 0 &&
      mfo.behavior.loops.length === 0 &&
      mfo.behavior.calls.length === 0 &&
      mfo.behavior.transitions.length > 0 &&
      mfo.behavior.transitions.every((t) => t.outcome.channel === "Ret") &&
      assumptionAxioms.length === 0;

    let pureExpression: string | undefined;
    if (isPureFunc) {
      const clauses = mfo.behavior.transitions;
      let expr =
        clauses[clauses.length - 1]!.outcome.channel === "Ret"
          ? emitVal(
              (clauses[clauses.length - 1]!.outcome as { channel: "Ret"; value: SsaTerm }).value,
              ctx
            )
          : "()";
      for (let idx = clauses.length - 2; idx >= 0; idx--) {
        const cl = clauses[idx]!;
        const val = emitVal((cl.outcome as { channel: "Ret"; value: SsaTerm }).value, ctx);
        const cond = emitProp(cl.pathCondition, ctx);
        expr = `(if ${cond} then ${val} else ${expr})`;
      }
      pureExpression = expr;
      lines.push(`def ${symName} ${inputParamDecls.join(" ")} : ${retLeanType} :=`);
      lines.push(`  ${expr}`);
      lines.push(``);
    }

    const scanCall = `scan_${symName} ${inputParamNames.join(" ")}`;
    if (scanner) {
      const args = inputParamNames.map((_, i) => `(v${i} : String)`).join(" ");
      lines.push(`def scan_${symName} ${args} : Outcome ${retLeanType} Err := Id.run do`);
      lines.push(emitScanner(scanner.statements), "");
    }

    // Canonical Transition Relation R_<sym>
    const clauseExprs: string[] = [];
    for (const cl of mfo.behavior.transitions) {
      const spanKey = `clause_${cl.clauseId}`;
      provenanceIndex[spanKey] = spanKey;
      clauseExprs.push(
        emitTransitionClause(cl, allFields, loopInfoById, allParamNames, ctx)
      );
    }

    const declHeader = allParamDecls.length > 0 ? allParamDecls.join(" ") + " " : "";
    const assumptionPrefix =
      assumptionAxioms.length > 0 ? `${assumptionAxioms.join(" ∧ ")} ∧ (\n  ` : "";
    const assumptionSuffix = assumptionAxioms.length > 0 ? "\n)" : "";

    lines.push(`-- Canonical Transition Relation R_${symName}`);
    lines.push(
      `def R_${symName} ${declHeader}(s0 : State) (o : Outcome ${retLeanType} Err) (s' : State) : Prop :=`
    );
    if (scanner) {
      lines.push(`  o = ${scanCall} ∧ s' = s0`);
    } else if (clauseExprs.length === 0) {
      lines.push(`  ${assumptionPrefix}s' = s0${assumptionSuffix}`);
    } else {
      lines.push(`  ${assumptionPrefix}${clauseExprs.join(" ∨\n  ")}${assumptionSuffix}`);
    }
    lines.push(``);
    lines.push(`end Anchor`);
    lines.push(``);

    const anchorSource = lines.join("\n");

    // Build trusted Check.lean harness & expectedTheorems
    const expectedTheorems: ExpectedTheorem[] = [];
    const checkLines: string[] = [];
    checkLines.push(`-- Auto-generated trusted Check.lean harness (do not edit)`);
    checkLines.push(`import Anchor`);
    checkLines.push(`import Proof`);
    checkLines.push(``);

    const qParamDecls = allParamDecls.map((d) => qualifyAnchorTypes(d));
    const qHeader = qParamDecls.length > 0 ? qParamDecls.join(" ") + " " : "";
    const qAppArgs = allParamNames.length > 0 ? allParamNames.join(" ") + " " : "";
    const qRetType = qualifyAnchorTypes(retLeanType);
    const rCall = `Anchor.R_${symName} ${qAppArgs}s0 o s'`;

    for (const ob of obligations) {
      if (ob === "frame") {
        const sig = `∀ ${qHeader}(s0 s' : Anchor.State) (o : Anchor.Outcome ${qRetType} Anchor.Err), ${rCall} → Anchor.FramePreserved s0 s'`;
        expectedTheorems.push({ name: "Proof.target_frame", obligation: "frame", signature: sig });
        checkLines.push(`theorem check_frame : ${sig} := @Proof.target_frame`);
        checkLines.push(`#print axioms Proof.target_frame`);
      } else if (ob === "contract") {
        let sig: string;
        if (formalSpec) {
          const pre = formalSpec.pre ? `(${formalSpec.pre}) → ` : "";
          sig = `∀ ${qHeader}(s0 s' : Anchor.State) (o : Anchor.Outcome ${qRetType} Anchor.Err), ${pre}${rCall} → (${formalSpec.post})`;
        } else if (scanner) {
          sig = `∀ ${qHeader}(s0 s' : Anchor.State) (o : Anchor.Outcome ${qRetType} Anchor.Err), ${rCall} → o = Anchor.${scanCall} ∧ s' = s0`;
        } else if (pureExpression !== undefined) {
          sig = `∀ ${qHeader}(s0 s' : Anchor.State) (o : Anchor.Outcome ${qRetType} Anchor.Err), ${rCall} → o = Anchor.Outcome.ret (${pureExpression}) ∧ s' = s0`;
        } else {
          sig = `∀ ${qHeader}(s0 s' : Anchor.State) (o : Anchor.Outcome ${qRetType} Anchor.Err), ${rCall} → ((∃ v, o = Anchor.Outcome.ret v) ∨ (∃ e, o = Anchor.Outcome.exn e))`;
        }
        expectedTheorems.push({
          name: "Proof.target_contract",
          obligation: "contract",
          signature: sig,
        });
        checkLines.push(`theorem check_contract : ${sig} := @Proof.target_contract`);
        checkLines.push(`#print axioms Proof.target_contract`);
      } else if (ob === "noUnhandledExn") {
        const sig = `∀ ${qHeader}(s0 s' : Anchor.State) (o : Anchor.Outcome ${qRetType} Anchor.Err), ${rCall} → ∀ e, o ≠ Anchor.Outcome.exn e`;
        expectedTheorems.push({
          name: "Proof.target_noUnhandledExn",
          obligation: "noUnhandledExn",
          signature: sig,
        });
        checkLines.push(`theorem check_noUnhandledExn : ${sig} := @Proof.target_noUnhandledExn`);
        checkLines.push(`#print axioms Proof.target_noUnhandledExn`);
      } else if (ob === "termination") {
        const sig = `∀ ${qHeader}(s0 s' : Anchor.State) (o : Anchor.Outcome ${qRetType} Anchor.Err), ${rCall} → o ≠ Anchor.Outcome.div`;
        expectedTheorems.push({
          name: "Proof.target_termination",
          obligation: "termination",
          signature: sig,
        });
        checkLines.push(`theorem check_termination : ${sig} := @Proof.target_termination`);
        checkLines.push(`#print axioms Proof.target_termination`);
      }
    }
    checkLines.push(``);

    const checkHarnessSource = checkLines.join("\n");
    const anchorSha256 = createHash("sha256")
      .update(anchorSource)
      .update("\n---CHECK---\n")
      .update(checkHarnessSource)
      .digest("hex");

    return {
      anchorSource,
      checkHarnessSource,
      anchorSha256,
      provenanceIndex,
      expectedTheorems,
    };
  }
}

function qualifyAnchorTypes(sigFragment: string): string {
  return sigFragment
    .replace(/\bObjId\b/g, "Anchor.ObjId")
    .replace(/\bOutcome\b/g, "Anchor.Outcome")
    .replace(/\bErr\b/g, "Anchor.Err")
    .replace(/\bState\b/g, "Anchor.State");
}

function emitTransitionClause(
  cl: GuardedTransitionClause,
  allFields: readonly string[],
  loopInfoById: ReadonlyMap<
    string,
    {
      readonly loop: InductiveLoopRelation;
      readonly stateName: string;
      readonly stepName: string;
      readonly starName: string;
      readonly exitName: string;
      readonly fieldNames: readonly string[];
    }
  >,
  allParamNames: readonly string[],
  ctx: EmitCtx
): string {
  const { cleaned, loopStar, loopExit } = stripLoopMarkers(cl.pathCondition);
  const appArgs = allParamNames.length > 0 ? allParamNames.join(" ") + " " : "";

  const quantifiers: string[] = [];
  const conjuncts: string[] = [];

  if (loopStar) {
    const info = loopInfoById.get(loopStar.loopId);
    if (info) {
      const w0Fields = info.fieldNames.map(
        (fn, i) => `${fn} := ${loopStar.initArgs[i] ? emitVal(loopStar.initArgs[i]!, ctx) : "0"}`
      );
      const w0Lit = info.fieldNames.length > 0 ? `{ ${w0Fields.join(", ")} }` : `{}`;
      quantifiers.push(`∃ w : ${info.stateName},`);
      conjuncts.push(`${info.starName} ${appArgs}${w0Lit} w`);
    }
  }

  if (loopExit) {
    const info = loopInfoById.get(loopExit.loopId);
    if (info) {
      const w0Fields = info.fieldNames.map(
        (fn, i) => `${fn} := ${loopExit.initArgs[i] ? emitVal(loopExit.initArgs[i]!, ctx) : "0"}`
      );
      const w0Lit = info.fieldNames.length > 0 ? `{ ${w0Fields.join(", ")} }` : `{}`;
      const wOutVar = `w_out_${leanIdent(loopExit.loopId)}`;
      quantifiers.push(`∃ w ${wOutVar} : ${info.stateName},`);
      conjuncts.push(`${info.starName} ${appArgs}${w0Lit} w`);
      conjuncts.push(`${info.exitName} ${appArgs}w ${wOutVar}`);
    }
  }

  // Existentially quantify any call-result / call-error symbols in the clause
  const retSyms = new Map<string, MathSort>();
  const exnSyms = new Map<string, MathSort>();
  collectTermFreeCalls(cleaned, retSyms, exnSyms);
  for (const [sym, s] of retSyms) quantifiers.push(`∃ ${leanIdent(sym)} : ${sortToLean(s)},`);
  for (const [sym] of exnSyms) quantifiers.push(`∃ ${leanIdent(sym)} : Err,`);

  const condProp = emitProp(cleaned, ctx);
  if (condProp !== "True") conjuncts.push(condProp);

  // Outcome constraint
  if (cl.outcome.channel === "Ret") {
    conjuncts.push(`o = Outcome.ret ${emitVal(cl.outcome.value, ctx)}`);
  } else if (cl.outcome.channel === "Exn") {
    conjuncts.push(`o = Outcome.exn ${emitErr(cl.outcome.error, ctx)}`);
  } else if (cl.outcome.channel === "Div") {
    conjuncts.push(`o = Outcome.div`);
  } else {
    conjuncts.push(`o = Outcome.unk "${String(cl.outcome.nodeId)}"`);
  }

  // State update constraint
  if (allFields.length === 0) {
    conjuncts.push(`s' = s0`);
  } else {
    const modified: string[] = [];
    for (const f of allFields) {
      const upd = cl.postStateUpdates[f];
      const rhs = upd ? emitVal(upd, ctx) : `s0.${leanIdent(f)}`;
      if (rhs !== `s0.${leanIdent(f)}`) {
        modified.push(`${leanIdent(f)} := ${rhs}`);
      }
    }
    if (modified.length === 0) {
      conjuncts.push(`s' = s0`);
    } else {
      conjuncts.push(`s' = { s0 with ${modified.join(", ")} }`);
    }
  }

  const body = conjuncts.join(" ∧ ");
  const prefix = quantifiers.length > 0 ? `${quantifiers.join(" ")} ` : "";
  return `-- [mfo_span: "clause_${cl.clauseId}"]\n  (${prefix}${body})`;
}

/**
 * Content-addressed anchor persistence store (`.verifier/anchors/<hex>.json`).
 * Enables cross-process `lean-verify anchor` → `lean-verify check` invocations.
 */
export interface PersistedAnchorRecord {
  readonly anchorId: string;
  readonly artifact: LeanAnchorArtifact;
  readonly mfo: MathFunctionObject;
}

export class DiskAnchorStore {
  private readonly memory = new Map<string, PersistedAnchorRecord>();

  constructor(private readonly baseDir?: string) {}

  private resolveDir(): string {
    if (this.baseDir) return this.baseDir;
    if (process.env.VERIFIER_ANCHOR_DIR) return process.env.VERIFIER_ANCHOR_DIR;
    return join(process.cwd(), ".verifier", "anchors");
  }

  private filePathFor(anchorId: string): string {
    const hex = anchorId.replace(/^sha256:/, "").replace(/[^a-f0-9]/gi, "");
    return join(this.resolveDir(), `${hex}.json`);
  }

  public save(record: PersistedAnchorRecord): void {
    this.memory.set(record.anchorId, record);
    try {
      const dir = this.resolveDir();
      mkdirSync(dir, { recursive: true });
      const json = JSON.stringify(
        record,
        (_, value: unknown) => (typeof value === "bigint" ? Number(value) : value),
        2
      );
      writeFileSync(this.filePathFor(record.anchorId), json, "utf8");
    } catch {
      // Non-fatal if read-only workspace; in-memory record remains available
    }
  }

  public load(anchorId: string): PersistedAnchorRecord | undefined {
    const hit = this.memory.get(anchorId);
    if (hit) return hit;
    try {
      const fp = this.filePathFor(anchorId);
      if (!existsSync(fp)) return undefined;
      const parsed = JSON.parse(readFileSync(fp, "utf8")) as PersistedAnchorRecord;
      this.memory.set(anchorId, parsed);
      return parsed;
    } catch {
      return undefined;
    }
  }
}

/**
 * Kept for backwards compatibility with scaffold tests.
 */
export class StubMfoLeanAnchor implements MfoLeanAnchor {
  emit(unit: DeconstructedUnit, targetObligationIds: readonly string[]): LeanAnchorArtifact {
    return new RealMfoLeanAnchor().emit(unit, targetObligationIds);
  }
}
