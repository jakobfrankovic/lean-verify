/**
 * Stage 3: CoreIR → Mathematical Function Object (MFO) lowering engine.
 * Performs split-store GSSA lowering, path-condition splitting, inductive loop
 * extraction, call placeholders, frame inference, and sourceMap provenance.
 *
 * Spec: mathematical-function-model.md §3–§4
 */

import type { CoreCallableUnit, CoreExpr, CoreStmt } from "./coreIr.js";
import {
  asNodeId,
  asSymbolId,
  type CallRelationPlaceholder,
  type GuardedTransitionClause,
  type HavocReason,
  type InductiveLoopRelation,
  type MathFunctionObject,
  type MathSort,
  type NodeId,
  type OutcomeTerm,
  type SoundnessEnvelope,
  type SourceSpan,
  type SsaTerm,
  type StateLocation,
} from "./mathIr.js";

const BOOL_SORT: MathSort = { kind: "Bool" };
const INT_SORT: MathSort = { kind: "Int" };
const UNIT_SORT: MathSort = { kind: "Unit" };
const STR_SORT: MathSort = { kind: "Str" };
const OBJ_REF_SORT: MathSort = { kind: "Ref", targetType: asSymbolId("Obj"), nullable: false };

function constBool(v: boolean): SsaTerm {
  return { kind: "Const", value: v, sort: BOOL_SORT };
}

function andTerms(a: SsaTerm, b: SsaTerm): SsaTerm {
  if (a.kind === "Const" && a.value === true) return b;
  if (b.kind === "Const" && b.value === true) return a;
  if ((a.kind === "Const" && a.value === false) || (b.kind === "Const" && b.value === false)) {
    return constBool(false);
  }
  return { kind: "App", op: "and", args: [a, b], sort: BOOL_SORT };
}

function orTerms(a: SsaTerm, b: SsaTerm): SsaTerm {
  if (a.kind === "Const" && a.value === false) return b;
  if (b.kind === "Const" && b.value === false) return a;
  if ((a.kind === "Const" && a.value === true) || (b.kind === "Const" && b.value === true)) {
    return constBool(true);
  }
  return { kind: "App", op: "or", args: [a, b], sort: BOOL_SORT };
}

function notTerm(a: SsaTerm): SsaTerm {
  if (a.kind === "Const" && typeof a.value === "boolean") return constBool(!a.value);
  return { kind: "App", op: "not", args: [a], sort: BOOL_SORT };
}

function eqTerm(a: SsaTerm, b: SsaTerm): SsaTerm {
  return { kind: "App", op: "eq", args: [a, b], sort: BOOL_SORT };
}

interface SymState {
  env: Map<string, SsaTerm>;
  heaps: Map<string, SsaTerm>; // fieldName -> current map term
  pathCond: SsaTerm;
  spans: SourceSpan[];
}

function cloneState(st: SymState): SymState {
  return {
    env: new Map(st.env),
    heaps: new Map(st.heaps),
    pathCond: st.pathCond,
    spans: [...st.spans],
  };
}

interface ExecResult {
  normal: SymState[];
  returns: { state: SymState; value: SsaTerm }[];
  raises: { state: SymState; error: SsaTerm }[];
  breaks: SymState[];
  continues: SymState[];
}

function emptyExec(): ExecResult {
  return { normal: [], returns: [], raises: [], breaks: [], continues: [] };
}

function mergeExec(a: ExecResult, b: ExecResult): ExecResult {
  return {
    normal: [...a.normal, ...b.normal],
    returns: [...a.returns, ...b.returns],
    raises: [...a.raises, ...b.raises],
    breaks: [...a.breaks, ...b.breaks],
    continues: [...a.continues, ...b.continues],
  };
}

function collectMutatedInStmts(
  stmts: readonly CoreStmt[],
  mutatedVars: Set<string>,
  mutatedFields: Set<string>,
  varSorts: Map<string, MathSort>,
  fieldSorts: Map<string, MathSort>
): void {
  for (const s of stmts) {
    switch (s.kind) {
      case "Assign":
        mutatedVars.add(s.target);
        if (!varSorts.has(s.target) && s.value.sort.kind !== "Dyn") {
          varSorts.set(s.target, s.value.sort);
        }
        break;
      case "FieldWrite":
        mutatedFields.add(String(s.field));
        if (!fieldSorts.has(String(s.field)) && s.value.sort.kind !== "Dyn") {
          fieldSorts.set(String(s.field), s.value.sort);
        }
        break;
      case "If":
        collectMutatedInStmts(s.thenBody, mutatedVars, mutatedFields, varSorts, fieldSorts);
        collectMutatedInStmts(s.elseBody, mutatedVars, mutatedFields, varSorts, fieldSorts);
        break;
      case "Loop":
        collectMutatedInStmts(s.body, mutatedVars, mutatedFields, varSorts, fieldSorts);
        break;
      case "TryCatch":
        collectMutatedInStmts(s.body, mutatedVars, mutatedFields, varSorts, fieldSorts);
        collectMutatedInStmts(s.handler, mutatedVars, mutatedFields, varSorts, fieldSorts);
        break;
      default:
        break;
    }
  }
}

function collectReadsWrites(
  stmts: readonly CoreStmt[],
  reads: Map<string, MathSort>,
  writes: Map<string, MathSort>
): void {
  const visitExpr = (e: CoreExpr): void => {
    switch (e.kind) {
      case "FieldRead":
        if (!reads.has(String(e.field)) || reads.get(String(e.field))?.kind === "Dyn") {
          reads.set(String(e.field), e.sort);
        }
        visitExpr(e.base);
        break;
      case "Unary":
        visitExpr(e.arg);
        break;
      case "Binary":
        visitExpr(e.left);
        visitExpr(e.right);
        break;
      case "SeqIndex":
        visitExpr(e.seq);
        visitExpr(e.index);
        break;
      case "Ite":
        visitExpr(e.cond);
        visitExpr(e.thenExpr);
        visitExpr(e.elseExpr);
        break;
      case "CallExpr":
        for (const a of e.args) visitExpr(a);
        break;
      case "Alloc":
        for (const v of Object.values(e.fields)) visitExpr(v);
        break;
      default:
        break;
    }
  };

  for (const s of stmts) {
    switch (s.kind) {
      case "Let":
        visitExpr(s.init);
        break;
      case "Assign":
        visitExpr(s.value);
        break;
      case "FieldWrite": {
        const fname = String(s.field);
        if (!writes.has(fname) || writes.get(fname)?.kind === "Dyn") {
          writes.set(fname, s.value.sort);
        }
        visitExpr(s.base);
        visitExpr(s.value);
        break;
      }
      case "If":
        visitExpr(s.cond);
        collectReadsWrites(s.thenBody, reads, writes);
        collectReadsWrites(s.elseBody, reads, writes);
        break;
      case "Loop":
        if (s.cond) visitExpr(s.cond);
        if (s.iterSeq) visitExpr(s.iterSeq);
        if (s.init) collectReadsWrites(s.init, reads, writes);
        collectReadsWrites(s.body, reads, writes);
        break;
      case "Return":
        visitExpr(s.value);
        break;
      case "Raise":
        visitExpr(s.error);
        break;
      case "TryCatch":
        collectReadsWrites(s.body, reads, writes);
        collectReadsWrites(s.handler, reads, writes);
        break;
      case "Call":
        for (const a of s.args) visitExpr(a);
        break;
      default:
        break;
    }
  }
}

export function lowerCoreToMfo(unit: CoreCallableUnit): MathFunctionObject {
  const readsMap = new Map<string, MathSort>();
  const writesMap = new Map<string, MathSort>();
  const fieldSorts = new Map<string, MathSort>();
  for (const cf of unit.classFields ?? []) {
    fieldSorts.set(cf.name, cf.sort);
  }
  collectReadsWrites(unit.body, readsMap, writesMap);
  for (const [k, v] of readsMap) {
    if (!fieldSorts.has(k) || fieldSorts.get(k)?.kind === "Dyn") fieldSorts.set(k, v);
  }
  for (const [k, v] of writesMap) {
    if (!fieldSorts.has(k) || fieldSorts.get(k)?.kind === "Dyn") fieldSorts.set(k, v);
  }

  const allFieldNames = Array.from(new Set([...readsMap.keys(), ...writesMap.keys()])).sort();
  const varSorts = new Map<string, MathSort>();

  // Build inputs: receiver is x0 if present, params are x1..xn (or x0..x_{n-1} for free functions)
  const receiverInput = unit.receiver
    ? { sym: "x0", sort: unit.receiver.sort }
    : undefined;
  const paramOffset = receiverInput ? 1 : 0;
  const paramInputs = (unit.params ?? []).map((p, idx) => ({
    sym: `x${idx + paramOffset}`,
    originalName: p.name,
    sort: p.sort,
  }));

  const initEnv = new Map<string, SsaTerm>();
  if (unit.receiver && receiverInput) {
    initEnv.set(unit.receiver.name, { kind: "Sym", symbol: receiverInput.sym, sort: receiverInput.sort });
    varSorts.set(unit.receiver.name, receiverInput.sort);
  }
  for (const p of paramInputs) {
    initEnv.set(p.originalName, { kind: "Sym", symbol: p.sym, sort: p.sort });
    varSorts.set(p.originalName, p.sort);
  }

  const initHeaps = new Map<string, SsaTerm>();
  for (const f of allFieldNames) {
    const fSort = fieldSorts.get(f) ?? INT_SORT;
    initHeaps.set(f, {
      kind: "Sym",
      symbol: `s0.${f}`,
      sort: { kind: "Map", key: OBJ_REF_SORT, value: fSort },
    });
  }

  const ssaBindings: { readonly sym: string; readonly expr: SsaTerm; readonly span?: SourceSpan }[] = [];
  const loops: InductiveLoopRelation[] = [];
  const calls: CallRelationPlaceholder[] = [];
  const havocNodes: { readonly nodeId: NodeId; readonly reason: HavocReason; readonly span: SourceSpan }[] = [];
  const sourceMap: Record<string, SourceSpan> = {
    [`def_${unit.displayName.replace(/[^A-Za-z0-9_]/g, "_")}`]: unit.span,
  };
  let callCounter = 0;
  let loopCounter = 0;

  const evalExpr = (expr: CoreExpr, st: SymState): SsaTerm => {
    switch (expr.kind) {
      case "Lit":
        return { kind: "Const", value: expr.value, sort: expr.sort };
      case "Var":
        return st.env.get(expr.name) ?? { kind: "Sym", symbol: expr.name, sort: expr.sort };
      case "Unary":
        return {
          kind: "App",
          op: expr.op,
          args: [evalExpr(expr.arg, st)],
          sort: expr.sort,
        };
      case "Binary":
        return {
          kind: "App",
          op: expr.op,
          args: [evalExpr(expr.left, st), evalExpr(expr.right, st)],
          sort: expr.sort,
        };
      case "FieldRead": {
        const fname = String(expr.field);
        const fSort = fieldSorts.get(fname) ?? expr.sort;
        const mapTerm = st.heaps.get(fname) ?? {
          kind: "Sym",
          symbol: `s0.${fname}`,
          sort: { kind: "Map", key: OBJ_REF_SORT, value: fSort },
        };
        return {
          kind: "Select",
          map: mapTerm,
          key: evalExpr(expr.base, st),
          sort: fSort,
        };
      }
      case "SeqIndex":
        return {
          kind: "App",
          op: "seq_get",
          args: [evalExpr(expr.seq, st), evalExpr(expr.index, st)],
          sort: expr.sort,
        };
      case "Ite":
        return {
          kind: "Ite",
          cond: evalExpr(expr.cond, st),
          thenTerm: evalExpr(expr.thenExpr, st),
          elseTerm: evalExpr(expr.elseExpr, st),
          sort: expr.sort,
        };
      case "CallExpr":
        return {
          kind: "App",
          op: `call:${String(expr.callee)}`,
          args: expr.args.map((a) => evalExpr(a, st)),
          sort: expr.sort,
        };
      case "Alloc":
        return { kind: "Sym", symbol: `alloc_${String(expr.typeId)}`, sort: expr.sort };
    }
  };

  const execStmts = (
    stmts: readonly CoreStmt[],
    startStates: SymState[],
    insideLoopCalls?: CallRelationPlaceholder[]
  ): ExecResult => {
    let active = startStates;
    const acc = emptyExec();

    for (const stmt of stmts) {
      if (active.length === 0) break;
      const nextActive: SymState[] = [];

      for (const st of active) {
        switch (stmt.kind) {
          case "Let": {
            const val = evalExpr(stmt.init, st);
            const next = cloneState(st);
            next.env.set(stmt.name, val);
            next.spans.push(stmt.span);
            varSorts.set(stmt.name, stmt.sort.kind !== "Dyn" ? stmt.sort : val.sort);
            ssaBindings.push({ sym: stmt.name, expr: val, span: stmt.span });
            nextActive.push(next);
            break;
          }
          case "Assign": {
            const val = evalExpr(stmt.value, st);
            const next = cloneState(st);
            next.env.set(stmt.target, val);
            next.spans.push(stmt.span);
            nextActive.push(next);
            break;
          }
          case "FieldWrite": {
            const fname = String(stmt.field);
            const fSort = fieldSorts.get(fname) ?? stmt.value.sort;
            const base = evalExpr(stmt.base, st);
            const val = evalExpr(stmt.value, st);
            const curMap = st.heaps.get(fname) ?? {
              kind: "Sym",
              symbol: `s0.${fname}`,
              sort: { kind: "Map", key: OBJ_REF_SORT, value: fSort },
            };
            const next = cloneState(st);
            next.heaps.set(fname, {
              kind: "Store",
              map: curMap,
              key: base,
              value: val,
              sort: { kind: "Map", key: OBJ_REF_SORT, value: fSort },
            });
            next.spans.push(stmt.span);
            nextActive.push(next);
            break;
          }
          case "If": {
            const condTerm = evalExpr(stmt.cond, st);
            const thenState = cloneState(st);
            thenState.pathCond = andTerms(thenState.pathCond, condTerm);
            thenState.spans.push(stmt.span);

            const elseState = cloneState(st);
            elseState.pathCond = andTerms(elseState.pathCond, notTerm(condTerm));
            elseState.spans.push(stmt.span);

            const thenRes = execStmts(stmt.thenBody, [thenState], insideLoopCalls);
            const elseRes =
              stmt.elseBody.length > 0
                ? execStmts(stmt.elseBody, [elseState], insideLoopCalls)
                : { ...emptyExec(), normal: [elseState] };

            const merged = mergeExec(thenRes, elseRes);
            nextActive.push(...merged.normal);
            acc.returns.push(...merged.returns);
            acc.raises.push(...merged.raises);
            acc.breaks.push(...merged.breaks);
            acc.continues.push(...merged.continues);
            break;
          }
          case "Return": {
            const val = evalExpr(stmt.value, st);
            const retState = cloneState(st);
            retState.spans.push(stmt.span);
            acc.returns.push({ state: retState, value: val });
            break;
          }
          case "Raise": {
            const err = evalExpr(stmt.error, st);
            const raiseState = cloneState(st);
            raiseState.spans.push(stmt.span);
            acc.raises.push({ state: raiseState, error: err });
            break;
          }
          case "Break": {
            const brkState = cloneState(st);
            brkState.spans.push(stmt.span);
            acc.breaks.push(brkState);
            break;
          }
          case "Continue": {
            const contState = cloneState(st);
            contState.spans.push(stmt.span);
            acc.continues.push(contState);
            break;
          }
          case "Call": {
            const cid = asNodeId(`call_${callCounter++}`);
            const calleeSym =
              typeof stmt.callee === "string" ? stmt.callee : ("DynamicTarget" as const);
            const argTerms = stmt.args.map((a) => evalExpr(a, st));
            const retSym = stmt.lhs ?? `__call_ret_${callCounter}`;
            const retSort = varSorts.get(retSym) ?? INT_SORT;
            const errSym = `__call_err_${callCounter}`;

            const placeholder: CallRelationPlaceholder = {
              callId: cid,
              callee: calleeSym,
              argTerms,
              preStateVersion: Object.fromEntries(st.heaps.entries()),
              postStateSymbols: {},
              outcomeSymbol: `U_${String(calleeSym).replace(/[^A-Za-z0-9_]/g, "_")}`,
              provisionalWrites: [],
              span: stmt.span,
            };
            calls.push(placeholder);
            if (insideLoopCalls) insideLoopCalls.push(placeholder);
            sourceMap[String(cid)] = stmt.span;

            // Branch 1: Normal return from callee
            const okState = cloneState(st);
            const okCond: SsaTerm = {
              kind: "App",
              op: "call_ret",
              args: [
                { kind: "Const", value: String(calleeSym), sort: STR_SORT },
                ...argTerms,
                { kind: "Sym", symbol: retSym, sort: retSort },
              ],
              sort: BOOL_SORT,
            };
            okState.pathCond = andTerms(okState.pathCond, okCond);
            if (stmt.lhs) {
              okState.env.set(stmt.lhs, { kind: "Sym", symbol: retSym, sort: retSort });
            }
            okState.spans.push(stmt.span);
            nextActive.push(okState);

            // Branch 2: Exception from callee
            const exnState = cloneState(st);
            const exnCond: SsaTerm = {
              kind: "App",
              op: "call_exn",
              args: [
                { kind: "Const", value: String(calleeSym), sort: STR_SORT },
                ...argTerms,
                { kind: "Sym", symbol: errSym, sort: STR_SORT },
              ],
              sort: BOOL_SORT,
            };
            exnState.pathCond = andTerms(exnState.pathCond, exnCond);
            exnState.spans.push(stmt.span);
            acc.raises.push({
              state: exnState,
              error: { kind: "Sym", symbol: errSym, sort: STR_SORT },
            });
            break;
          }
          case "TryCatch": {
            const tryRes = execStmts(stmt.body, [cloneState(st)], insideLoopCalls);
            nextActive.push(...tryRes.normal);
            acc.returns.push(...tryRes.returns);
            acc.breaks.push(...tryRes.breaks);
            acc.continues.push(...tryRes.continues);
            if (tryRes.raises.length > 0 && stmt.handler.length > 0) {
              for (const r of tryRes.raises) {
                const catchState = cloneState(r.state);
                catchState.env.set(stmt.errVar, r.error);
                const catchRes = execStmts(stmt.handler, [catchState], insideLoopCalls);
                nextActive.push(...catchRes.normal);
                acc.returns.push(...catchRes.returns);
                acc.raises.push(...catchRes.raises);
                acc.breaks.push(...catchRes.breaks);
                acc.continues.push(...catchRes.continues);
              }
            } else {
              acc.raises.push(...tryRes.raises);
            }
            break;
          }
          case "Loop": {
            const loopId = asNodeId(`L${loopCounter++}`);
            sourceMap[`loop_${String(loopId)}`] = stmt.span;

            const mutatedVars = new Set<string>();
            const mutatedFields = new Set<string>();
            collectMutatedInStmts(stmt.body, mutatedVars, mutatedFields, varSorts, fieldSorts);

            // Only carry vars that already exist before the loop (not loop-local lets)
            const carriedLocalVars = Array.from(mutatedVars)
              .filter((v) => st.env.has(v))
              .sort();
            const carriedFieldNames = Array.from(mutatedFields).sort();

            const isForOf = stmt.loopKind === "forOf" && stmt.iterSeq && stmt.iterVar;
            const carriedVars: { preSym: string; postSym: string; sort: MathSort }[] = [];
            const headerState = cloneState(st);
            headerState.pathCond = constBool(true);

            // Track initial values for loop state w0
            const initBindings: Record<string, SsaTerm> = {};

            if (isForOf) {
              carriedVars.push({ preSym: "w.i", postSym: "w'.i", sort: INT_SORT });
              initBindings["i"] = { kind: "Const", value: 0, sort: INT_SORT };
              headerState.env.set("__loop_i", { kind: "Sym", symbol: "w.i", sort: INT_SORT });
            }

            for (const v of carriedLocalVars) {
              const s = varSorts.get(v) ?? st.env.get(v)?.sort ?? INT_SORT;
              carriedVars.push({ preSym: `w.${v}`, postSym: `w'.${v}`, sort: s });
              initBindings[v] = st.env.get(v)!;
              headerState.env.set(v, { kind: "Sym", symbol: `w.${v}`, sort: s });
            }
            for (const f of carriedFieldNames) {
              const fSort = fieldSorts.get(f) ?? INT_SORT;
              const mapSort: MathSort = { kind: "Map", key: OBJ_REF_SORT, value: fSort };
              carriedVars.push({ preSym: `w.${f}`, postSym: `w'.${f}`, sort: mapSort });
              initBindings[f] = st.heaps.get(f)!;
              headerState.heaps.set(f, { kind: "Sym", symbol: `w.${f}`, sort: mapSort });
            }

            let continuationGuard: SsaTerm;
            if (isForOf) {
              const seqTerm = evalExpr(stmt.iterSeq!, headerState);
              continuationGuard = {
                kind: "App",
                op: "lt",
                args: [
                  { kind: "Sym", symbol: "w.i", sort: INT_SORT },
                  { kind: "App", op: "len", args: [seqTerm], sort: INT_SORT },
                ],
                sort: BOOL_SORT,
              };
              const elemSort = stmt.iterElemSort ?? INT_SORT;
              headerState.env.set(stmt.iterVar!, {
                kind: "App",
                op: "seq_get",
                args: [seqTerm, { kind: "Sym", symbol: "w.i", sort: INT_SORT }],
                sort: elemSort,
              });
            } else if (stmt.cond) {
              continuationGuard = evalExpr(stmt.cond, headerState);
            } else {
              continuationGuard = constBool(true);
            }

            const bodyCalls: CallRelationPlaceholder[] = [];
            const bodyRes = execStmts(stmt.body, [headerState], bodyCalls);

            // Build Step_L constraint from continuing paths (normal + continue)
            const stepPaths = [...bodyRes.normal, ...bodyRes.continues];
            let stepConstraint: SsaTerm = constBool(false);
            for (const sp of stepPaths) {
              let conj: SsaTerm = andTerms(continuationGuard, sp.pathCond);
              if (isForOf) {
                conj = andTerms(
                  conj,
                  eqTerm(
                    { kind: "Sym", symbol: "w'.i", sort: INT_SORT },
                    {
                      kind: "App",
                      op: "add",
                      args: [
                        { kind: "Sym", symbol: "w.i", sort: INT_SORT },
                        { kind: "Const", value: 1, sort: INT_SORT },
                      ],
                      sort: INT_SORT,
                    }
                  )
                );
              }
              for (const v of carriedLocalVars) {
                const s = varSorts.get(v) ?? INT_SORT;
                const nextVal = sp.env.get(v) ?? { kind: "Sym", symbol: `w.${v}`, sort: s };
                conj = andTerms(conj, eqTerm({ kind: "Sym", symbol: `w'.${v}`, sort: s }, nextVal));
              }
              for (const f of carriedFieldNames) {
                const fSort = fieldSorts.get(f) ?? INT_SORT;
                const mapSort: MathSort = { kind: "Map", key: OBJ_REF_SORT, value: fSort };
                const nextHeap = sp.heaps.get(f) ?? { kind: "Sym", symbol: `w.${f}`, sort: mapSort };
                conj = andTerms(
                  conj,
                  eqTerm({ kind: "Sym", symbol: `w'.${f}`, sort: mapSort }, nextHeap)
                );
              }
              stepConstraint = orTerms(stepConstraint, conj);
            }

            // Build Exit_norm constraint: ¬guard ∨ (guard ∧ break_cond)
            let normalExitConstraint: SsaTerm = notTerm(continuationGuard);
            for (const bp of bodyRes.breaks) {
              normalExitConstraint = orTerms(
                normalExitConstraint,
                andTerms(continuationGuard, bp.pathCond)
              );
            }

            // Build abruptExits from raises & early returns inside loop body
            const abruptExits: GuardedTransitionClause[] = [];
            let abruptIdx = 1;
            for (const r of bodyRes.raises) {
              const postStateUpdates: Record<string, SsaTerm> = {};
              for (const f of allFieldNames) {
                postStateUpdates[f] = r.state.heaps.get(f)!;
              }
              abruptExits.push({
                clauseId: `${String(loopId)}_exn_${abruptIdx++}`,
                pathCondition: andTerms(continuationGuard, r.state.pathCond),
                outcome: { channel: "Exn", error: r.error },
                postStateUpdates,
                effects: [],
                contributingSpans: r.state.spans,
              });
            }
            for (const ret of bodyRes.returns) {
              const postStateUpdates: Record<string, SsaTerm> = {};
              for (const f of allFieldNames) {
                postStateUpdates[f] = ret.state.heaps.get(f)!;
              }
              abruptExits.push({
                clauseId: `${String(loopId)}_ret_${abruptIdx++}`,
                pathCondition: andTerms(continuationGuard, ret.state.pathCond),
                outcome: { channel: "Ret", value: ret.value },
                postStateUpdates,
                effects: [],
                contributingSpans: ret.state.spans,
              });
            }

            loops.push({
              loopId,
              carriedVars,
              continuationGuard,
              stepConstraint,
              normalExitConstraint,
              abruptExits,
              callsInBody: bodyCalls,
              span: stmt.span,
            });

            // Propagate abrupt exits out of the loop (prefixed with LoopStar reachability!)
            for (const ae of abruptExits) {
              const abruptState = cloneState(st);
              const loopStarTerm: SsaTerm = {
                kind: "App",
                op: `loop_star:${String(loopId)}`,
                args: [
                  ...Object.entries(initBindings).map(([, t]) => t),
                  { kind: "Sym", symbol: `w_${String(loopId)}`, sort: UNIT_SORT },
                ],
                sort: BOOL_SORT,
              };
              abruptState.pathCond = andTerms(
                andTerms(st.pathCond, loopStarTerm),
                ae.pathCondition
              );
              for (const [f, term] of Object.entries(ae.postStateUpdates)) {
                abruptState.heaps.set(f, term);
              }
              abruptState.spans.push(...ae.contributingSpans);
              if (ae.outcome.channel === "Exn") {
                acc.raises.push({ state: abruptState, error: ae.outcome.error });
              } else if (ae.outcome.channel === "Ret") {
                acc.returns.push({ state: abruptState, value: ae.outcome.value });
              }
            }

            // Continue after loop with w_out_<loopId>
            const afterState = cloneState(st);
            const loopDoneTerm: SsaTerm = {
              kind: "App",
              op: `loop_exit:${String(loopId)}`,
              args: [
                ...Object.entries(initBindings).map(([, t]) => t),
                { kind: "Sym", symbol: `w_out_${String(loopId)}`, sort: UNIT_SORT },
              ],
              sort: BOOL_SORT,
            };
            afterState.pathCond = andTerms(afterState.pathCond, loopDoneTerm);
            for (const v of carriedLocalVars) {
              const s = varSorts.get(v) ?? INT_SORT;
              afterState.env.set(v, { kind: "Sym", symbol: `w_out_${String(loopId)}.${v}`, sort: s });
            }
            for (const f of carriedFieldNames) {
              const fSort = fieldSorts.get(f) ?? INT_SORT;
              afterState.heaps.set(f, {
                kind: "Sym",
                symbol: `w_out_${String(loopId)}.${f}`,
                sort: { kind: "Map", key: OBJ_REF_SORT, value: fSort },
              });
            }
            afterState.spans.push(stmt.span);
            nextActive.push(afterState);
            break;
          }
          case "OpaqueHavoc": {
            havocNodes.push({ nodeId: stmt.id, reason: stmt.reason, span: stmt.span });
            sourceMap[`havoc_${String(stmt.id)}`] = stmt.span;
            const next = cloneState(st);
            for (const v of stmt.havocVars) {
              next.env.set(v, { kind: "Sym", symbol: `havoc_${String(stmt.id)}_${v}`, sort: INT_SORT });
            }
            next.pathCond = andTerms(next.pathCond, {
              kind: "App",
              op: `havoc:${String(stmt.id)}`,
              args: [],
              sort: BOOL_SORT,
            });
            next.spans.push(stmt.span);
            nextActive.push(next);
            break;
          }
        }
      }
      active = nextActive;
    }

    acc.normal.push(...active);
    return acc;
  };

  const entryState: SymState = {
    env: initEnv,
    heaps: initHeaps,
    pathCond: constBool(true),
    spans: [],
  };

  const finalRes = execStmts(unit.body, [entryState]);
  const transitions: GuardedTransitionClause[] = [];
  let clauseNum = 1;

  const pushClause = (state: SymState, outcome: OutcomeTerm): void => {
    const clauseId = `C${clauseNum++}`;
    const postStateUpdates: Record<string, SsaTerm> = {};
    for (const f of allFieldNames) {
      postStateUpdates[f] = state.heaps.get(f)!;
    }
    const span = state.spans.at(-1) ?? unit.span;
    sourceMap[`clause_${clauseId}`] = span;
    transitions.push({
      clauseId,
      pathCondition: state.pathCond,
      outcome,
      postStateUpdates,
      effects: [],
      contributingSpans: state.spans.length > 0 ? state.spans : [unit.span],
    });
  };

  for (const r of finalRes.raises) {
    pushClause(r.state, { channel: "Exn", error: r.error });
  }
  for (const ret of finalRes.returns) {
    pushClause(ret.state, { channel: "Ret", value: ret.value });
  }
  for (const norm of finalRes.normal) {
    pushClause(norm, {
      channel: "Ret",
      value: { kind: "Const", value: null, sort: UNIT_SORT },
    });
  }

  const readLocations: StateLocation[] = Array.from(readsMap.keys())
    .sort()
    .map((f) => ({ kind: "FieldRegion", field: asSymbolId(f) }));
  const writeLocations: StateLocation[] = Array.from(writesMap.keys())
    .sort()
    .map((f) => ({ kind: "FieldRegion", field: asSymbolId(f) }));

  if (unit.textScanner?.kind === "unsupported") {
    havocNodes.push({ nodeId: asNodeId("scanner"), reason: "UnsupportedConstruct", span: unit.span });
  }
  const explicitAssumptions = unit.explicitAssumptions ?? [];
  const soundness: SoundnessEnvelope = {
    grade: unit.textScanner?.kind === "unsupported" ? "Unsupported" :
      havocNodes.length > 0
        ? "SoundOverApprox"
        : explicitAssumptions.length > 0
          ? "PartialAssumed"
          : "Exact",
    havocNodes,
    explicitAssumptions,
  };

  return {
    textScanner: unit.textScanner,
    schemaVersion: "1.0",
    symbolId: unit.symbolId,
    displayName: unit.displayName,
    typeParams: [],
    arithmeticProfile: unit.arithmeticProfile ?? {
      languageId: unit.languageId,
      intOverflowMode: "unbounded",
      divByZeroMode: "Exn",
    },
    inputs: {
      receiver: receiverInput,
      params: paramInputs,
      captures: [],
    },
    frame: {
      reads: readLocations,
      writes: writeLocations,
      allocations: [],
    },
    codomain: {
      returnSort: unit.returnSort ?? INT_SORT,
      exceptionSort: STR_SORT,
      mayDiverge: loops.length > 0,
    },
    behavior: {
      ssaBindings,
      loops,
      calls,
      transitions: unit.textScanner ? [] : transitions,
    },
    soundness,
    sourceMap,
  };
}

/** Normalize snake_case to camelCase for cross-language structural MFO comparison. */
export function normalizeIdentifier(name: string): string {
  return name.replace(/_([a-zA-Z0-9])/g, (_, c: string) => c.toUpperCase());
}

/** Produce a language-neutral structural projection of an MFO for cross-language equivalence checks. */
export function normalizeMfoForEquivalence(mfo: MathFunctionObject): unknown {
  const normLoc = (loc: StateLocation): string =>
    loc.kind === "FieldRegion" ? `FieldRegion:${normalizeIdentifier(String(loc.field))}` : loc.kind;
  return {
    hasReceiver: Boolean(mfo.inputs.receiver),
    params: mfo.inputs.params.map((p) => ({
      sym: p.sym,
      name: normalizeIdentifier(p.originalName),
      sort: p.sort,
    })),
    reads: mfo.frame.reads.map(normLoc).sort(),
    writes: mfo.frame.writes.map(normLoc).sort(),
    returnSort: mfo.codomain.returnSort,
    mayDiverge: mfo.codomain.mayDiverge,
    loopCount: mfo.behavior.loops.length,
    loopCarriedCount: mfo.behavior.loops.map((l) => l.carriedVars.length),
    callCallees: mfo.behavior.calls.map((c) => normalizeIdentifier(String(c.callee))),
    transitionChannels: mfo.behavior.transitions.map((t) => t.outcome.channel).sort(),
  };
}
